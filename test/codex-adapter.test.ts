import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve } from 'node:path';
import { compileCodexAgent, compileCodexMergeRule, diagnoseCodex, diagnoseCodexPreflightRuntime, encodeCodexYamlScalar, installCodex, validateCodexToml } from '../src/codex-adapter.ts';
import { compileCodexHostNotes } from '../src/codex-role-processes.ts';
import { parseDocument } from 'yaml';
import { runInstallerFlow } from '../src/installer-flow.ts';
import { runUpdateFlow } from '../src/update-cli-flow.ts';
import { askHostSelection, getHostAdapter } from '../src/host-registry.ts';
import { saveInstallation } from '../src/native-installer.ts';
import { makeTempRoot } from './temp-directory.ts';
import { applyPreflightRuntimeDeployment, formatPreflightRuntimeReport, planPreflightRuntimeDeployment, preflightRuntimeFolder } from '../src/preflight-runtime-install.ts';
import { planPreflightRuntime } from '../src/preflight-runtime.ts';
import { createSuccessorReceipt, discoverReceiptChain, finalizeSuccessor, writePendingSuccessor, type V2Receipt } from '../src/receipt-lineage.ts';

function roleAnswers(model: string, finalAnswer = 'install', reasoning = 'medium'): string[] {
  return ['', ...rolePairAnswers(model, reasoning), finalAnswer];
}
function rolePairAnswers(model: string, reasoning = 'medium'): string[] { return Array.from({ length: 8 }, () => [model, reasoning]).flat(); }

test('Codex skill YAML scalar roundtrips punctuation and embedded newlines', () => {
  for (const value of ['colon: # hash [brackets] "quotes" \'apostrophe\'', 'first line\nsecond: # line\nthird']) {
    const parsed = parseDocument(`description: ${encodeCodexYamlScalar(value)}\n`);
    assert.equal(parsed.errors.length, 0);
    assert.equal(parsed.toJSON()?.description, value);
  }
});

test('Codex agent serializes only supported explicit role fields and validates TOML', () => {
  const text = compileCodexAgent('lead', 'gpt-example', 'high', 'Lead role', 'Ask the human before writes.');
  assert.match(text, /^name = "lead"/m);
  assert.match(text, /^model = "gpt-example"/m);
  assert.match(text, /^model_reasoning_effort = "high"/m);
  validateCodexToml(text);
  assert.throws(() => compileCodexAgent('lead', '', 'medium', 'x', 'y'));
  assert.throws(() => validateCodexToml('[duplicate]\nx = 1\n[duplicate]\ny = 2'));
  assert.throws(() => validateCodexToml('x = [not_toml]'));
  assert.throws(() => validateCodexToml('x = {broken}'));
  assert.throws(() => validateCodexToml('a = 1\n[a]'));
  for (const invalid of [
    'a = 1\na.b = 2',
    'a.b = 2\na = 1',
    'x = { a = 1, a.b = 2 }',
    'x = { a.b = 2, a = 1 }',
    'x = { a = { b = 1 }, a.c = 2 }',
  ]) assert.throws(() => validateCodexToml(invalid));
  for (const invalid of ['a. = 1', '[a.]', 'x = { a. = 1 }', 'x = { a .   = 1 }']) assert.throws(() => validateCodexToml(invalid));
  for (const valid of ['[a]\nb = 1\n[b]\nx = 2', 'a."b.c" = 1', 'x = { a."b.c" = 1 }']) validateCodexToml(valid);
  for (const unsafe of [
    'x = { __proto__.codexReviewProbe = 1 }',
    'x = { constructor.prototype.codexReviewProbe = 1 }',
  ]) {
    delete (Object.prototype as Record<string, unknown>).codexReviewProbe;
    validateCodexToml(unsafe);
    assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, 'codexReviewProbe'), false);
    assert.equal(({} as Record<string, unknown>).codexReviewProbe, undefined);
  }
  assert.throws(() => validateCodexToml('[a]\nx = 1\n[a.x]'));
  for (const invalid of ['x = +0x1', 'x = -0b1', 'x = 01', 'x = 01.2', 'x = 01e2', 'x = 1_', 'x = 1__0', 'x = 0x_1']) assert.throws(() => validateCodexToml(invalid));
  for (const valid of ['x = 0x1', 'x = 0o7', 'x = 0b1', 'x = +0', 'x = -1', 'x = 1_000', 'x = 1.2', 'x = 1e2', 'x = 1.2e-2', 'x = { a = 1, b = { c = 2 } }']) validateCodexToml(valid);
  for (const valid of ['"quoted.key" = 1', "'literal.key' = 2", '["mcp_servers"."server.with.dot"]\nenabled = true', 'root = { "quoted.key" = 1 }']) validateCodexToml(valid);
  validateCodexToml('"literal.key" = 1\nliteral.key = 2');
  for (const valid of ['"equals=key" = "v=x"', '"escaped\\\"=key" = 2 # = in comment', '["mcp_servers"."a=b"]\n"enabled" = true # retained =']) validateCodexToml(valid);
  assert.throws(() => validateCodexToml('"literal.key" = 1\n"literal.key" = 2'));
  assert.throws(() => validateCodexToml('"unterminated = 1'));
  assert.match(compileCodexMergeRule(), /decision = "forbidden"/);
  assert.match(compileCodexMergeRule(), /indirect\/API routes are not blocked/);
});

test('Codex Implementer host notes permit approved linked-worktree edits and reserve decision status for blockers', () => {
  const notes = compileCodexHostNotes('implementer', { sandbox: 'workspace-write', network: false, mcp: false, shell: 'scoped' });
  assert.match(notes, /If that authorization is missing, or a real blocker prevents the approved task, stop and report "Needs your decision"/);
  assert.match(notes, /if the approved task requires prohibited delegation/);
  assert.match(notes, /perform the approved edits and required checks inside the authorized linked worktree/);
  assert.match(notes, /Never launch other roles/);
  assert.match(notes, /workspace-write/);
  assert.match(notes, /No git or gh/);
});

test('Codex canonical merge block is added despite unowned lookalikes and replaces owned blocks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-rules-'));
  const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
  const rules = join(project, '.codex', 'rules', 'advanced-harness.rules'); mkdirSync(join(project, '.codex', 'rules'), { recursive: true });
  writeFileSync(rules, '# user note: prefix_rule(pattern = ["gh", "pr", "merge"], decision = "prompt")\n');
  const answers = roleAnswers('model');
  await installCodex({ scope: 'project', project, home, ask: async () => answers.shift() ?? '', output() {}, error() {} });
  const result = readFileSync(rules, 'utf8');
  assert.match(result, /pattern = \["gh", "pr", "merge"\], decision = "forbidden"/);
  assert.match(result, /pattern = \["gh\.exe", "pr", "merge"\], decision = "forbidden"/);
  assert.match(result, /# user note:/);
});

test('Codex cancellation creates no target files or backups; explicit choices install idempotently', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-harness-'));
  const project = join(root, 'project'), home = join(root, 'home');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(project); mkdirSync(home);
  const answers = roleAnswers('gpt-example', 'cancel');
  const ask = async () => answers.shift() ?? '';
  const output: string[] = [];
  assert.equal(await installCodex({ scope: 'project', project, home, ask, output: value => output.push(value), error() {} }), 0);
  assert.equal(existsSync(join(project, '.codex')), false);
  assert.equal(existsSync(join(home, 'Projects', 'advanced-harness-backups')), false);

  const installAnswers = roleAnswers('gpt-example');
  assert.equal(await installCodex({ scope: 'project', project, home, ask: async () => installAnswers.shift() ?? '', output: value => output.push(value), error() {} }), 0);
  assert.equal(readFileSync(join(project, '.codex', 'agents', 'lead.toml'), 'utf8').includes('gpt-example'), true);
  assert.equal((await diagnoseCodex({ project, home })).ok, true);
  const rerunAnswers = roleAnswers('gpt-example');
  assert.equal(await installCodex({ scope: 'project', project, home, ask: async () => rerunAnswers.shift() ?? '', output: value => output.push(value), error() {} }), 0);
  assert.equal(readdirSync(join(project, '.codex', 'agents')).length, 8);
  const receipts = readdirSync(join(home, 'Projects', 'advanced-harness-backups')).filter(name => name.startsWith('native-install-'));
  assert.equal(receipts.length, 1, 'idempotent update must not churn its host-scoped receipt');
});

test('Codex MCP changes require actual selected IDs/tools, disable routes, and preserve unrelated TOML', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-mcp-'));
  const project = join(root, 'project'), home = join(root, 'home');
  mkdirSync(project); mkdirSync(home);
  const configDir = join(project, '.codex'); mkdirSync(configDir);
  writeFileSync(join(configDir, 'config.toml'), 'model = "existing-model"\n\n[mcp_servers.real_server]\nenabled = true\nrequired = true\ncommand = "real-mcp"\nargs = ["--safe"]\n\n  [mcp_servers.unselected] # indented table header\nenabled = true\n\n  [mcp_servers.unselected.tools.some_tool]\napproval_mode = "auto"\n');
  const answers = ['real_server', 'merge_tool', ...rolePairAnswers('custom/model', 'low'), 'install'];
  const result = await installCodex({ scope: 'project', project, home, ask: async () => answers.shift() ?? '', output() {}, error() {} });
  assert.equal(result, 0);
  const saved = readFileSync(join(configDir, 'config.toml'), 'utf8');
  assert.match(saved, /^sandbox_mode = "read-only"/m);
  assert.match(saved, /^approval_policy = "on-request"/m);
  assert.match(saved, /model = "existing-model"/);
  const selectedSection = saved.split('[mcp_servers.unselected]')[0]!;
  const unselectedSection = saved.split('[mcp_servers.unselected]')[1]!;
  assert.match(selectedSection, /enabled = false/);
  assert.match(selectedSection, /disabled_tools = \["merge_tool"\]/);
  assert.match(unselectedSection, /enabled = true/);
  assert.doesNotMatch(unselectedSection, /disabled_tools/);
  assert.match(saved, /command = "real-mcp"/);
  assert.match(saved, /required = true/);
  assert.doesNotMatch(selectedSection, /approval_mode/);
  assert.match(unselectedSection, /approval_mode = "auto"/);
  const report = await diagnoseCodex({ project, home });
  assert.equal(report.ok, true, report.issues.join('; '));
});

test('Codex quoted MCP identity edits preserve CRLF, comments, and blank lines', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-quoted-mcp-'));
  const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
  const configDir = join(project, '.codex'); mkdirSync(configDir);
  const source = '# preserved\r\n"literal.key" = true\r\n\r\n[mcp_servers."server.with.dot"] # server comment\r\n# before enabled\r\nenabled = true # keep comment\r\n\r\n[mcp_servers.other]\r\nenabled = true\r\n';
  writeFileSync(join(configDir, 'config.toml'), source);
  const answers = ['server.with.dot', 'tool.name', ...rolePairAnswers('model'), 'install'];
  await installCodex({ scope: 'project', project, home, ask: async () => answers.shift() ?? '', output() {}, error() {} });
  const saved = readFileSync(join(configDir, 'config.toml'), 'utf8');
  assert.ok(saved.includes('# before enabled\r\nenabled = false # keep comment\r\n'));
  assert.ok(saved.includes('\r\n\r\n[mcp_servers.other]'));
  assert.ok(saved.includes('disabled_tools = ["tool.name"]\r\n'));
  assert.ok(saved.includes('# preserved\r\n'));
});

test('Codex selected MCP routes with basic- and literal-quoted enabled keys are actually disabled', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-quoted-enabled-'));
  const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
  const configDir = join(project, '.codex'); mkdirSync(configDir);
  writeFileSync(join(configDir, 'config.toml'), '[mcp_servers."basic"]\n"enabled" = true\n[mcp_servers.\'literal\']\n\'enabled\' = true\n');
  const answers = ['basic, literal', '', '', ...rolePairAnswers('model'), 'install'];
  await installCodex({ scope: 'project', project, home, ask: async () => answers.shift() ?? '', output() {}, error() {} });
  const config = readFileSync(join(configDir, 'config.toml'), 'utf8');
  assert.match(config, /"enabled" = false/);
  assert.match(config, /'enabled' = false/);
});

test('Codex baseline insertion retains exact original CRLF root/table bytes and uses CRLF additions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-baseline-crlf-'));
  const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
  const configDir = join(project, '.codex'); mkdirSync(configDir);
  const before = '# original comment\r\nroot = "keep"\r\n\r\n[mcp_servers.server]\r\nenabled = true\r\n';
  writeFileSync(join(configDir, 'config.toml'), before);
  const answers = ['', ...rolePairAnswers('model'), 'install'];
  await installCodex({ scope: 'project', project, home, ask: async () => answers.shift() ?? '', output() {}, error() {} });
  const expected = '# original comment\r\nroot = "keep"\r\n\r\nsandbox_mode = "read-only"\r\n\r\napproval_policy = "on-request"\r\n\r\n[mcp_servers.server]\r\nenabled = true\r\n';
  assert.equal(readFileSync(join(configDir, 'config.toml'), 'utf8'), expected);
});

test('Codex MCP additions preserve trailing bytes and disabled-tools unions idempotently', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-tools-union-'));
  const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
  const configDir = join(project, '.codex'); mkdirSync(configDir);
  const source = '[mcp_servers.server]\r\ndisabled_tools = ["old"] # keep\r\n\r\n';
  writeFileSync(join(configDir, 'config.toml'), source);
  const run = async () => { const answers = ['server', 'new', ...rolePairAnswers('model'), 'install']; await installCodex({ scope: 'project', project, home, ask: async () => answers.shift() ?? '', output() {}, error() {} }); };
  await run();
  const once = readFileSync(join(configDir, 'config.toml'), 'utf8');
  assert.match(once, /disabled_tools = \["old", "new"\] # keep\r\n/);
  assert.ok(once.endsWith('\r\n\r\n'));
  await run();
  assert.equal(readFileSync(join(configDir, 'config.toml'), 'utf8'), once);
});

test('Codex malformed role TOML prompts explicit assignments and preserves exact bytes by default', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-malformed-role-'));
  const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
  const rolePath = join(project, '.codex', 'agents', 'lead.toml'); mkdirSync(dirname(rolePath), { recursive: true });
  const original = 'developer_instructions = """\ncustom\ntext\n"""\r\n'; writeFileSync(rolePath, original);
  const answers = ['', ...rolePairAnswers('explicit/model')]; let consentAsked = false;
  await installCodex({ scope: 'project', project, home, ask: async question => { if (question.includes('Overwrite customized')) { consentAsked = true; return 'no'; } return answers.shift() ?? 'install'; }, output() {}, error() {} });
  assert.equal(consentAsked, true);
  assert.equal(readFileSync(rolePath, 'utf8'), original);
  const configPath = join(project, '.codex', 'config.toml');
  assert.ok(existsSync(configPath), 'unsupported multiline config remains fail-closed only when config itself uses it');
});

test('Codex Enter defaults preserve role and MCP choices; dash clears tracking without enabling routes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-defaults-'));
  const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
  const configDir = join(project, '.codex'); mkdirSync(configDir);
  writeFileSync(join(configDir, 'config.toml'), '[mcp_servers.selected]\nenabled = true\n');
  const initial = ['selected', 'tool_x', ...rolePairAnswers('chosen/model', 'high'), 'install'];
  await installCodex({ scope: 'project', project, home, ask: async () => initial.shift() ?? '', output() {}, error() {} });
  const beforeRole = readFileSync(join(configDir, 'agents', 'lead.toml'), 'utf8');
  const update = ['-', ...rolePairAnswers('', ''), 'install'];
  await installCodex({ scope: 'project', project, home, ask: async () => update.shift() ?? '', output() {}, error() {} });
  assert.equal(readFileSync(join(configDir, 'agents', 'lead.toml'), 'utf8'), beforeRole);
  const config = readFileSync(join(configDir, 'config.toml'), 'utf8');
  assert.match(config, /enabled = false/);
  assert.match(config, /disabled_tools = \["tool_x"\]/);
  const state = JSON.parse(readFileSync(join(configDir, '.advanced-harness-state.json'), 'utf8')) as { selectedMcpServers: string[]; disabledTools: Record<string, string[]> };
  assert.deepEqual(state.selectedMcpServers, []);
  assert.deepEqual(state.disabledTools, {});
});

test('Codex invalid required model and effort answers retry in the interactive adapter flow', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-retry-required-'));
  const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
  const answers = ['', '\n', 'fixed/model', 'unsupported', 'high', ...rolePairAnswers('fixed/model', 'medium').slice(2), 'install'];
  const output: string[] = [];
  const result = await installCodex({ scope: 'project', project, home, ask: async () => answers.shift() ?? '', output: message => output.push(message), error() {} });
  assert.equal(result, 0);
  assert.match(readFileSync(join(project, '.codex', 'agents', 'lead.toml'), 'utf8'), /model = "fixed\/model"/);
  assert.match(readFileSync(join(project, '.codex', 'agents', 'lead.toml'), 'utf8'), /model_reasoning_effort = "high"/);
  assert.ok(output.some(message => message.includes('Enter a valid explicit model ID')));
  assert.ok(output.some(message => message.includes('supported reasoning efforts')));
});

test('Codex required assignments stop after three invalid attempts and preserve targets', async () => {
  for (const invalid of ['model', 'effort'] as const) {
    const root = mkdtempSync(join(tmpdir(), 'codex-attempt-limit-'));
    const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
    const answers = invalid === 'model' ? ['', '-', '-', '-', ...rolePairAnswers('valid/model').slice(2)] : ['', 'valid/model', '', '', ''];
    let calls = 0;
    await assert.rejects(installCodex({ scope: 'project', project, home, ask: async () => { calls++; return answers.shift() ?? ''; }, output() {}, error() {} }), /3 attempts/);
    assert.equal(calls, invalid === 'model' ? 4 : 5, 'MCP prompts precede the three invalid required answers');
    assert.equal(existsSync(join(project, '.codex')), false);
    assert.equal(existsSync(join(home, 'Projects', 'advanced-harness-backups')), false);
  }
});

test('Codex custom role preservation and explicit overwrite and independent doctor findings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-custom-role-'));
  const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
  const rolePath = join(project, '.codex', 'agents', 'lead.toml'); mkdirSync(join(project, '.codex', 'agents'), { recursive: true });
  writeFileSync(rolePath, 'name = "lead"\ndescription = "custom"\n');
  const existing = ['', ...rolePairAnswers('new/model'), 'no', 'install'];
  await installCodex({ scope: 'project', project, home, ask: async () => existing.shift() ?? '', output() {}, error() {} });
  assert.match(readFileSync(rolePath, 'utf8'), /description = "custom"/);
  const doctor = await diagnoseCodex({ project, home });
  assert.ok(doctor.issues.some(issue => issue.includes('Missing Codex agent definition')) || doctor.issues.some(issue => issue.includes('lacks required explicit')));
});

test('Codex explicit customized role overwrite updates the role while preserving shared skill', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-custom-overwrite-'));
  const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
  const rolePath = join(project, '.codex', 'agents', 'lead.toml'); mkdirSync(join(project, '.codex', 'agents'), { recursive: true });
  writeFileSync(rolePath, 'name = "lead"\ndescription = "custom"\n');
  const sharedSkill = join(project, '.agents', 'skills', 'start-issue', 'SKILL.md'); mkdirSync(join(project, '.agents', 'skills', 'start-issue'), { recursive: true });
  writeFileSync(sharedSkill, 'other-host owns this skill');
  const answers = ['', ...rolePairAnswers('new/model'), 'yes', 'install'];
  await installCodex({ scope: 'project', project, home, ask: async () => answers.shift() ?? '', output() {}, error() {} });
  assert.match(readFileSync(rolePath, 'utf8'), /model = "new\/model"/);
  assert.equal(readFileSync(sharedSkill, 'utf8'), 'other-host owns this skill');
});

test('Codex doctor independently reports missing roles, missing rules, and selected MCP tampering', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-independent-doctor-'));
  const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
  const codex = join(project, '.codex'); mkdirSync(codex, { recursive: true });
  writeFileSync(join(codex, 'config.toml'), 'sandbox_mode = "read-only"\napproval_policy = "on-request"\n');
  writeFileSync(join(codex, '.advanced-harness-state.json'), JSON.stringify({ selectedMcpServers: ['selected'], disabledTools: {} }));
  const report = await diagnoseCodex({ project, home });
  assert.ok(report.issues.some(issue => issue.includes('Missing Codex agent definition')));
  assert.ok(report.issues.some(issue => issue.includes('Missing Codex direct merge rule')));
  assert.ok(report.issues.some(issue => issue.includes('not disabled pending validation')));
});

test('Codex closed required prompts abort without spinning or writing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-prompt-close-'));
  const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
  await assert.rejects(installCodex({ scope: 'project', project, home, ask: async () => { throw new Error('closed'); }, output() {}, error() {} }), /rejected or closed/);
  assert.equal(existsSync(join(project, '.codex')), false);
  assert.equal(existsSync(join(home, 'Projects', 'advanced-harness-backups')), false);
});

test('Codex doctor fails closed on malformed TOML and MCP route remains disabled', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-doctor-'));
  const codex = join(root, '.codex');
  const { mkdirSync } = await import('node:fs'); mkdirSync(codex);
  writeFileSync(join(codex, 'config.toml'), 'not valid toml');
  const report = await diagnoseCodex({ project: root, home: root });
  assert.equal(report.ok, false);
  assert.match(report.issues.join(' '), /Malformed|Unsupported/);
});

test('Codex doctor reports independent rules when its state manifest is invalid', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-doctor-independent-'));
  const codex = join(root, '.codex'); mkdirSync(codex, { recursive: true });
  writeFileSync(join(codex, 'config.toml'), 'sandbox_mode = "read-only"\napproval_policy = "on-request"\n');
  writeFileSync(join(codex, '.advanced-harness-state.json'), '{invalid');
  const report = await diagnoseCodex({ project: root, home: root });
  assert.ok(report.issues.some(issue => issue.includes('Malformed Codex harness state manifest')));
  assert.ok(report.issues.some(issue => issue.includes('Missing Codex direct merge rule')));
});

test('Codex doctor ignores commented/string merge-rule lookalikes for both executables', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-doctor-rule-lookalike-'));
  const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
  const answers = roleAnswers('doctor-model');
  await installCodex({ scope: 'project', project, home, ask: async () => answers.shift() ?? '', output() {}, error() {} });
  const rules = join(project, '.codex', 'rules', 'advanced-harness.rules');
  writeFileSync(rules, [
    '# prefix_rule(pattern = ["gh", "pr", "merge"], decision = "forbidden")',
    'example = "prefix_rule(pattern = [\\"gh.exe\\", \\"pr\\", \\"merge\\"], decision = \\"forbidden\\")"',
    'example = """documentation for gh rule:',
    'prefix_rule(pattern = ["gh", "pr", "merge"], decision = "forbidden")',
    '"""',
    "example = '''documentation for gh.exe rule:",
    'prefix_rule(pattern = ["gh.exe", "pr", "merge"], decision = "forbidden")',
    "'''",
    'example = "escaped delimiter: \\" and rule text prefix_rule(pattern = [\"gh.exe\", \"pr\", \"merge\"], decision = \"forbidden\")"',
    'False and prefix_rule(pattern = ["gh", "pr", "merge"], decision = "forbidden")',
    'prefix_rule(pattern = ["gh.exe", "pr", "merge"], decision = "forbidden") and False',
    'if False: prefix_rule(pattern = ["gh", "pr", "merge"], decision = "forbidden")',
    'assigned = prefix_rule(pattern = ["gh.exe", "pr", "merge"], decision = "forbidden")',
    'if False:',
    '  prefix_rule(pattern = ["gh", "pr", "merge"], decision = "forbidden")',
    'def nested():',
    '  prefix_rule(pattern = ["gh.exe", "pr", "merge"], decision = "forbidden")',
    'wrapped = (',
    'prefix_rule(pattern = ["gh", "pr", "merge"], decision = "forbidden")',
    ')',
    'False and \\',
    'prefix_rule(pattern = ["gh.exe", "pr", "merge"], decision = "forbidden")',
  ].join('\n') + '\n');
  const report = await diagnoseCodex({ project, home });
  assert.ok(report.issues.some(issue => issue.includes('Codex direct gh pr merge rules are missing or malformed')));

  writeFileSync(rules, 'prefix_rule(pattern = ["gh", "pr", "merge"], decision = "forbidden")\nprefix_rule(pattern = ["gh.exe", "pr", "merge"], decision = "forbidden")\n');
  const active = await diagnoseCodex({ project, home });
  assert.equal(active.issues.some(issue => issue.includes('Codex direct gh pr merge rules are missing or malformed')), false);
});

test('Codex rejects malformed supported-subset TOML before prompts, backups, receipts, or writes', async () => {
  for (const invalid of [
    'x = [not_toml]\n', 'x = {broken}\n', 'a = 1\n[a]\n',
    'a = 1\na.b = 2\n', 'a.b = 2\na = 1\n', 'x = { a = 1, a.b = 2 }\n',
    'x = +0x1\n', 'x = 01.2\n',
  ]) {
    const root = mkdtempSync(join(tmpdir(), 'codex-invalid-'));
    const project = join(root, 'project'), home = join(root, 'home');
    const { mkdirSync } = await import('node:fs'); mkdirSync(project); mkdirSync(home);
    const configDir = join(project, '.codex'); mkdirSync(configDir);
    const configPath = join(configDir, 'config.toml'); writeFileSync(configPath, invalid);
    let prompts = 0;
    await assert.rejects(installCodex({ scope: 'project', project, home, ask: async () => { prompts++; return 'install'; }, output() {}, error() {} }));
    assert.equal(prompts, 0);
    assert.equal(readFileSync(configPath, 'utf8'), invalid);
    assert.equal(existsSync(join(home, 'Projects', 'advanced-harness-backups')), false);
  }
});

// Answers by question so no test ever starts a real Codex catalog query.
const codexFlowAnswer = (final: string) => async (question: string) =>
  question.startsWith('Query the live Codex model catalog') ? 'no'
  : /model ID/.test(question) ? 'gpt-flow' : /reasoning effort/.test(question) ? 'medium'
  : question.startsWith('Type install') ? final : '';

test('Codex install and update run role-process mode at global scope and refuse project scope (#45)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-flow-'));
  const project = join(root, 'project'), home = join(root, 'home');
  mkdirSync(project); mkdirSync(home);
  let prompts = 0;
  const output: string[] = [];
  const counting = { ask: async () => { prompts++; return ''; }, output: (message: string) => output.push(message), error: (message: string) => output.push(message), cwd: root, home };
  assert.equal(await runInstallerFlow({ host: 'codex', scope: 'project', project }, counting), 2);
  assert.equal(await runUpdateFlow({ host: 'codex', scope: 'project', project }, counting), 2);
  assert.equal(prompts, 0, 'project scope is refused before any prompt');
  assert.equal(existsSync(join(project, '.codex')), false);

  const deps = { ask: codexFlowAnswer('install'), output: (message: string) => output.push(message), error: (message: string) => output.push(message), cwd: root, home };
  assert.equal(await runInstallerFlow({ host: 'codex', scope: 'global' }, deps), 0, output.join('\n'));
  assert.ok(existsSync(join(home, '.codex', 'harness-implementer.config.toml')));
  assert.equal(existsSync(join(home, '.codex', 'agents')), false, 'the flows never write in-process custom agents');
  assert.equal(await runUpdateFlow({ host: 'codex', scope: 'global' }, deps), 0, output.join('\n'));
  assert.equal((await diagnoseCodex({ home })).ok, true);

  const adapter = getHostAdapter('codex')!;
  await assert.rejects(adapter.install({ scope: 'project', project, home }), /global only/);
  await assert.rejects(adapter.update!({ scope: 'project', project, home }), /global only/);
});

test('installCodex keeps project and global scopes separate and Enter preserves installed choices', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-scopes-'));
  const project = join(root, 'project'), home = join(root, 'home');
  mkdirSync(project); mkdirSync(home);
  const run = (scope: 'project' | 'global', answers: string[]) => installCodex({ scope, ...(scope === 'project' ? { project } : {}), home, ask: async () => answers.shift() ?? '', output() {}, error() {} });
  assert.equal(await run('project', roleAnswers('project-model')), 0);
  assert.equal(await run('project', ['', ...rolePairAnswers('', ''), 'install']), 0, 'blank answers preserve installed model/effort values');
  assert.match(readFileSync(join(project, '.codex', 'agents', 'lead.toml'), 'utf8'), /model = "project-model"/);
  assert.equal(await run('project', roleAnswers('project-updated-model')), 0);
  assert.equal(await run('global', roleAnswers('global-model')), 0);
  assert.equal(await run('global', roleAnswers('global-updated-model')), 0);
  assert.match(readFileSync(join(project, '.codex', 'agents', 'lead.toml'), 'utf8'), /project-updated-model/);
  assert.match(readFileSync(join(home, '.codex', 'agents', 'lead.toml'), 'utf8'), /global-updated-model/);
  assert.equal(existsSync(join(project, '.codex', '.advanced-harness-state.json')), true);
  assert.equal(existsSync(join(home, '.codex', '.advanced-harness-state.json')), true);
});

test('customized Codex roles and shared skills default to preserve; AGENTS is never modified', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-preserve-'));
  const project = join(root, 'project'), home = join(root, 'home');
  mkdirSync(project); mkdirSync(home);
  const rolePath = join(project, '.codex', 'agents', 'lead.toml');
  const skillPath = join(project, '.agents', 'skills', 'start-issue', 'SKILL.md');
  const agentsPath = join(project, 'AGENTS.md');
  mkdirSync(join(project, '.codex', 'agents'), { recursive: true });
  mkdirSync(join(project, '.agents', 'skills', 'start-issue'), { recursive: true });
  const customRole = 'name = "lead"\n# customized role remains user-owned\n';
  const customSkill = '---\nname: start-issue\ndescription: My customized skill\n---\nKeep this skill.\n';
  const projectInstructions = '# Existing project workflow\nLeave every byte intact.\n';
  writeFileSync(rolePath, customRole); writeFileSync(skillPath, customSkill); writeFileSync(agentsPath, projectInstructions);
  const answers = ['', ...rolePairAnswers('chosen-model'), 'no', 'install'];
  const output: string[] = [];
  const status = await installCodex({ scope: 'project', project, home, ask: async () => answers.shift() ?? '', output: value => output.push(value), error() {} });
  assert.equal(status, 1, 'preserving a required role file leaves installation explicitly incomplete');
  assert.equal(readFileSync(rolePath, 'utf8'), customRole);
  assert.equal(readFileSync(skillPath, 'utf8'), customSkill);
  assert.equal(readFileSync(agentsPath, 'utf8'), projectInstructions);
  assert.ok(output.some(line => line.includes('preserved: lead')));
  const receiptName = readdirSync(join(home, 'Projects', 'advanced-harness-backups')).find(name => name.startsWith('native-install-'))!;
  const receipt = JSON.parse(readFileSync(join(home, 'Projects', 'advanced-harness-backups', receiptName), 'utf8')) as { managedFiles: Array<{ path: string }> };
  assert.equal(receipt.managedFiles.some(item => item.path === rolePath || item.path === skillPath || item.path === agentsPath), false);
});

test('Codex requires consent for customized instructions while valid preserved profiles remain doctor-compatible', async () => {
  for (const consent of ['no', 'yes']) {
    const root = mkdtempSync(join(tmpdir(), `codex-instructions-consent-${consent}-`));
    const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
    const rolePath = join(project, '.codex', 'agents', 'lead.toml'); mkdirSync(dirname(rolePath), { recursive: true });
    const generated = compileCodexAgent('lead', 'profile-model', 'medium', 'Canonical lead description', 'Canonical lead instructions');
    const edited = generated.replace('developer_instructions = "Canonical lead instructions"', 'developer_instructions = "custom lead instructions"');
    writeFileSync(rolePath, edited);
    const answers = ['', ...rolePairAnswers('profile-model')];
    let overwriteAsked = false;
    const status = await installCodex({ scope: 'project', project, home, ask: async question => {
      if (question.includes('Overwrite customized/unowned Codex agent')) { overwriteAsked = true; return consent; }
      if (question.includes('Type install')) return 'install';
      return answers.shift() ?? '';
    }, output() {}, error() {} });
    assert.equal(overwriteAsked, true);
    if (consent === 'no') {
      assert.equal(status, 1, 'a declined overwrite leaves the requested assignment unapplied, so installation is incomplete');
      assert.equal(readFileSync(rolePath, 'utf8'), edited);
      assert.equal((await diagnoseCodex({ project, home })).ok, true);
    } else {
      assert.equal(status, 0);
      assert.notEqual(readFileSync(rolePath, 'utf8'), edited);
      assert.doesNotMatch(readFileSync(rolePath, 'utf8'), /custom lead instructions/);
    }
  }
});

test('Codex declining an invalid customized required role reports incomplete installation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-invalid-preserved-role-'));
  const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
  const rolePath = join(project, '.codex', 'agents', 'lead.toml'); mkdirSync(dirname(rolePath), { recursive: true });
  const invalidRole = 'name = "lead"\ndescription = "custom"\n'; writeFileSync(rolePath, invalidRole);
  const answers = ['', ...rolePairAnswers('valid/model')];
  const status = await installCodex({ scope: 'project', project, home, ask: async question => {
    if (question.includes('Overwrite customized/unowned Codex agent')) return 'no';
    if (question.includes('Type install')) return 'install';
    return answers.shift() ?? '';
  }, output() {}, error() {} });
  assert.equal(status, 1);
  assert.equal(readFileSync(rolePath, 'utf8'), invalidRole);
});

test('Codex confirmation-time config drift is refused before backup or receipt creation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-drift-'));
  const project = join(root, 'project'), home = join(root, 'home');
  mkdirSync(project); mkdirSync(home);
  const configDir = join(project, '.codex'); mkdirSync(configDir);
  const configPath = join(configDir, 'config.toml');
  const original = 'model = "original-model"\n'; writeFileSync(configPath, original);
  const answers = roleAnswers('drift-model');
  let changed = false;
  await assert.rejects(installCodex({ scope: 'project', project, home, ask: async question => {
    const answer = answers.shift() ?? '';
    if (question.includes('Type install')) { writeFileSync(configPath, 'model = "concurrent-user-model"\n'); changed = true; return 'install'; }
    return answer;
  }, output() {}, error() {} }), /changed while confirmation was open/);
  assert.equal(changed, true);
  assert.equal(readFileSync(configPath, 'utf8'), 'model = "concurrent-user-model"\n');
  assert.equal(existsSync(join(project, '.codex', 'agents', 'lead.toml')), false);
  assert.equal(existsSync(join(home, 'Projects', 'advanced-harness-backups')), false);
});

test('Codex partial file failure restores verified prior state and clears pending evidence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-partial-'));
  const project = join(root, 'project'), home = join(root, 'home');
  mkdirSync(project); mkdirSync(home);
  let saves = 0;
  const save = (...args: Parameters<typeof saveInstallation>) => {
    saves++;
    if (saves === 2) throw new Error('injected second-file failure');
    return saveInstallation(...args);
  };
  const errors: string[] = [];
  const answers = roleAnswers('partial-model');
  await assert.rejects(installCodex({ scope: 'project', project, home, ask: async () => answers.shift() ?? '', output() {}, error: message => errors.push(message), save }), /injected second-file failure/);
  assert.equal(existsSync(join(project, '.codex', 'config.toml')), false);
  assert.equal(existsSync(join(project, '.codex', 'agents', 'lead.toml')), false);
  const recovery = join(home, 'Projects', 'advanced-harness-backups');
  assert.equal(readdirSync(recovery).some(name => name.startsWith('native-install-')), false);
  assert.equal(errors.some(message => message.includes('pending recovery evidence retained')), false);
});

test('Codex write-then-throw failures at early and manifest stages roll back only verified writes', async () => {
  for (const failureAt of [1, 17]) {
    const root = mkdtempSync(join(tmpdir(), `codex-write-throw-${failureAt}-`));
    const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
    let writes = 0;
    const save = (...args: Parameters<typeof saveInstallation>) => {
      const backup = saveInstallation(...args);
      if (++writes === failureAt) throw new Error(`write then throw ${failureAt}`);
      return backup;
    };
    const answers = roleAnswers('throw-model');
    await assert.rejects(installCodex({ scope: 'project', project, home, ask: async () => answers.shift() ?? '', output() {}, error() {}, save }), /write then throw/);
    assert.equal(existsSync(join(project, '.codex', 'config.toml')), false);
    assert.equal(existsSync(join(project, '.codex', '.advanced-harness-state.json')), false);
    const recovery = join(home, 'Projects', 'advanced-harness-backups');
    assert.equal(readdirSync(recovery).some(name => name.startsWith('native-install-')), false);
  }
});

test('Codex rollback preserves divergent concurrent content and retains pending evidence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-divergent-rollback-'));
  const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
  const configPath = join(project, '.codex', 'config.toml');
  let writes = 0;
  const save = (...args: Parameters<typeof saveInstallation>) => {
    if (++writes === 2) throw new Error('injected later failure');
    const backup = saveInstallation(...args);
    writeFileSync(configPath, '# concurrent edit wins\n');
    return backup;
  };
  const errors: string[] = [];
  const answers = roleAnswers('divergent-model');
  await assert.rejects(installCodex({ scope: 'project', project, home, ask: async () => answers.shift() ?? '', output() {}, error: message => errors.push(message), save }), /injected later failure/);
  assert.equal(readFileSync(configPath, 'utf8'), '# concurrent edit wins\n');
  assert.ok(errors.some(message => message.includes('rollback was incomplete')));
  const recovery = join(home, 'Projects', 'advanced-harness-backups');
  assert.ok(readdirSync(recovery).some(name => name.startsWith('native-install-')));
});

test('Codex rollback retains evidence when a backup changes after creation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-changed-backup-'));
  const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
  const config = join(project, '.codex', 'config.toml'); mkdirSync(join(project, '.codex'));
  writeFileSync(config, 'sandbox_mode = "workspace-write"\n');
  let saves = 0;
  const save = (...args: Parameters<typeof saveInstallation>) => {
    const backup = saveInstallation(...args);
    if (++saves === 1) { if (backup) writeFileSync(backup, 'concurrent replacement\n'); throw new Error('injected failure after changed backup'); }
    return backup;
  };
  const errors: string[] = [];
  const answers = roleAnswers('changed-backup');
  await assert.rejects(installCodex({ scope: 'project', project, home, ask: async () => answers.shift() ?? '', output() {}, error: message => errors.push(message), save }), /injected failure/);
  assert.equal(readFileSync(config, 'utf8'), 'sandbox_mode = "workspace-write"\n');
  assert.ok(errors.some(message => message.includes('cleanup was incomplete')));
  const recovery = join(home, 'Projects', 'advanced-harness-backups');
  assert.ok(readdirSync(recovery).some(name => name.startsWith('native-install-')));
});

test('Codex returned backup without creation evidence is preserved, while callback-reported backups are cleaned up', async () => {
  for (const duplicate of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), 'codex-returned-backup-'));
    const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
    const config = join(project, '.codex', 'config.toml'); mkdirSync(dirname(config), { recursive: true }); writeFileSync(config, 'sandbox_mode = "workspace-write"\n');
    let called = 0;
    const save = (...args: Parameters<typeof saveInstallation>) => {
      called++;
      const [path, before, content, parent, onBackup, onDirectory] = args;
      const backup = saveInstallation(path, before, content, parent, duplicate ? onBackup : undefined, duplicate ? onDirectory : undefined);
      if (called === 2) throw new Error('injected after write with returned backup');
      return backup;
    };
    const answers = roleAnswers('returned-model');
    await assert.rejects(installCodex({ scope: 'project', project, home, ask: async () => answers.shift() ?? '', output() {}, error() {}, save }), /injected after write with returned backup/);
    const recovery = join(home, 'Projects', 'advanced-harness-backups');
    const entries = existsSync(recovery) ? readdirSync(recovery) : [];
    // Callback-reported backups are attributable and removed; a backup only returned by the saver has no
    // creation evidence, so rollback keeps it and the pending receipt.
    assert.equal(entries.some(name => name.startsWith('native-install-')), !duplicate);
    assert.equal(entries.some(name => !name.startsWith('native-install-')), !duplicate);
  }
});

test('Codex rollback preserves concurrent files in transaction-created directories and pending evidence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-concurrent-dir-'));
  const project = join(root, 'project'), home = join(root, 'home'); mkdirSync(project); mkdirSync(home);
  const config = join(project, '.codex', 'config.toml'); mkdirSync(join(project, '.codex'));
  writeFileSync(config, 'sandbox_mode = "workspace-write"\n');
  let saves = 0;
  const save = (...args: Parameters<typeof saveInstallation>) => {
    const backup = saveInstallation(...args);
    if (++saves === 1) { if (backup) writeFileSync(join(dirname(backup), 'concurrent.txt'), 'keep me'); throw new Error('injected failure with concurrent backup sibling'); }
    return backup;
  };
  const errors: string[] = [];
  const answers = roleAnswers('concurrent-dir');
  await assert.rejects(installCodex({ scope: 'project', project, home, ask: async () => answers.shift() ?? '', output() {}, error: message => errors.push(message), save }), /injected failure/);
  const recovery = join(home, 'Projects', 'advanced-harness-backups');
  const children = readdirSync(recovery).filter(name => !name.startsWith('native-install-'));
  const transactionDir = join(recovery, children[0]!);
  assert.equal(readFileSync(join(transactionDir, 'concurrent.txt'), 'utf8'), 'keep me');
  assert.ok(errors.some(message => message.includes('cleanup was incomplete')));
  assert.ok(readdirSync(recovery).some(name => name.startsWith('native-install-')));
});

test('CLI-used host selection retries; Codex scope defaults to global on Enter and cancel writes nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-prompt-flow-'));
  const home = join(root, 'home'); mkdirSync(home, { recursive: true });
  const answers = ['unknown-host', 'codex'];
  const questions: Array<[string, string | undefined]> = [];
  const answer = codexFlowAnswer('cancel');
  const ask = async (question: string, suggested?: string) => { questions.push([question, suggested]); return answers.shift() ?? await answer(question); };
  const output: string[] = [];
  const host = await askHostSelection(ask, 'opencode', message => output.push(message));
  assert.equal(host, 'codex');
  const status = await runInstallerFlow({ host }, { ask, output: message => output.push(message), error: message => output.push(message), cwd: root, home });
  assert.equal(status, 0);
  assert.deepEqual(questions.find(([question]) => question.startsWith('Install scope')), ['Install scope: project or global', 'global']);
  assert.equal(questions.some(([question]) => question === 'Project directory'), false, 'no project prompt for a global Codex install');
  assert.ok(output.some(line => /Cancelled\. No files, backups, or receipts were written\./.test(line)), output.join('\n'));
  assert.equal(existsSync(join(home, '.codex')), false);
  assert.equal(existsSync(join(home, 'Projects', 'advanced-harness-backups')), false);
});

test('Codex update refreshes harness-owned roles after a source change without asking for overwrite consent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-owned-refresh-'));
  const project = join(root, 'project'), home = join(root, 'home'), agents = join(root, 'agents');
  mkdirSync(project); mkdirSync(home); cpSync(fileURLToPath(new URL('../agents/', import.meta.url)), agents, { recursive: true });
  const first = roleAnswers('owned-model');
  assert.equal(await installCodex({ scope: 'project', project, home, agentsDirectory: agents, ask: async () => first.shift() ?? '', output() {}, error() {} }), 0);
  const leadPath = join(project, '.codex', 'agents', 'lead.toml');
  const installed = readFileSync(leadPath, 'utf8');
  const lead = join(agents, 'lead.md');
  writeFileSync(lead, readFileSync(lead, 'utf8').replace(/^description: .*$/m, 'description: Refreshed lead description from a newer harness'));
  const questions: string[] = [];
  const update = ['', ...Array.from({ length: 8 }, () => ['', '']).flat(), 'install'];
  assert.equal(await installCodex({ scope: 'project', project, home, agentsDirectory: agents, ask: async question => { questions.push(question); return update.shift() ?? ''; }, output() {}, error() {} }), 0);
  assert.equal(questions.some(question => question.includes('Overwrite customized/unowned')), false);
  const refreshed = readFileSync(leadPath, 'utf8');
  assert.notEqual(refreshed, installed);
  assert.match(refreshed, /Refreshed lead description from a newer harness/);
  assert.match(refreshed, /model = "owned-model"/);
});

test('Codex declined overwrite says the requested model and effort were not applied', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-declined-'));
  const project = join(root, 'project'), home = join(root, 'home');
  mkdirSync(project); mkdirSync(home);
  const first = roleAnswers('first-model');
  assert.equal(await installCodex({ scope: 'project', project, home, ask: async () => first.shift() ?? '', output() {}, error() {} }), 0);
  const leadPath = join(project, '.codex', 'agents', 'lead.toml');
  const edited = readFileSync(leadPath, 'utf8').replace('first-model', 'user-edited-model');
  writeFileSync(leadPath, edited);
  const output: string[] = [];
  const answers = ['', ...Array.from({ length: 8 }, () => ['requested-model', 'high']).flat(), 'no', 'install'];
  const status = await installCodex({ scope: 'project', project, home, ask: async () => answers.shift() ?? '', output: line => output.push(line), error() {} });
  assert.equal(status, 1, 'declining leaves the requested assignment unapplied, so installation is not reported as complete');
  assert.ok(output.some(line => line.includes('Install will remain incomplete') && line.includes('lead')), output.join('\n'));
  assert.equal(readFileSync(leadPath, 'utf8'), edited);
  assert.ok(output.some(line => /Preserving customized Codex agent: .*lead\.toml; the model and reasoning effort entered for it were not applied/.test(line)), output.join('\n'));
});

test('Codex declined overwrite reports incomplete even when every other selected file is already current', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-declined-nochange-'));
  const project = join(root, 'project'), home = join(root, 'home');
  mkdirSync(project); mkdirSync(home);
  const first = roleAnswers('stable-model');
  assert.equal(await installCodex({ scope: 'project', project, home, ask: async () => first.shift() ?? '', output() {}, error() {} }), 0);
  const leadPath = join(project, '.codex', 'agents', 'lead.toml');
  const edited = readFileSync(leadPath, 'utf8').replace('stable-model', 'user-edited-model');
  writeFileSync(leadPath, edited);
  const recovery = join(home, 'Projects', 'advanced-harness-backups');
  const receiptsBefore = readdirSync(recovery).sort();
  const output: string[] = [];
  // Same answers as the install, so every other file and the state are already current; only lead differs.
  const answers = ['', ...Array.from({ length: 8 }, () => ['stable-model', 'medium']).flat(), 'no', 'install'];
  const status = await installCodex({ scope: 'project', project, home, ask: async () => answers.shift() ?? '', output: line => output.push(line), error() {} });
  assert.equal(status, 1, output.join('\n'));
  assert.ok(output.some(line => line.includes('Nothing was written') && line.includes('not applied')), output.join('\n'));
  assert.equal(readFileSync(leadPath, 'utf8'), edited);
  assert.deepEqual(readdirSync(recovery).sort(), receiptsBefore, 'no new receipts or backups');
});

// ADR-014 (#265 U3.4): the installed Codex preflight runtime. Role-process mode at global scope only.
const codexRepoRoot = fileURLToPath(new URL('..', import.meta.url));
const codexStatePath = (home: string) => join(home, '.codex', '.advanced-harness-state.json');
const codexRuntimeFolder = (home: string) => preflightRuntimeFolder({ host: 'codex', scope: 'global', home });
const codexReceipt = (recovery: string, home: string) => discoverReceiptChain(recovery, codexStatePath(home), 'codex').head!.receipt as V2Receipt;

/** Recursive snapshot: relative paths to size and SHA-256 for files, and a `dir` marker for directories. */
function snapshotTree(dir: string, base = dir): Record<string, string> {
  const entries: Record<string, string> = {};
  if (!existsSync(dir)) return entries;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = relative(base, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      entries[`${rel}/`] = 'dir';
      Object.assign(entries, snapshotTree(full, base));
    } else {
      const bytes = readFileSync(full);
      entries[rel] = `${bytes.length}:${createHash('sha256').update(bytes).digest('hex')}`;
    }
  }
  return entries;
}

/** Flow dependencies for a global Codex install or update, with the recovery directory kept inside the test root. */
const codexFlowDeps = (root: string, home: string, recovery: string, ask: (question: string, suggested?: string) => Promise<string>, output: string[], errors: string[] = []) =>
  ({ ask, output: (message: string) => { output.push(message); }, error: (message: string) => { errors.push(message); }, cwd: root, home, recoveryDirectory: recovery });

test('Codex global install writes the codex-global preflight runtime with digest-only receipt entries (ADR-014, #265 U3.4)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-runtime-install-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), recovery = join(root, 'recovery');
  mkdirSync(home);
  const output: string[] = [], errors: string[] = [];
  assert.equal(await runInstallerFlow({ host: 'codex', scope: 'global' }, codexFlowDeps(root, home, recovery, codexFlowAnswer('install'), output, errors)), 0, errors.join('\n') || output.join('\n'));
  const folder = codexRuntimeFolder(home);
  const receipt = codexReceipt(recovery, home);
  const plan = planPreflightRuntime(codexRepoRoot, receipt.harnessVersion!);
  const managed = (receipt.managedFiles ?? []).filter(entry => entry.kind === 'preflight-runtime');
  assert.deepEqual(managed.map(entry => entry.path).sort(), [...plan.files.map(file => file.relativePath), 'runtime.json'].map(relativePath => resolve(join(folder, ...relativePath.split('/')))).sort());
  for (const entry of managed) {
    assert.deepEqual(entry.before, { absent: true }, entry.path);
    assert.deepEqual(Object.keys(entry.after), ['digest'], entry.path);
  }
  for (const file of plan.files) {
    assert.equal(createHash('sha256').update(readFileSync(resolve(join(folder, ...file.relativePath.split('/'))))).digest('hex'), file.digest, file.relativePath);
  }
  assert.equal(readFileSync(join(folder, 'runtime.json'), 'utf8'), plan.runtimeJson);
  assert.ok(output.some(line => line.startsWith('Preflight runtime written:')), output.join('\n'));
  // The CLI flow installs role-process mode, so the installed Operator profile names the runtime command (#278).
  const operator = readFileSync(join(home, '.codex', 'harness-operator.config.toml'), 'utf8');
  assert.ok(operator.includes(JSON.stringify(`node "${folder}/scripts/preflight.ts"`).slice(1, -1)), 'the installed Operator profile names the runtime command');
  assert.ok(!operator.includes('npm run harness:preflight'), 'no checkout command remains in the installed Operator profile');
});

test('Codex project-scope install and update exit 2 with no writes and no project runtime folder (ADR-014 D2, #265 U3.4)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-runtime-project-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project'), home = join(root, 'home'), recovery = join(root, 'recovery');
  mkdirSync(project); mkdirSync(home);
  const before = snapshotTree(root);
  let prompts = 0;
  const output: string[] = [];
  const deps = codexFlowDeps(root, home, recovery, async () => { prompts++; return ''; }, output);
  assert.equal(await runInstallerFlow({ host: 'codex', scope: 'project', project }, deps), 2);
  assert.equal(await runUpdateFlow({ host: 'codex', scope: 'project', project }, deps), 2);
  assert.equal(prompts, 0, 'refused before any prompt');
  assert.deepEqual(snapshotTree(root), before, 'no project files, runtime folder, backup, or receipt');
  assert.equal(existsSync(join(project, '.advanced-harness')), false);
  assert.equal(existsSync(join(home, '.advanced-harness')), false);
});

test('Codex update deploys a missing preflight runtime after the preview and the final confirmation (ADR-014 D5, #265 H1)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-runtime-missing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), recovery = join(root, 'recovery');
  mkdirSync(home);
  const installOutput: string[] = [];
  assert.equal(await runInstallerFlow({ host: 'codex', scope: 'global' }, codexFlowDeps(root, home, recovery, codexFlowAnswer('install'), installOutput)), 0, installOutput.join('\n'));
  const folder = codexRuntimeFolder(home);
  rmSync(folder, { recursive: true, force: true });
  let absentAtConfirm = false, previewedMissing = false;
  const output: string[] = [], errors: string[] = [];
  const answer = async (question: string) => {
    if (question.startsWith('Type install')) {
      absentAtConfirm = !existsSync(folder);
      previewedMissing = output.some(line => line.startsWith('  write (new): ') && line.endsWith('runtime.json'));
      return 'install';
    }
    return codexFlowAnswer('install')(question);
  };
  assert.equal(await runUpdateFlow({ host: 'codex', scope: 'global' }, codexFlowDeps(root, home, recovery, answer, output, errors)), 0, errors.join('\n'));
  assert.equal(previewedMissing, true, 'the preview lists the missing runtime before the confirmation');
  assert.equal(absentAtConfirm, true, 'nothing is written before the confirmation');
  const receipt = codexReceipt(recovery, home);
  const plan = planPreflightRuntime(codexRepoRoot, receipt.harnessVersion!);
  assert.equal(readFileSync(join(folder, 'runtime.json'), 'utf8'), plan.runtimeJson);
  const managed = (receipt.managedFiles ?? []).filter(entry => entry.kind === 'preflight-runtime');
  assert.equal(managed.length, plan.files.length + 1, 'every runtime file is a receipt entry');
  assert.ok(output.some(line => line.startsWith('Preflight runtime written:') && line.endsWith(`(${plan.files.length + 1} file(s)).`)), output.join('\n'));
});

test('Codex update asks before replacing a locally modified preflight runtime file, and declining writes nothing (ADR-014 D5, #265 H2)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-runtime-decline-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), recovery = join(root, 'recovery');
  mkdirSync(home);
  assert.equal(await runInstallerFlow({ host: 'codex', scope: 'global' }, codexFlowDeps(root, home, recovery, codexFlowAnswer('install'), [])), 0);
  const script = join(codexRuntimeFolder(home), 'scripts', 'preflight.ts');
  writeFileSync(script, 'edited locally\n');
  const before = snapshotTree(root);
  let candidateDefault: string | undefined;
  let confirmReached = false;
  const output: string[] = [], errors: string[] = [];
  const answer = async (question: string, suggested?: string) => {
    if (question.startsWith('Replace 1 locally modified or unowned preflight runtime file(s)')) { candidateDefault = suggested; return ''; }
    if (question.startsWith('Type install')) { confirmReached = true; return 'install'; }
    return codexFlowAnswer('install')(question);
  };
  assert.equal(await runUpdateFlow({ host: 'codex', scope: 'global' }, codexFlowDeps(root, home, recovery, answer, output, errors)), 0, errors.join('\n'));
  assert.equal(candidateDefault, 'no', 'the default answer is No');
  assert.equal(confirmReached, false, 'the final confirmation is not reached after a declined replacement');
  assert.ok(output.some(line => /Update cancelled: the locally modified or unowned preflight runtime files were not replaced/.test(line)), output.join('\n'));
  assert.equal(readFileSync(script, 'utf8'), 'edited locally\n');
  assert.deepEqual(snapshotTree(root), before, 'no file, backup, or receipt written anywhere under the test root');
});

test('Codex update with a closed runtime-replace prompt returns exit 2 with the error wording and writes nothing (ADR-014 D5, #265 U3.4)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-runtime-closed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), recovery = join(root, 'recovery');
  mkdirSync(home);
  assert.equal(await runInstallerFlow({ host: 'codex', scope: 'global' }, codexFlowDeps(root, home, recovery, codexFlowAnswer('install'), [])), 0);
  writeFileSync(join(codexRuntimeFolder(home), 'scripts', 'preflight.ts'), 'edited locally\n');
  const before = snapshotTree(root);
  const errors: string[] = [];
  const answer = async (question: string) => {
    if (question.startsWith('Replace 1 locally modified or unowned preflight runtime file(s)')) throw new Error('closed');
    return codexFlowAnswer('install')(question);
  };
  assert.equal(await runUpdateFlow({ host: 'codex', scope: 'global' }, codexFlowDeps(root, home, recovery, answer, [], errors)), 2);
  assert.ok(errors.some(line => /Preflight runtime update cancelled because an interactive prompt was rejected or closed; no changes made\./.test(line)), errors.join('\n'));
  assert.deepEqual(snapshotTree(root), before, 'a closed replacement prompt during update writes nothing');
});

test('Codex explicit yes replaces the locally modified preflight runtime file, records its digest, and keeps no backup (ADR-014 D5, #265 H2)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-runtime-replace-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), recovery = join(root, 'recovery');
  mkdirSync(home);
  assert.equal(await runInstallerFlow({ host: 'codex', scope: 'global' }, codexFlowDeps(root, home, recovery, codexFlowAnswer('install'), [])), 0);
  const script = join(codexRuntimeFolder(home), 'scripts', 'preflight.ts');
  writeFileSync(script, 'edited locally\n');
  const errors: string[] = [];
  const answer = async (question: string) => (question.startsWith('Replace 1 locally modified') || question.startsWith('Type install') ? (question.startsWith('Replace') ? 'yes' : 'install') : codexFlowAnswer('install')(question));
  assert.equal(await runUpdateFlow({ host: 'codex', scope: 'global' }, codexFlowDeps(root, home, recovery, answer, [], errors)), 0, errors.join('\n'));
  const receipt = codexReceipt(recovery, home);
  const plan = planPreflightRuntime(codexRepoRoot, receipt.harnessVersion!);
  const planned = plan.files.find(file => file.relativePath === 'scripts/preflight.ts')!;
  assert.equal(createHash('sha256').update(readFileSync(script)).digest('hex'), planned.digest);
  const entry = (receipt.managedFiles ?? []).find(item => resolve(item.path) === resolve(script));
  assert.deepEqual(entry?.after, { digest: planned.digest }, 'the receipt records the replaced digest');
  assert.deepEqual(entry?.before, { absent: true }, 'the earliest before-state is kept');
  const edited = Buffer.from('edited locally\n');
  assert.ok(!Object.values(snapshotTree(recovery)).includes(`${edited.length}:${createHash('sha256').update(edited).digest('hex')}`), 'the replaced bytes are not backed up');
});

test('a second Codex update with an unchanged preflight runtime is a no-op (ADR-014 D5, #265 U3.4)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-runtime-noop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), recovery = join(root, 'recovery');
  mkdirSync(home);
  assert.equal(await runInstallerFlow({ host: 'codex', scope: 'global' }, codexFlowDeps(root, home, recovery, codexFlowAnswer('install'), [])), 0);
  const folder = codexRuntimeFolder(home);
  const runtimeBefore = snapshotTree(folder), recoveryBefore = snapshotTree(recovery);
  const errors: string[] = [];
  assert.equal(await runUpdateFlow({ host: 'codex', scope: 'global' }, codexFlowDeps(root, home, recovery, codexFlowAnswer('install'), [], errors)), 0, errors.join('\n'));
  assert.deepEqual(snapshotTree(folder), runtimeBefore, 'runtime folder unchanged');
  assert.deepEqual(snapshotTree(recovery), recoveryBefore, 'no new receipt or backup');
});

test('Codex doctor reports the installed preflight runtime status read-only (ADR-014 D4, #265 U3.4)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-runtime-doctor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), recovery = join(root, 'recovery');
  mkdirSync(home);
  assert.equal(await runInstallerFlow({ host: 'codex', scope: 'global' }, codexFlowDeps(root, home, recovery, codexFlowAnswer('install'), [])), 0);
  const before = snapshotTree(root);
  const report = diagnoseCodexPreflightRuntime({ home, recoveryDirectory: recovery });
  assert.equal(report.status, 'present');
  assert.equal(report.receiptReadable, true);
  assert.deepEqual(report.drift, []);
  assert.deepEqual(snapshotTree(root), before, 'the doctor writes nothing');
  writeFileSync(join(codexRuntimeFolder(home), 'scripts', 'preflight.ts'), 'edited locally\n');
  const edited = snapshotTree(root);
  const drifted = diagnoseCodexPreflightRuntime({ home, recoveryDirectory: recovery });
  assert.equal(drifted.status, 'unmatched');
  assert.ok(drifted.drift.some(item => item.reason === 'changed' && item.path.endsWith('preflight.ts')));
  assert.ok(formatPreflightRuntimeReport(drifted, 'global').includes('  Status: unmatched'));
  assert.deepEqual(snapshotTree(root), edited, 'still read-only after drift');
});

test('Codex role-process install without a harness version stamp stops before any write (ADR-014 D3, #265 H6)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-runtime-h6-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), recovery = join(root, 'recovery');
  mkdirSync(home);
  const before = snapshotTree(root);
  let prompted = false;
  await assert.rejects(installCodex({ scope: 'global', home, recoveryDirectory: recovery, mode: 'role-processes', ask: async () => { prompted = true; return ''; }, output() {}, error() {} }), /requires a harness version stamp/);
  assert.equal(prompted, false, 'no prompt before the stamp check');
  assert.deepEqual(snapshotTree(root), before, 'no runtime folder, config, receipt, or backup');
});

test('Codex role prompts name the installed Operator command, and the role-process doctor agrees (ADR-014 D7, #265 U3.4)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-runtime-prompt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), recovery = join(root, 'recovery');
  mkdirSync(home);
  const status = await installCodex({ scope: 'global', home, recoveryDirectory: recovery, mode: 'role-processes', harnessVersion: { version: '9.8.7', commit: 'test-commit' }, ask: codexFlowAnswer('install'), output() {}, error() {} });
  assert.equal(status, 0);
  const command = `node "${codexRuntimeFolder(home)}/scripts/preflight.ts"`;
  const operator = readFileSync(join(home, '.codex', 'harness-operator.config.toml'), 'utf8');
  assert.ok(operator.includes(JSON.stringify(command).slice(1, -1)), 'the Operator profile names the installed command');
  assert.ok(!operator.includes('npm run harness:preflight'), 'no checkout command remains in the Operator profile');
  for (const role of ['researcher', 'planner', 'implementer', 'reviewer', 'qa', 'operator', 'external']) {
    const profile = readFileSync(join(home, '.codex', `harness-${role}.config.toml`), 'utf8');
    assert.match(profile, /^developer_instructions = "Codex host notes \(role-process mode\)\. /m, `${role} profile opens with the host notes (#328)`);
  }
  const doctor = await diagnoseCodex({ home });
  assert.equal(doctor.ok, true, doctor.issues.join('\n'));
});

test('Codex harness:update converts a legacy shared-agents global install to role-process mode and deploys the runtime (#278)', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-shared-legacy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), recovery = join(root, 'recovery');
  mkdirSync(home);
  // Shared-agents mode is reachable only through a direct installCodex call without a mode option; the CLI always selects role-process mode.
  assert.equal(await installCodex({ scope: 'global', home, recoveryDirectory: recovery, ask: codexFlowAnswer('install'), output() {}, error() {} }), 0);
  assert.equal(JSON.parse(readFileSync(codexStatePath(home), 'utf8')).mode, undefined, 'the legacy install has no role-process mode');
  assert.equal(existsSync(codexRuntimeFolder(home)), false, 'the legacy install has no runtime folder');
  const errors: string[] = [], output: string[] = [];
  assert.equal(await runUpdateFlow({ host: 'codex', scope: 'global' }, codexFlowDeps(root, home, recovery, codexFlowAnswer('install'), output, errors)), 0, errors.join('\n') || output.join('\n'));
  assert.equal(JSON.parse(readFileSync(codexStatePath(home), 'utf8')).mode, 'role-processes', 'the update records role-process mode');
  const folder = codexRuntimeFolder(home);
  assert.ok(existsSync(join(folder, 'runtime.json')), 'the update writes runtime.json');
  assert.ok(existsSync(join(folder, 'scripts', 'preflight.ts')), 'the update writes the preflight entry point');
  const operator = readFileSync(join(home, '.codex', 'harness-operator.config.toml'), 'utf8');
  assert.ok(operator.includes(JSON.stringify(`node "${folder}/scripts/preflight.ts"`).slice(1, -1)), 'the updated Operator profile names the runtime command');
  assert.ok(!operator.includes('npm run harness:preflight'), 'no checkout command remains in the updated Operator profile');
});

test('invalid answers to the Codex runtime replacement prompt stop the whole update with exit 0 and zero writes (F-02)', async t => {
  for (const invalid of ['maybe', '1']) {
    const root = makeTempRoot('codex-runtime-invalid-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, 'home'), recovery = join(root, 'recovery');
    mkdirSync(home);
    assert.equal(await runInstallerFlow({ host: 'codex', scope: 'global' }, codexFlowDeps(root, home, recovery, codexFlowAnswer('install'), [])), 0);
    writeFileSync(join(codexRuntimeFolder(home), 'scripts', 'preflight.ts'), 'edited locally\n');
    const before = snapshotTree(root);
    const output: string[] = [];
    const errors: string[] = [];
    let confirmReached = false;
    const answer = async (question: string) => {
      if (question.startsWith('Replace 1 locally modified or unowned preflight runtime file(s)')) return invalid;
      if (question.startsWith('Type install')) { confirmReached = true; return 'install'; }
      return codexFlowAnswer('install')(question);
    };
    assert.equal(await runUpdateFlow({ host: 'codex', scope: 'global' }, codexFlowDeps(root, home, recovery, answer, output, errors)), 0, errors.join('\n'));
    assert.equal(confirmReached, false, invalid);
    assert.ok(output.some(line => line.startsWith('Update cancelled: the locally modified or unowned preflight runtime files were not replaced')), invalid);
    assert.deepEqual(snapshotTree(root), before, invalid);
  }
});

test('Codex update runtime write failures roll back cleanly before write and retain pending recovery on partial write (F-02, F-03)', async t => {
  // 1. Clean pre-write failure on an owned outdated runtime file preserves prior digest; rerun updates without prompting.
  const cleanRoot = makeTempRoot('codex-runtime-cleanfail-');
  t.after(() => rmSync(cleanRoot, { recursive: true, force: true }));
  const cleanHome = join(cleanRoot, 'home'), cleanRecovery = join(cleanRoot, 'recovery');
  mkdirSync(cleanHome);
  assert.equal(await runInstallerFlow({ host: 'codex', scope: 'global' }, codexFlowDeps(cleanRoot, cleanHome, cleanRecovery, codexFlowAnswer('install'), [])), 0);
  const folder = codexRuntimeFolder(cleanHome);
  const runtimeJson = join(folder, 'runtime.json');
  const priorReceipt = codexReceipt(cleanRecovery, cleanHome);
  const oldPlan = planPreflightRuntime(codexRepoRoot, { version: '0.0.1-old', commit: 'a'.repeat(40) });
  const oldDeployment = planPreflightRuntimeDeployment(oldPlan, codexRepoRoot, folder, priorReceipt.managedFiles, { mode: 'update' });
  applyPreflightRuntimeDeployment(oldDeployment, { replaceCandidates: true });
  const statePath = codexStatePath(cleanHome);
  const stateText = readFileSync(statePath, 'utf8');
  const chain = discoverReceiptChain(cleanRecovery, statePath, 'codex');
  const backdatedManaged = structuredClone(priorReceipt.managedFiles ?? []);
  for (const ev of oldDeployment.evidence) {
    const existing = backdatedManaged.find(item => resolve(item.path) === resolve(ev.path));
    if (existing) existing.after = ev.after;
  }
  finalizeSuccessor(writePendingSuccessor(chain, createSuccessorReceipt(chain, stateText, stateText, {}, undefined, { host: 'codex', managedFiles: backdatedManaged })), stateText);
  const beforeDigest = createHash('sha256').update(readFileSync(runtimeJson)).digest('hex');

  await assert.rejects(
    installCodex({
      scope: 'global',
      home: cleanHome,
      recoveryDirectory: cleanRecovery,
      mode: 'role-processes',
      operation: 'update',
      harnessVersion: priorReceipt.harnessVersion!,
      ask: codexFlowAnswer('install'),
      output() {},
      error() {},
      applyPreflightRuntime: () => { throw new Error('simulated disk error before write'); },
    }),
    /simulated disk error before write/
  );
  assert.equal(readdirSync(cleanRecovery).some(file => file.endsWith('.json') && JSON.parse(readFileSync(join(cleanRecovery, file), 'utf8')).status === 'pending'), false);
  const entryAfterFail = (codexReceipt(cleanRecovery, cleanHome).managedFiles ?? []).find(item => resolve(item.path) === resolve(runtimeJson));
  assert.deepEqual(entryAfterFail?.after, { digest: beforeDigest });

  const rerunPrompts: string[] = [];
  const rerunOutput: string[] = [];
  const rerunErrors: string[] = [];
  const rerunStatus = await runUpdateFlow(
    { host: 'codex', scope: 'global' },
    codexFlowDeps(cleanRoot, cleanHome, cleanRecovery, async question => { rerunPrompts.push(question); return codexFlowAnswer('install')(question); }, rerunOutput, rerunErrors)
  );
  assert.equal(rerunStatus, 0, rerunErrors.join('\n'));
  assert.equal(rerunPrompts.some(question => question.startsWith('Replace ')), false);
  assert.ok(rerunOutput.some(line => line.startsWith('  replace (owned, unmodified, outdated): ') && line.endsWith('runtime.json')), rerunOutput.join('\n'));
  assert.equal(readFileSync(runtimeJson, 'utf8'), planPreflightRuntime(codexRepoRoot, priorReceipt.harnessVersion!).runtimeJson);

  // 2. Partial write failure retains pending recovery evidence without finalizing the successor receipt.
  const partialRoot = makeTempRoot('codex-runtime-partialfail-');
  t.after(() => rmSync(partialRoot, { recursive: true, force: true }));
  const partialHome = join(partialRoot, 'home'), partialRecovery = join(partialRoot, 'recovery');
  mkdirSync(partialHome);
  assert.equal(await runInstallerFlow({ host: 'codex', scope: 'global' }, codexFlowDeps(partialRoot, partialHome, partialRecovery, codexFlowAnswer('install'), [])), 0);
  const partialFolder = codexRuntimeFolder(partialHome);
  const partialVersion = codexReceipt(partialRecovery, partialHome).harnessVersion!;
  rmSync(partialFolder, { recursive: true, force: true });
  const partialErrors: string[] = [];
  await assert.rejects(
    installCodex({
      scope: 'global',
      home: partialHome,
      recoveryDirectory: partialRecovery,
      mode: 'role-processes',
      operation: 'update',
      harnessVersion: partialVersion,
      ask: codexFlowAnswer('install'),
      output() {},
      error: message => { partialErrors.push(message); },
      applyPreflightRuntime: deployment => {
        mkdirSync(deployment.folder, { recursive: true });
        writeFileSync(join(deployment.folder, 'runtime.json'), 'partial\n');
        throw new Error('simulated mid-write I/O error');
      },
    }),
    /simulated mid-write I\/O error/
  );
  assert.ok(partialErrors.some(line => line.includes('pending recovery evidence retained at') && line.includes('needs manual handling before rerunning') && !line.includes('only unowned or modified files block a rerun')), partialErrors.join('\n'));
  assert.ok(readdirSync(partialRecovery).some(file => file.endsWith('.json') && JSON.parse(readFileSync(join(partialRecovery, file), 'utf8')).status === 'pending'));
});
