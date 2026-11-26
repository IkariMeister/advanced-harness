import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parse as parseYaml } from 'yaml';
import { makeTempRoot } from './temp-directory.ts';
import { runInstallerFlow } from '../src/installer-flow.ts';
import { runUpdateFlow } from '../src/update-cli-flow.ts';
import { diagnoseClaudeCode, diagnoseClaudePreflightRuntime, installClaudeCode } from '../src/claude-code-adapter.ts';
import { diagnoseHost } from '../src/native-diagnostics.ts';
import { claudeChildRoles, claudeManagedTools, claudeSettingsDeny, compileClaudeSubagentFile, mappingsFor } from '../src/claude-code-compiler.ts';
import { loadRoleDefinitions } from '../src/role-definitions.ts';
import { nativeRoles } from '../src/native-role-types.ts';
import { createSuccessorReceipt, discoverReceiptChain, finalizeSuccessor, writePendingSuccessor, type V2Receipt } from '../src/receipt-lineage.ts';
import { formatPreflightRuntimeReport, preflightRuntimeFolder } from '../src/preflight-runtime-install.ts';
import { planPreflightRuntime } from '../src/preflight-runtime.ts';
import { projectId } from '../src/shared-locations.ts';

type Answer = (question: string, suggested?: string) => string;

function harness(t: { after(fn: () => void): void }, answer: Answer = () => '') {
  const root = makeTempRoot('claude-install-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  mkdirSync(project);
  const recovery = join(root, 'recovery');
  const output: string[] = [];
  const errors: string[] = [];
  const prompts: string[] = [];
  const deps = {
    ask: async (question: string, suggested?: string) => { prompts.push(question); return answer(question, suggested); },
    output: (message: string) => { output.push(message); },
    error: (message: string) => { errors.push(message); },
    home: root,
    recoveryDirectory: recovery,
  };
  return { root, project, recovery, output, errors, prompts, deps };
}

const install = (h: ReturnType<typeof harness>, host = 'claude-code', scope = 'project') =>
  runInstallerFlow({ scope, project: h.project, host }, h.deps);

const backupCount = (recovery: string) => existsSync(recovery) ? readdirSync(recovery).length : 0;

const confirmOnly = (answer: string): Answer => question => question.startsWith('Type yes') ? answer : '';

/** Frontmatter of a compiled Claude subagent or command file. */
const frontmatterOf = (text: string) => parseYaml(/^---\n([\s\S]*?)\n---\n/.exec(text)![1]!) as Record<string, unknown>;
const normalizeText = (text: string) => text.replace(/\s+/g, ' ');
const operatorAdvisory = 'operator: shell "gh *" deny is instruction only; Claude Code does not enforce it.';

test('Enter at the Claude confirmation cancels with no project files, backups, or receipts', async t => {
  const h = harness(t, confirmOnly(''));
  assert.equal(await install(h), 1);
  assert.equal(existsSync(join(h.project, 'CLAUDE.md')), false);
  assert.equal(existsSync(join(h.project, '.claude')), false);
  assert.equal(existsSync(h.recovery), false);
  assert.ok(h.output.some(line => /Installation canceled by user\. No files written\./.test(line)));
  assert.equal(h.prompts.filter(question => question.startsWith('Type yes')).length, 1, 'Enter is not retried or defaulted to yes');
});

test('an explicit no and an unrecognized answer both cancel without writes', async t => {
  for (const answer of ['no', 'maybe']) {
    const h = harness(t, confirmOnly(answer));
    assert.equal(await install(h), 1, answer);
    assert.equal(existsSync(join(h.project, 'CLAUDE.md')), false, answer);
    assert.equal(existsSync(join(h.project, '.claude')), false, answer);
    assert.equal(existsSync(h.recovery), false, answer);
  }
});

test('typing yes installs the full project footprint, and a repeated run writes no backups or receipts', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0);
  assert.ok(existsSync(join(h.project, 'CLAUDE.md')));
  for (const role of nativeRoles) assert.ok(existsSync(join(h.project, '.claude', 'agents', `${role}.md`)), role);
  for (const id of ['start-issue', 'review-pr', 'address-pr-feedback', 'report-defect', 'assess-debt', 'grill-me', 'document-agents']) {
    assert.ok(existsSync(join(h.project, '.claude', 'commands', `${id}.md`)), id);
  }
  assert.ok(existsSync(join(h.project, '.claude', 'settings.json')));
  assert.equal(existsSync(join(h.project, '.mcp.json')), false, 'no MCP mapping is written');
  assert.equal(existsSync(join(h.project, '.opencode')), false);
  const settings = JSON.parse(readFileSync(join(h.project, '.claude', 'settings.json'), 'utf8'));
  assert.equal(settings.agent, 'lead');
  for (const rule of claudeSettingsDeny) assert.ok(settings.permissions.deny.includes(rule));
  // ADR-005: Operator has Bash; its fetch upload-pack/-u denies are project settings; its remote Git and gh denies are instruction only.
  for (const rule of ['Bash(git fetch *--upl*)', 'Bash(git fetch -u*)', 'Bash(git fetch * -u*)']) assert.ok(settings.permissions.deny.includes(rule), rule);
  const operatorFile = readFileSync(join(h.project, '.claude', 'agents', 'operator.md'), 'utf8');
  assert.ok(String(frontmatterOf(operatorFile).tools).split(', ').includes('Bash'), 'Operator tools include Bash');
  assert.ok(normalizeText(operatorFile).includes('Some hosts cannot enforce your shell denies per role (on Claude Code, see ADR-005).'));
  for (const role of ['implementer', 'reviewer', 'qa']) {
    const meta = frontmatterOf(readFileSync(join(h.project, '.claude', 'agents', `${role}.md`), 'utf8'));
    assert.ok(!String(meta.tools).split(', ').includes('Bash'), role);
    assert.ok(String(meta.disallowedTools).split(', ').includes('Bash'), role);
  }
  const startIssueFile = normalizeText(readFileSync(join(h.project, '.claude', 'commands', 'start-issue.md'), 'utf8'));
  assert.ok(startIssueFile.includes('the human creates the task worktree from the updated base'));
  const leadText = readFileSync(join(h.project, '.claude', 'agents', 'lead.md'), 'utf8');
  assert.match(leadText, /tools: Read, Glob, Grep, AskUserQuestion, "?Agent\(operator/);
  for (const child of claudeChildRoles) assert.match(leadText, new RegExp(child));

  const backupsBefore = backupCount(h.recovery);
  const second = harness(t, confirmOnly('yes'));
  second.deps.recoveryDirectory = h.recovery;
  second.deps.home = h.root;
  const repeatedProject = h.project;
  const repeated = await runInstallerFlow({ scope: 'project', project: repeatedProject, host: 'claude-code' }, second.deps);
  assert.equal(repeated, 0);
  assert.equal(backupCount(h.recovery), backupsBefore, 'no new backup or receipt for an unchanged install');
  assert.ok(second.output.some(line => /No selected file needs changes/.test(line)));
  assert.equal(second.prompts.filter(question => question.startsWith('Type yes')).length, 0, 'no confirmation prompt for a no-op');
});

test('Claude Code install prints the Operator advisory denies before the typed-yes confirmation (ADR-005)', async t => {
  let advisoryBeforeConfirm = false;
  const h = harness(t, question => {
    if (!question.startsWith('Type yes')) return '';
    advisoryBeforeConfirm = h.output.includes('Advisory on Claude Code (instruction only, not enforced):') && h.output.includes(`  - ${operatorAdvisory}`);
    return 'yes';
  });
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.equal(advisoryBeforeConfirm, true, 'advisory list printed before the final confirmation');
  assert.ok(h.output.includes('Advisory on Claude Code (instruction only, not enforced):'), 'advisory list is repeated in the completion output');
});

for (const removed of ['Bash(git fetch *--upl*)', 'Bash(git fetch -u*)', 'Bash(git fetch * -u*)']) {
  test(`doctor reports a removed Operator fetch deny ${removed} and lists the advisory denies as not enforced (ADR-005)`, async t => {
    const h = harness(t, confirmOnly('yes'));
    assert.equal(await install(h), 0);
    const settingsPath = join(h.project, '.claude', 'settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    const healthy = await diagnoseClaudeCode({ project: h.project, home: h.root });
    assert.equal(healthy.ok, true, healthy.issues.join('\n'));
    assert.ok(healthy.notes.includes(`Advisory (not enforced): ${operatorAdvisory}`), healthy.notes.join('\n'));
    settings.permissions.deny = settings.permissions.deny.filter((rule: string) => rule !== removed);
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    const weakened = await diagnoseClaudeCode({ project: h.project, home: h.root });
    assert.equal(weakened.ok, false);
    assert.ok(weakened.issues.includes(`.claude/settings.json is missing deny rule ${removed}.`), weakened.issues.join('\n'));
  });
}

test('a customized command is preserved by default and replaced only on explicit overwrite, with a backup', async t => {
  const h = harness(t, confirmOnly('yes'));
  mkdirSync(join(h.project, '.claude', 'commands'), { recursive: true });
  writeFileSync(join(h.project, '.claude', 'commands', 'start-issue.md'), 'my custom start\n');
  assert.equal(await install(h), 0);
  assert.equal(readFileSync(join(h.project, '.claude', 'commands', 'start-issue.md'), 'utf8'), 'my custom start\n');
  assert.ok(h.output.some(line => /Preserving customized file: \.claude\/commands\/start-issue\.md/.test(line)));

  const overwrite = harness(t, (question) => question.includes('Overwrite customized') ? 'yes' : question.startsWith('Type yes') ? 'yes' : '');
  overwrite.deps.recoveryDirectory = h.recovery;
  overwrite.deps.home = h.root;
  const overwriteProject = h.project;
  const status = await runInstallerFlow({ scope: 'project', project: overwriteProject, host: 'claude-code' }, overwrite.deps);
  assert.equal(status, 0);
  assert.notEqual(readFileSync(join(h.project, '.claude', 'commands', 'start-issue.md'), 'utf8'), 'my custom start\n');
  assert.ok(backupCount(h.recovery) > 0);
});

test('Enter on a customized-file overwrite prompt preserves the file (default no)', async t => {
  const h = harness(t, (question) => question.startsWith('Type yes') ? 'yes' : '');
  mkdirSync(join(h.project, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(h.project, '.claude', 'agents', 'qa.md'), 'custom qa\n');
  assert.equal(await install(h), 0);
  assert.equal(readFileSync(join(h.project, '.claude', 'agents', 'qa.md'), 'utf8'), 'custom qa\n');
});

test('Enter at the global Claude confirmation cancels with no user-directory files, backups, or receipts (#146)', async t => {
  const h = harness(t, confirmOnly(''));
  assert.equal(await runInstallerFlow({ scope: 'global', host: 'claude-code' }, h.deps), 1);
  assert.equal(existsSync(join(h.root, '.claude')), false);
  assert.equal(existsSync(h.recovery), false);
  assert.ok(h.output.some(line => /Lead becomes the default agent in every/.test(line)), 'global effect is disclosed before confirmation');
});

test('global scope installs into ~/.claude, preserves user content, and leaves projects untouched (#146)', async t => {
  const h = harness(t, confirmOnly('yes'));
  const user = join(h.root, '.claude');
  mkdirSync(user);
  writeFileSync(join(user, 'CLAUDE.md'), '# My personal notes\n');
  writeFileSync(join(user, 'settings.json'), JSON.stringify({ theme: 'dark', permissions: { allow: ['Bash(ls)'] } }, null, 2) + '\n');
  assert.equal(await runInstallerFlow({ scope: 'global', host: 'claude-code' }, h.deps), 0, h.errors.join('\n'));

  for (const role of nativeRoles) assert.ok(existsSync(join(user, 'agents', `${role}.md`)), role);
  assert.ok(existsSync(join(user, 'commands', 'start-issue.md')));
  const memory = readFileSync(join(user, 'CLAUDE.md'), 'utf8');
  assert.ok(memory.startsWith('# My personal notes\n'), 'personal memory is preserved');
  assert.match(memory, /Read the current project's `AGENTS.md`/);
  assert.match(memory, /denied in `~\/\.claude\/settings\.json`/);
  assert.ok(!memory.split('\n').some(line => line.trim() === '@AGENTS.md'), 'no import that would resolve under ~/.claude');
  const settings = JSON.parse(readFileSync(join(user, 'settings.json'), 'utf8'));
  assert.equal(settings.agent, 'lead');
  assert.equal(settings.theme, 'dark');
  assert.ok(settings.permissions.allow.includes('Bash(ls)'));
  for (const rule of claudeSettingsDeny) assert.ok(settings.permissions.deny.includes(rule));
  assert.deepEqual(readdirSync(h.project), [], 'no project files written');
  assert.ok(discoverReceiptChain(h.recovery, join(user, 'settings.json'), 'claude-code').head, 'receipt keyed on ~/.claude/settings.json');

  const doctor = await diagnoseClaudeCode({ project: h.project, home: h.root });
  assert.equal(doctor.ok, true, doctor.issues.join('\n'));
  assert.ok(doctor.notes.some(note => note.includes('global Claude Code install')));

  const again = harness(t, confirmOnly('yes'));
  again.deps.home = h.root; again.deps.recoveryDirectory = h.recovery;
  assert.equal(await runInstallerFlow({ scope: 'global', host: 'claude-code' }, again.deps), 0);
  assert.ok(again.output.some(line => /No selected file needs changes/.test(line)), 'repeated global install is a no-op');
});

test('doctor inspects a valid global install when the project only has unrelated Claude files (#146)', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await runInstallerFlow({ scope: 'global', host: 'claude-code' }, h.deps), 0, h.errors.join('\n'));
  writeFileSync(join(h.project, 'CLAUDE.md'), '# Project notes, not the harness\n');
  mkdirSync(join(h.project, '.claude'));
  writeFileSync(join(h.project, '.claude', 'settings.json'), '{ "theme": "dark" }\n');
  const doctor = await diagnoseClaudeCode({ project: h.project, home: h.root });
  assert.equal(doctor.ok, true, doctor.issues.join('\n'));
  assert.ok(doctor.notes.some(note => note.includes('global Claude Code install')));
});

test('an actual project harness install keeps precedence over a valid global install (#146)', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await runInstallerFlow({ scope: 'global', host: 'claude-code' }, h.deps), 0, h.errors.join('\n'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  rmSync(join(h.project, '.claude', 'agents', 'qa.md'));
  const doctor = await diagnoseClaudeCode({ project: h.project, home: h.root });
  assert.equal(doctor.ok, false, 'the incomplete project install is inspected, not the healthy global one');
  assert.match(doctor.issues.join('\n'), /Missing \.claude\/agents\/qa\.md/);
  assert.ok(!doctor.notes.some(note => note.includes('global Claude Code install')));
});

test('doctor prefers a project install and ignores a plain ~/.claude/settings.json (#146)', async t => {
  const h = harness(t, confirmOnly('yes'));
  mkdirSync(join(h.root, '.claude'));
  writeFileSync(join(h.root, '.claude', 'settings.json'), '{}\n');
  const none = await diagnoseClaudeCode({ project: h.project, home: h.root });
  assert.equal(none.ok, false);
  assert.match(none.issues.join('\n'), /not installed in this project .* or in ~\/\.claude/);
  assert.equal(await install(h), 0);
  const project = await diagnoseClaudeCode({ project: h.project, home: h.root });
  assert.equal(project.ok, true, project.issues.join('\n'));
  assert.ok(!project.notes.some(note => note.includes('global Claude Code install')));
});

test('a conflicting default agent in settings blocks installation without writing any file', async t => {
  const h = harness(t, confirmOnly('yes'));
  mkdirSync(join(h.project, '.claude'), { recursive: true });
  writeFileSync(join(h.project, '.claude', 'settings.json'), '{"agent":"other"}\n');
  assert.equal(await install(h), 2);
  assert.ok(h.errors.some(line => /different default agent/.test(line)));
  assert.equal(readFileSync(join(h.project, '.claude', 'settings.json'), 'utf8'), '{"agent":"other"}\n');
  assert.equal(existsSync(join(h.project, 'CLAUDE.md')), false);
  assert.equal(existsSync(h.recovery), false);
});

test('malformed CLAUDE.md markers block installation without writes', async t => {
  const h = harness(t, confirmOnly('yes'));
  writeFileSync(join(h.project, 'CLAUDE.md'), '<!-- advanced-harness:lead:start -->\nno end\n');
  assert.equal(await install(h), 2);
  assert.ok(h.errors.some(line => /malformed or duplicate/.test(line)));
  assert.equal(readFileSync(join(h.project, 'CLAUDE.md'), 'utf8'), '<!-- advanced-harness:lead:start -->\nno end\n');
  assert.equal(existsSync(join(h.project, '.claude')), false);
});

test('user content in CLAUDE.md and unrelated settings keys survive installation', async t => {
  const h = harness(t, confirmOnly('yes'));
  writeFileSync(join(h.project, 'CLAUDE.md'), '# Team notes\n\nUse pnpm.\n');
  mkdirSync(join(h.project, '.claude'), { recursive: true });
  writeFileSync(join(h.project, '.claude', 'settings.json'), JSON.stringify({ env: { FOO: '1' }, permissions: { deny: ['Bash(curl *)'] } }, null, 2) + '\n');
  assert.equal(await install(h), 0);
  const memory = readFileSync(join(h.project, 'CLAUDE.md'), 'utf8');
  assert.ok(memory.startsWith('# Team notes\n\nUse pnpm.'));
  assert.ok(memory.includes('@AGENTS.md'));
  const settings = JSON.parse(readFileSync(join(h.project, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(settings.env, { FOO: '1' });
  assert.ok(settings.permissions.deny.includes('Bash(curl *)'));
  for (const rule of claudeSettingsDeny) assert.ok(settings.permissions.deny.includes(rule));
});

test('mixed and unsupported selections still fail closed before any Claude write', async t => {
  for (const host of ['claude-code,codex', 'opencode,claude-code', 'cursor']) {
    const h = harness(t, confirmOnly('yes'));
    assert.equal(await runInstallerFlow({ scope: 'project', project: h.project, host }, h.deps), 2, host);
    assert.equal(existsSync(join(h.project, 'CLAUDE.md')), false, host);
    assert.equal(existsSync(h.recovery), false, host);
  }
});

test('update routes claude-code to the same adapter and is a no-op when current', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0);
  const backupsBefore = backupCount(h.recovery);
  const status = await runUpdateFlow({ scope: 'project', project: h.project, host: 'claude-code' }, {
    ...h.deps,
    ask: async (question: string, suggested?: string) => (question.startsWith('Type yes') ? 'yes' : suggested ?? ''),
  });
  assert.equal(status, 0);
  assert.equal(backupCount(h.recovery), backupsBefore);
});

test('doctor passes after installation and reports tampering with subagents, settings, and CLAUDE.md', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0);
  const healthy = await diagnoseClaudeCode({ project: h.project, home: h.root });
  assert.equal(healthy.ok, true, healthy.issues.join('\n'));
  assert.ok(healthy.notes.some(note => /not verified/.test(note)));
  assert.ok(healthy.notes.some(note => /Withheld or unsupported: .*mcp\.tool/.test(note)));

  const leadPath = join(h.project, '.claude', 'agents', 'lead.md');
  const lead = readFileSync(leadPath, 'utf8');
  // A different valid model is an explicit choice, not tampering; an invalid value is reported.
  writeFileSync(leadPath, lead.replace('model: sonnet', 'model: opus'));
  const otherModel = await diagnoseClaudeCode({ project: h.project, home: h.root });
  assert.equal(otherModel.ok, true, otherModel.issues.join('\n'));
  writeFileSync(leadPath, lead.replace('model: sonnet', 'model: "two words"'));
  const badModel = await diagnoseClaudeCode({ project: h.project, home: h.root });
  assert.equal(badModel.ok, false);
  assert.ok(badModel.issues.some(issue => /lead\.md model "two words" is missing or invalid/.test(issue)), badModel.issues.join('\n'));
  writeFileSync(leadPath, lead);

  const settingsPath = join(h.project, '.claude', 'settings.json');
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
  settings.permissions.deny = settings.permissions.deny.filter((rule: string) => rule !== 'Bash(gh pr merge *)');
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  const weakened = await diagnoseClaudeCode({ project: h.project, home: h.root });
  assert.ok(weakened.issues.some(issue => /missing deny rule Bash\(gh pr merge \*\)/.test(issue)));

  writeFileSync(join(h.project, 'CLAUDE.md'), '# nothing managed here\n');
  const noBlock = await diagnoseClaudeCode({ project: h.project, home: h.root });
  assert.ok(noBlock.issues.some(issue => /CLAUDE\.md Lead orchestration block/.test(issue)));
});

test('doctor reports an uninstalled project and the registered host diagnostics return it', async t => {
  const h = harness(t, confirmOnly('yes'));
  const empty = await diagnoseClaudeCode({ project: h.project, home: h.root });
  assert.equal(empty.ok, false);
  assert.match(empty.issues[0]!, /not installed/);
  const host = await diagnoseHost('claude-code', { project: h.project, home: h.root });
  assert.equal(host.installed, false);
  assert.equal(host.ok, false);
  assert.equal(host.rolePresets.lead.model, 'sonnet');
});

test('registered host diagnostics report healthy after a successful install', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0);
  const host = await diagnoseHost('claude-code', { project: h.project, home: h.root });
  assert.equal(host.installed, true);
  assert.equal(host.ok, true, host.issues.join('\n'));
  assert.ok(host.notes.some(note => /runtime discovery|not verified/i.test(note)));
});

const outsideBlockNote = 'My team note outside the block.';
const claudeOverwritePrompt = (question: string) => question.startsWith('Overwrite customized/unowned file CLAUDE.md');

/** Runs the real installer flow against an existing harness; each call records its own prompts. */
async function runWith(h: ReturnType<typeof harness>, answer: Answer, extra: { agentsDirectory?: string } = {}) {
  const prompts: string[] = [];
  const output: string[] = [];
  const errors: string[] = [];
  const status = await runInstallerFlow({ scope: 'project', project: h.project, host: 'claude-code' }, {
    ask: async (question, suggested) => { prompts.push(question); return answer(question, suggested); },
    output: message => { output.push(message); },
    error: message => { errors.push(message); },
    home: h.root,
    recoveryDirectory: h.recovery,
    ...extra,
  });
  return { status, prompts, output, errors };
}

test('a hand-edited Lead block is preserved on Enter or no, with no CLAUDE.md write or backup', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0);
  const edited = readFileSync(join(h.project, 'CLAUDE.md'), 'utf8').replace('## Advanced Harness Lead orchestration', '## Advanced Harness Lead orchestration\n\nHAND EDIT INSIDE BLOCK');
  writeFileSync(join(h.project, 'CLAUDE.md'), edited);
  const backupsBefore = backupCount(h.recovery);
  for (const answer of ['', 'no']) {
    const run = await runWith(h, question => claudeOverwritePrompt(question) ? answer : confirmOnly('yes')(question));
    assert.equal(run.status, 0, answer);
    assert.ok(run.prompts.some(claudeOverwritePrompt), `prompt shown for ${JSON.stringify(answer)}`);
    assert.equal(readFileSync(join(h.project, 'CLAUDE.md'), 'utf8'), edited, `untouched for ${JSON.stringify(answer)}`);
    assert.ok(run.output.some(line => /Preserving customized file: CLAUDE\.md/.test(line)));
  }
  assert.equal(backupCount(h.recovery), backupsBefore, 'declining writes no backup');
});

test('an explicit yes overwrites the hand-edited Lead block and keeps a backup', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0);
  const fresh = readFileSync(join(h.project, 'CLAUDE.md'), 'utf8');
  writeFileSync(join(h.project, 'CLAUDE.md'), fresh.replace('## Advanced Harness Lead orchestration', '## Advanced Harness Lead orchestration\n\nHAND EDIT INSIDE BLOCK'));
  const backupsBefore = backupCount(h.recovery);
  const run = await runWith(h, question => claudeOverwritePrompt(question) || question.startsWith('Type yes') ? 'yes' : '');
  assert.equal(run.status, 0);
  const restored = readFileSync(join(h.project, 'CLAUDE.md'), 'utf8');
  assert.ok(!restored.includes('HAND EDIT INSIDE BLOCK'));
  assert.equal(restored, fresh);
  assert.ok(backupCount(h.recovery) > backupsBefore, 'a backup of the hand-edited file was written');
});

test('a Lead block the harness wrote earlier (owned via receipt) updates without any overwrite prompt', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0);
  // A child policy change alters the compiled Lead block; the previously written block is still receipt-owned.
  const changedAgents = join(h.root, 'agents-changed');
  mkdirSync(changedAgents);
  const sourceAgents = fileURLToPath(new URL('../agents/', import.meta.url));
  for (const role of nativeRoles) {
    let text = readFileSync(join(sourceAgents, `${role}.md`), 'utf8');
    if (role === 'researcher') text = text.replace('effect: allow\n      binding:\n        host: opencode\n        action: grep', 'effect: deny\n      binding:\n        host: opencode\n        action: grep');
    writeFileSync(join(changedAgents, `${role}.md`), text);
  }
  const before = readFileSync(join(h.project, 'CLAUDE.md'), 'utf8');
  const run = await runWith(h, question => question.startsWith('Type yes') ? 'yes' : '', { agentsDirectory: changedAgents });
  assert.equal(run.status, 0, run.errors.join('\n'));
  assert.ok(!run.prompts.some(claudeOverwritePrompt), 'no overwrite prompt for a harness-owned block');
  const after = readFileSync(join(h.project, 'CLAUDE.md'), 'utf8');
  assert.notEqual(after, before);
  assert.ok(after.includes('| `researcher` | `sonnet` | Read, Glob |'));
  assert.ok(!after.includes('| `researcher` | `sonnet` | Read, Glob, Grep |'));
});

test('text outside the Lead block edited by the user never triggers the overwrite prompt', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0);
  writeFileSync(join(h.project, 'CLAUDE.md'), readFileSync(join(h.project, 'CLAUDE.md'), 'utf8') + `\n${outsideBlockNote}\n`);
  const run = await runWith(h, () => '');
  assert.equal(run.status, 0);
  assert.ok(!run.prompts.some(claudeOverwritePrompt));
  assert.ok(readFileSync(join(h.project, 'CLAUDE.md'), 'utf8').includes(outsideBlockNote));
});

test('install stamps harnessVersion on the Claude Code receipt and prints it before confirmation', async t => {
  const commit = 'c'.repeat(40);
  let versionBeforeConfirm = false;
  const h = harness(t, question => {
    if (!question.startsWith('Type yes')) return '';
    versionBeforeConfirm = h.output.includes(`Harness version: 9.8.7 (${commit})`);
    return 'yes';
  });
  const harnessRoot = join(h.root, 'checkout');
  mkdirSync(harnessRoot);
  writeFileSync(join(harnessRoot, 'package.json'), JSON.stringify({ version: '9.8.7' }));
  // The Claude Code install plans the installed preflight runtime from the checkout (ADR-012), so the fixture carries its sources.
  copyRuntimeSources(harnessRoot);
  const runCommand = (_executable: string, args: string[]) => args[0] === 'rev-parse' ? commit : '';
  assert.equal(await runInstallerFlow({ scope: 'project', project: h.project, host: 'claude-code' }, { ...h.deps, harnessRoot, runCommand }), 0);
  assert.equal(versionBeforeConfirm, true, 'version line printed before the final confirmation');
  const head = discoverReceiptChain(h.recovery, join(h.project, '.claude', 'settings.json'), 'claude-code').head;
  assert.deepEqual(head?.receipt.version === 2 ? head.receipt.harnessVersion : undefined, { version: '9.8.7', commit });
});

const modelPrompt = (question: string) => /^(\w+): Claude Code model \(/.exec(question)?.[1];
const frontmatterModel = (h: ReturnType<typeof harness>, role: string) => /^model: (.*)$/m.exec(readFileSync(join(h.project, '.claude', 'agents', `${role}.md`), 'utf8'))?.[1];

test('per-role Claude Code models accept a listed number, an alias, or a full ID and update the Lead table', async t => {
  const h = harness(t, (question, suggested) => {
    const role = modelPrompt(question);
    if (role === 'planner') return '3';
    if (role === 'reviewer') return 'inherit';
    if (role === 'implementer') return 'claude-sonnet-5-5';
    if (role) return '';
    return question.startsWith('Type yes') ? 'yes' : suggested ?? '';
  });
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.equal(frontmatterModel(h, 'planner'), 'haiku');
  assert.equal(frontmatterModel(h, 'reviewer'), 'inherit');
  assert.equal(frontmatterModel(h, 'implementer'), 'claude-sonnet-5-5');
  assert.equal(frontmatterModel(h, 'lead'), 'sonnet', 'Enter keeps the preset on a fresh install');
  const memory = readFileSync(join(h.project, 'CLAUDE.md'), 'utf8');
  assert.match(memory, /\| `planner` \| `haiku` \|/);
  assert.match(memory, /\| `implementer` \| `claude-sonnet-5-5` \|/);
  assert.ok(h.output.some(line => /discovery is unsupported and availability is unverified/.test(line)));
  assert.ok(h.output.includes('  implementer: claude-sonnet-5-5 is not a documented alias; it is written as typed and its availability is unverified.'));
  assert.equal((await diagnoseClaudeCode({ project: h.project, home: h.root })).ok, true);
});

test('a rerun suggests installed models; Enter keeps them with no writes, and a change rewrites only affected files', async t => {
  const h = harness(t, (question) => modelPrompt(question) === 'planner' ? 'haiku' : confirmOnly('yes')(question));
  assert.equal(await install(h), 0);
  const suggestions: Record<string, string | undefined> = {};
  const keep = await runWith(h, (question, suggested) => { const role = modelPrompt(question); if (role) suggestions[role] = suggested; return confirmOnly('yes')(question); });
  assert.equal(keep.status, 0);
  assert.equal(suggestions.planner, 'haiku');
  assert.equal(suggestions.reviewer, 'opus');
  assert.ok(keep.output.some(line => /No selected file needs changes/.test(line)));

  const researcherBefore = readFileSync(join(h.project, '.claude', 'agents', 'researcher.md'), 'utf8');
  const change = await runWith(h, question => modelPrompt(question) === 'qa' ? 'opus' : confirmOnly('yes')(question));
  assert.equal(change.status, 0, change.errors.join('\n'));
  assert.equal(frontmatterModel(h, 'qa'), 'opus');
  assert.equal(frontmatterModel(h, 'planner'), 'haiku');
  assert.match(readFileSync(join(h.project, 'CLAUDE.md'), 'utf8'), /\| `qa` \| `opus` \|/);
  assert.equal(readFileSync(join(h.project, '.claude', 'agents', 'researcher.md'), 'utf8'), researcherBefore);
  assert.ok(change.output.includes('  .claude/agents/qa.md (update)'));
  assert.ok(change.output.includes('  .claude/agents/researcher.md (current (up to date))'));
});

test('three invalid model answers stop before any file, backup, or receipt', async t => {
  const h = harness(t, question => modelPrompt(question) === 'external' ? 'two words' : confirmOnly('yes')(question));
  assert.equal(await install(h), 2);
  assert.equal(h.prompts.filter(question => modelPrompt(question) === 'external').length, 3);
  assert.ok(h.errors.some(line => /external remained invalid after 3 attempts\. No files were changed\./.test(line)));
  assert.equal(h.prompts.some(question => question.startsWith('Type yes')), false);
  assert.equal(existsSync(join(h.project, '.claude')), false);
  assert.equal(existsSync(join(h.project, 'CLAUDE.md')), false);
  assert.equal(existsSync(h.recovery), false);
});

test('an invalid answer is retried, and a closed model prompt stops without writes', async t => {
  let tries = 0;
  const retried = harness(t, question => modelPrompt(question) === 'lead' && tries++ === 0 ? 'bad value' : confirmOnly('yes')(question));
  assert.equal(await install(retried), 0);
  assert.equal(frontmatterModel(retried, 'lead'), 'sonnet');
  assert.ok(retried.output.some(line => /without spaces for lead; nothing is substituted/.test(line)));

  const closed = harness(t);
  closed.deps.ask = async question => { if (modelPrompt(question)) throw new Error('stdin closed'); return ''; };
  assert.equal(await install(closed), 2);
  assert.ok(closed.errors.includes('Claude Code model prompt was closed or rejected. No files were changed.'));
  assert.equal(existsSync(join(closed.project, '.claude')), false);
  assert.equal(existsSync(closed.recovery), false);
});

test('declining overwrite of a customized role file reports that its entered model was not applied', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0);
  const plannerPath = join(h.project, '.claude', 'agents', 'planner.md');
  const customized = `${readFileSync(plannerPath, 'utf8')}\nTeam addition.\n`;
  writeFileSync(plannerPath, customized);
  const run = await runWith(h, question => modelPrompt(question) === 'planner' ? 'haiku' : question.startsWith('Overwrite customized/unowned file .claude/agents/planner.md') ? 'no' : confirmOnly('yes')(question));
  assert.equal(run.status, 0, run.errors.join('\n'));
  assert.ok(run.output.includes('  Preserving customized file: .claude/agents/planner.md; the model entered for it was not applied'));
  assert.equal(readFileSync(plannerPath, 'utf8'), customized);
});

test('Claude Code update uses the same per-role model prompts', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0);
  const prompts: string[] = [];
  const status = await runUpdateFlow({ scope: 'project', project: h.project, host: 'claude-code' }, {
    ask: async question => { prompts.push(question); return modelPrompt(question) === 'operator' ? 'sonnet' : confirmOnly('yes')(question); },
    output: () => {}, error: () => {}, home: h.root, recoveryDirectory: h.recovery,
    sharedLocations: async () => 'skipped' as const,
  });
  assert.equal(status, 0);
  assert.equal(prompts.filter(question => modelPrompt(question)).length, nativeRoles.length);
  assert.equal(frontmatterModel(h, 'operator'), 'sonnet');
});

// #200 Q1: a Claude Code project install made before #200 has Operator without Bash, no fetch denies, and a receipt that records that state.
const claudeFetchDenies = ['Bash(git fetch *--upl*)', 'Bash(git fetch -u*)', 'Bash(git fetch * -u*)'];
const operatorLeadRow = '| `operator` | `haiku` | Read, Glob, Grep, Edit, Write, Bash |';
const operatorLeadRowBefore = '| `operator` | `haiku` | Read, Glob, Grep, Edit, Write |';
const operatorLeadBullet = 'Implementer, Reviewer, and QA have no Bash tool. Operator has Bash for local Git and worktrees; its `git push`, `git pull`, `git clone`, and `gh` denies are advisory, not enforced: route remote Git and GitHub work to External.';
const operatorLeadBulletBefore = 'Operator, Implementer, Reviewer, and QA have no Bash tool.';

/**
 * Turns a current install into the pre-#200 shape: operator.md generated without Bash, settings without the
 * three fetch denies, and CLAUDE.md with the older Lead block. The receipt records those older contents as
 * receipt-owned, the way an earlier installer run would have, so the update must classify them as outdated.
 */
async function seedPre200ClaudeInstall(h: ReturnType<typeof harness>): Promise<{ settingsPath: string; operatorPath: string; memoryPath: string }> {
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const claudeDirectory = join(h.project, '.claude');
  const settingsPath = join(claudeDirectory, 'settings.json');
  const operatorPath = join(claudeDirectory, 'agents', 'operator.md');
  const memoryPath = join(h.project, 'CLAUDE.md');
  const currentSettings = readFileSync(settingsPath, 'utf8');
  const currentMemory = readFileSync(memoryPath, 'utf8');
  assert.ok(currentMemory.includes(operatorLeadRow) && currentMemory.includes(operatorLeadBullet), 'current Lead block has the #200 wording');

  const definitions = loadRoleDefinitions(fileURLToPath(new URL('../agents/', import.meta.url)));
  const operatorMapping = mappingsFor(definitions).operator;
  const withoutBash = ['Read', 'Glob', 'Grep', 'Edit', 'Write'];
  const pre200Operator = compileClaudeSubagentFile('operator', definitions.operator, {
    ...operatorMapping,
    tools: withoutBash,
    disallowedTools: claudeManagedTools.filter(tool => !withoutBash.includes(tool)),
  }, String(frontmatterOf(readFileSync(operatorPath, 'utf8')).model));
  const settingsObject = JSON.parse(currentSettings);
  settingsObject.permissions.deny = settingsObject.permissions.deny.filter((rule: string) => !claudeFetchDenies.includes(rule));
  const pre200Settings = JSON.stringify(settingsObject, null, 2) + '\n';
  const pre200Memory = currentMemory.replace(operatorLeadRow, operatorLeadRowBefore).replace(operatorLeadBullet, operatorLeadBulletBefore);
  assert.notEqual(pre200Memory, currentMemory);

  const snapshot = discoverReceiptChain(h.recovery, settingsPath, 'claude-code');
  assert.ok(snapshot.head?.receipt.version === 2, 'the install recorded a v2 receipt');
  const priorFiles = snapshot.head?.receipt.version === 2 && snapshot.head.receipt.managedFiles ? snapshot.head.receipt.managedFiles : [];
  const managedFiles = structuredClone(priorFiles).map(file => {
    const content = file.path.toLowerCase() === operatorPath.toLowerCase() ? pre200Operator
      : file.path.toLowerCase() === memoryPath.toLowerCase() ? pre200Memory
      : undefined;
    return content === undefined ? file : { ...file, after: { content, digest: createHash('sha256').update(content).digest('hex') } };
  });
  assert.ok(managedFiles.some(file => file.path.toLowerCase() === operatorPath.toLowerCase()), 'operator.md is receipt-owned');

  writeFileSync(operatorPath, pre200Operator);
  writeFileSync(settingsPath, pre200Settings);
  writeFileSync(memoryPath, pre200Memory);
  const successor = createSuccessorReceipt(snapshot, currentSettings, pre200Settings, {}, undefined, { host: 'claude-code', managedFiles });
  finalizeSuccessor(writePendingSuccessor(snapshot, successor), pre200Settings);
  return { settingsPath, operatorPath, memoryPath };
}

/** Runs the real update flow for a project; the answer callback also sees the output printed so far. */
const updateClaudeProject = (h: ReturnType<typeof harness>, answer: (question: string, suggested: string | undefined, printed: string[]) => string) => {
  const prompts: string[] = [];
  const output: string[] = [];
  const errors: string[] = [];
  const run = () => runUpdateFlow({ scope: 'project', project: h.project, host: 'claude-code' }, {
    ask: async (question: string, suggested?: string) => { prompts.push(question); return answer(question, suggested, output); },
    output: message => { output.push(message); },
    error: message => { errors.push(message); },
    home: h.root,
    recoveryDirectory: h.recovery,
    sharedLocations: async () => 'skipped' as const,
  });
  return { run, prompts, output, errors };
};

test('update brings a pre-#200 Claude Code project install to Bash and the fetch denies, with no overwrite prompt, and doctor passes after', async t => {
  const h = harness(t, confirmOnly('yes'));
  const { settingsPath, operatorPath, memoryPath } = await seedPre200ClaudeInstall(h);
  let advisoryBeforeConfirm = false;
  const updater = updateClaudeProject(h, (question, suggested, printed) => {
    if (!question.startsWith('Type yes')) return suggested ?? '';
    advisoryBeforeConfirm = printed.includes('Advisory on Claude Code (instruction only, not enforced):') && printed.includes(`  - ${operatorAdvisory}`);
    return 'yes';
  });
  assert.equal(await updater.run(), 0, updater.errors.join('\n'));
  assert.ok(advisoryBeforeConfirm, 'advisory block printed before the confirmation prompt');
  assert.ok(!updater.prompts.some(question => question.startsWith('Overwrite customized/unowned file')), updater.prompts.join('\n'));
  assert.ok(updater.output.includes('  .claude/agents/operator.md (update)'), 'operator.md is an outdated receipt-owned file');

  assert.ok(String(frontmatterOf(readFileSync(operatorPath, 'utf8')).tools).split(', ').includes('Bash'), 'Operator tools include Bash');
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
  for (const rule of claudeFetchDenies) assert.ok(settings.permissions.deny.includes(rule), rule);
  const memory = readFileSync(memoryPath, 'utf8');
  assert.ok(memory.includes(operatorLeadRow), 'CLAUDE.md has the current Operator Lead row');
  assert.ok(memory.includes(operatorLeadBullet), 'CLAUDE.md has the current Lead bullet');
  assert.ok(!memory.includes(operatorLeadRowBefore), 'the reverted pre-#200 Operator Lead row is gone');
  assert.ok(!memory.includes(operatorLeadBulletBefore), 'the reverted pre-#200 Lead bullet is gone');
  const doctor = await diagnoseClaudeCode({ project: h.project, home: h.root });
  assert.equal(doctor.ok, true, doctor.issues.join('\n'));
});

/**
 * Recursive snapshot of a directory: relative POSIX-style paths mapped to a size and SHA-256 digest for files,
 * and a `dir` marker for directories (so empty or nested new directories also change the snapshot).
 * A missing directory snapshots as empty.
 */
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

test('cancelling the update of a pre-#200 Claude Code project install leaves every file unchanged with no backup or receipt', async t => {
  const h = harness(t, confirmOnly('yes'));
  const { settingsPath, operatorPath, memoryPath } = await seedPre200ClaudeInstall(h);
  const watched = [settingsPath, operatorPath, memoryPath];
  const bytesBefore = watched.map(path => readFileSync(path));
  const backupsBefore = backupCount(h.recovery);
  const receiptsBefore = readdirSync(h.recovery);
  const recoveryTreeBefore = snapshotTree(h.recovery);
  const updater = updateClaudeProject(h, (question, suggested) => question.startsWith('Type yes') ? '' : suggested ?? '');
  // Enter at the final confirmation cancels: nothing is written, backed up, or receipted.
  assert.equal(await updater.run(), 1, updater.errors.join('\n'));
  assert.ok(updater.output.some(line => /Installation canceled by user\. No files written\./.test(line)));
  watched.forEach((path, index) => assert.deepEqual(readFileSync(path), bytesBefore[index], path));
  assert.equal(backupCount(h.recovery), backupsBefore, 'no backup written');
  assert.deepEqual(readdirSync(h.recovery), receiptsBefore, 'no receipt or pending evidence written');
  assert.deepEqual(snapshotTree(h.recovery), recoveryTreeBefore, 'no file added, changed, or removed anywhere under the recovery directory, including nested paths');
});

// ADR-012 (#265 U3.3): the installed Claude Code preflight runtime.
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

/** The installed-runtime sources a fake checkout needs (the same set the OpenCode installer fixture copies). */
function copyRuntimeSources(harnessRoot: string): void {
  for (const entry of ['scripts', 'src', 'docs/preflight.md', 'node_modules/jsonc-parser']) {
    mkdirSync(dirname(join(harnessRoot, entry)), { recursive: true });
    cpSync(join(repoRoot, entry), join(harnessRoot, entry), { recursive: true });
  }
}

const claudeProjectFolder = (h: ReturnType<typeof harness>) => preflightRuntimeFolder({ host: 'claude-code', scope: 'project', projectId: projectId(h.project), home: h.root });
const claudeSettingsReceipt = (h: ReturnType<typeof harness>) => discoverReceiptChain(h.recovery, join(h.project, '.claude', 'settings.json'), 'claude-code').head!.receipt as V2Receipt;
const runtimeEntryPaths = (folder: string, plan: ReturnType<typeof planPreflightRuntime>) =>
  [...plan.files.map(file => file.relativePath), 'runtime.json'].map(relativePath => resolve(join(folder, ...relativePath.split('/')))).sort();

test('a Claude Code install writes the preflight runtime folder, records digest-only receipt entries, and names the installed command (ADR-012, #265)', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const folder = claudeProjectFolder(h);
  const receipt = claudeSettingsReceipt(h);
  const plan = planPreflightRuntime(repoRoot, receipt.harnessVersion!);
  const managed = (receipt.managedFiles ?? []).filter(entry => entry.kind === 'preflight-runtime');
  assert.deepEqual(managed.map(entry => entry.path).sort(), runtimeEntryPaths(folder, plan));
  for (const entry of managed) {
    assert.deepEqual(entry.before, { absent: true });
    assert.deepEqual(Object.keys(entry.after), ['digest']);
  }
  for (const file of plan.files) {
    assert.equal(createHash('sha256').update(readFileSync(resolve(join(folder, ...file.relativePath.split('/'))))).digest('hex'), file.digest, file.relativePath);
  }
  assert.equal(readFileSync(join(folder, 'runtime.json'), 'utf8'), plan.runtimeJson);
  const command = `node "${folder}/scripts/preflight.ts"`;
  const operator = readFileSync(join(h.project, '.claude', 'agents', 'operator.md'), 'utf8');
  assert.ok(operator.includes(command), 'Operator names the installed command');
  assert.ok(!operator.includes('npm run harness:preflight'), 'no checkout command remains in Operator');
});

test('a Claude Code install without a harness version stamp stops before any write (ADR-012 D3, #265 H6)', async t => {
  const h = harness(t);
  let prompted = false;
  const errors: string[] = [];
  const code = await installClaudeCode({
    scope: 'project',
    project: h.project,
    home: h.root,
    recoveryDirectory: h.recovery,
    ask: async () => { prompted = true; return ''; },
    output: () => {},
    error: message => { errors.push(message); },
  });
  assert.equal(code, 2);
  assert.ok(errors.some(line => /requires a harness version stamp/.test(line)), errors.join('\n'));
  assert.equal(prompted, false, 'no prompt before the stamp check');
  assert.deepEqual(readdirSync(h.project), [], 'no project files');
  assert.equal(existsSync(join(h.root, '.advanced-harness')), false, 'no runtime folder');
  assert.equal(existsSync(h.recovery), false, 'no backup or receipt');
});

test('update deploys a missing preflight runtime after the preview and the final confirmation (ADR-012 D5, #265 H1)', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const folder = claudeProjectFolder(h);
  rmSync(folder, { recursive: true, force: true });
  let previewedAndAbsentAtConfirm = false;
  const updater = updateClaudeProject(h, (question, suggested, printed) => {
    if (!question.startsWith('Type yes')) return suggested ?? '';
    previewedAndAbsentAtConfirm = !existsSync(folder) && printed.some(line => line.startsWith('  write (new): ') && line.endsWith('runtime.json'));
    return 'yes';
  });
  assert.equal(await updater.run(), 0, updater.errors.join('\n'));
  assert.equal(previewedAndAbsentAtConfirm, true, 'the preview lists the missing runtime and nothing is written before the confirmation');
  const receipt = claudeSettingsReceipt(h);
  const plan = planPreflightRuntime(repoRoot, receipt.harnessVersion!);
  assert.equal(readFileSync(join(folder, 'runtime.json'), 'utf8'), plan.runtimeJson);
  const managed = (receipt.managedFiles ?? []).filter(entry => entry.kind === 'preflight-runtime');
  assert.deepEqual(managed.map(entry => entry.path).sort(), runtimeEntryPaths(folder, plan));
  assert.ok(updater.output.includes(`Preflight runtime written: ${folder} (${plan.files.length + 1} file(s)).`), updater.output.join('\n'));
});

test('update asks before replacing a locally modified preflight runtime file, and declining writes nothing (ADR-012 D5, #265 H2)', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const folder = claudeProjectFolder(h);
  const script = join(folder, 'scripts', 'preflight.ts');
  writeFileSync(script, 'edited locally\n');
  const projectBefore = snapshotTree(h.project);
  const runtimeBefore = snapshotTree(folder);
  const recoveryBefore = snapshotTree(h.recovery);
  let candidateDefault: string | undefined;
  const updater = updateClaudeProject(h, (question, suggested) => {
    if (question.startsWith('Replace 1 locally modified or unowned preflight runtime file(s)')) { candidateDefault = suggested; return ''; }
    if (question.startsWith('Type yes')) throw new Error(`The confirmation must not be reached after a declined replacement: ${question}`);
    return suggested ?? '';
  });
  assert.equal(await updater.run(), 0, updater.errors.join('\n'));
  assert.equal(candidateDefault, 'no', 'the default answer is No');
  assert.ok(updater.prompts.some(question => question.includes('The replaced bytes are not backed up.')));
  assert.ok(updater.output.some(line => /Update cancelled: the locally modified or unowned preflight runtime files were not replaced/.test(line)));
  assert.equal(readFileSync(script, 'utf8'), 'edited locally\n');
  assert.deepEqual(snapshotTree(folder), runtimeBefore, 'runtime folder unchanged');
  assert.deepEqual(snapshotTree(h.project), projectBefore, 'project files unchanged');
  assert.deepEqual(snapshotTree(h.recovery), recoveryBefore, 'no backup or receipt');
});

test('an explicit yes replaces the locally modified preflight runtime file and keeps no backup of the replaced bytes (ADR-012 D5, #265 H2)', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const folder = claudeProjectFolder(h);
  const script = join(folder, 'scripts', 'preflight.ts');
  writeFileSync(script, 'edited locally\n');
  const updater = updateClaudeProject(h, (question, suggested) => (question.startsWith('Replace 1 locally modified') || question.startsWith('Type yes') ? 'yes' : suggested ?? ''));
  assert.equal(await updater.run(), 0, updater.errors.join('\n'));
  const plan = planPreflightRuntime(repoRoot, claudeSettingsReceipt(h).harnessVersion!);
  const planned = plan.files.find(file => file.relativePath === 'scripts/preflight.ts')!;
  assert.equal(createHash('sha256').update(readFileSync(script)).digest('hex'), planned.digest);
  const edited = Buffer.from('edited locally\n');
  assert.ok(!Object.values(snapshotTree(h.recovery)).includes(`${edited.length}:${createHash('sha256').update(edited).digest('hex')}`), 'the replaced bytes are not backed up');
});

test('a second Claude Code update with an unchanged preflight runtime is a no-op (ADR-012 D5, #265)', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const folder = claudeProjectFolder(h);
  const runtimeBefore = snapshotTree(folder);
  const recoveryBefore = snapshotTree(h.recovery);
  const updater = updateClaudeProject(h, (question, suggested) => (question.startsWith('Type yes') ? 'yes' : suggested ?? ''));
  assert.equal(await updater.run(), 0, updater.errors.join('\n'));
  assert.ok(updater.output.some(line => /No selected file needs changes/.test(line)));
  assert.equal(updater.prompts.some(question => question.startsWith('Type yes')), false, 'no confirmation for a no-op');
  assert.ok(updater.output.some(line => line.startsWith('  keep (owned, unchanged): ') && line.endsWith('runtime.json')));
  assert.deepEqual(snapshotTree(folder), runtimeBefore);
  assert.deepEqual(snapshotTree(h.recovery), recoveryBefore, 'no backup or receipt');
});

test('doctor reports the Claude Code preflight runtime status and drift without writing anything (ADR-012 D4, #265)', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const folder = claudeProjectFolder(h);
  const options = { home: h.root, scope: 'project' as const, project: h.project, recoveryDirectory: h.recovery };
  const projectBefore = snapshotTree(h.project);
  const recoveryBefore = snapshotTree(h.recovery);
  const healthy = diagnoseClaudePreflightRuntime(options);
  assert.equal(healthy.status, 'present');
  assert.deepEqual(healthy.drift, []);
  assert.equal(healthy.receiptReadable, true);
  const script = join(folder, 'scripts', 'preflight.ts');
  writeFileSync(script, 'edited locally\n');
  const drifted = diagnoseClaudePreflightRuntime(options);
  assert.equal(drifted.status, 'unmatched');
  assert.deepEqual(drifted.drift.map(item => item.reason), ['changed']);
  assert.ok(drifted.drift[0]!.path.endsWith(join('scripts', 'preflight.ts')), drifted.drift[0]!.path);
  assert.ok(formatPreflightRuntimeReport(drifted, 'project').some(line => /differs from its recorded digest \(drift\)/.test(line)));
  assert.equal(readFileSync(script, 'utf8'), 'edited locally\n', 'doctor does not repair the file');
  assert.deepEqual(snapshotTree(h.project), projectBefore, 'project files unchanged');
  assert.deepEqual(snapshotTree(h.recovery), recoveryBefore, 'no backup or receipt');
  rmSync(folder, { recursive: true, force: true });
  assert.equal(diagnoseClaudePreflightRuntime(options).status, 'missing');
  assert.equal(existsSync(folder), false, 'doctor creates nothing');
});

test('a Claude Code reinstall refuses a locally modified preflight runtime file before any write (ADR-012 D5, #265)', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  writeFileSync(join(claudeProjectFolder(h), 'scripts', 'preflight.ts'), 'edited locally\n');
  const projectBefore = snapshotTree(h.project);
  const recoveryBefore = snapshotTree(h.recovery);
  const run = await runWith(h, confirmOnly('yes'));
  assert.equal(run.status, 2, run.errors.join('\n'));
  assert.ok(run.errors.some(line => /locally modified or not owned by this install; nothing was written/.test(line)), run.errors.join('\n'));
  assert.equal(run.prompts.some(question => question.startsWith('Type yes')), false, 'refused before the confirmation');
  assert.deepEqual(snapshotTree(h.project), projectBefore, 'project files unchanged');
  assert.deepEqual(snapshotTree(h.recovery), recoveryBefore, 'no backup or receipt');
});

/**
 * Turns a current Claude Code project install into an older one with no preflight-runtime receipt entries and no runtime
 * folder, the way an install made before ADR-012 would have recorded it. Every other managed file is kept as receipt evidence.
 */
function seedWithoutRuntimeClaudeInstall(h: ReturnType<typeof harness>): string {
  const folder = claudeProjectFolder(h);
  const settingsPath = join(h.project, '.claude', 'settings.json');
  const currentSettings = readFileSync(settingsPath, 'utf8');
  const snapshot = discoverReceiptChain(h.recovery, settingsPath, 'claude-code');
  const managedFiles = structuredClone(claudeSettingsReceipt(h).managedFiles ?? []).filter(file => file.kind !== 'preflight-runtime');
  assert.ok(managedFiles.length > 0, 'the install recorded managed files');
  assert.ok(!managedFiles.some(file => file.kind === 'preflight-runtime'), 'no runtime entries remain');
  rmSync(folder, { recursive: true, force: true });
  const successor = createSuccessorReceipt(snapshot, currentSettings, currentSettings, {}, undefined, { host: 'claude-code', managedFiles });
  finalizeSuccessor(writePendingSuccessor(snapshot, successor), currentSettings);
  return folder;
}

test('update of a Claude receipt without runtime entries plans the runtime as new and writes it after confirmation (ADR-012 D5, #265 U3.3)', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const folder = seedWithoutRuntimeClaudeInstall(h);
  assert.equal(existsSync(folder), false, 'the seeded older install has no runtime folder');
  const plan = planPreflightRuntime(repoRoot, claudeSettingsReceipt(h).harnessVersion!);
  let previewedNewAndAbsentAtConfirm = false;
  const updater = updateClaudeProject(h, (question, suggested, printed) => {
    if (!question.startsWith('Type yes')) return suggested ?? '';
    const newLines = printed.filter(line => line.startsWith('  write (new): '));
    previewedNewAndAbsentAtConfirm = !existsSync(folder) && newLines.length === plan.files.length + 1 && newLines.some(line => line.endsWith('runtime.json'));
    return 'yes';
  });
  assert.equal(await updater.run(), 0, updater.errors.join('\n'));
  assert.equal(previewedNewAndAbsentAtConfirm, true, 'every runtime file is previewed as write (new) and nothing is written before the confirmation');
  assert.equal(readFileSync(join(folder, 'runtime.json'), 'utf8'), plan.runtimeJson);
  for (const file of plan.files) {
    assert.equal(createHash('sha256').update(readFileSync(resolve(join(folder, ...file.relativePath.split('/'))))).digest('hex'), file.digest, file.relativePath);
  }
  const receipt = claudeSettingsReceipt(h);
  const managed = (receipt.managedFiles ?? []).filter(entry => entry.kind === 'preflight-runtime');
  assert.deepEqual(managed.map(entry => entry.path).sort(), runtimeEntryPaths(folder, plan));
  for (const entry of managed) {
    assert.deepEqual(entry.before, { absent: true });
    assert.deepEqual(Object.keys(entry.after), ['digest']);
  }
  assert.ok(updater.output.includes(`Preflight runtime written: ${folder} (${plan.files.length + 1} file(s)).`), updater.output.join('\n'));
});

test('update asks before replacing an unowned file in the Claude runtime folder, defaults to No, and declining writes nothing (ADR-012 D5, #265 U3.3)', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const folder = seedWithoutRuntimeClaudeInstall(h);
  const script = join(folder, 'scripts', 'preflight.ts');
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, 'unowned local copy\n');
  const projectBefore = snapshotTree(h.project);
  const runtimeBefore = snapshotTree(folder);
  const recoveryBefore = snapshotTree(h.recovery);
  let candidateDefault: string | undefined;
  const updater = updateClaudeProject(h, (question, suggested) => {
    if (question.startsWith('Replace 1 locally modified or unowned preflight runtime file(s)')) { candidateDefault = suggested; return ''; }
    if (question.startsWith('Type yes')) throw new Error(`The confirmation must not be reached after a declined replacement: ${question}`);
    return suggested ?? '';
  });
  assert.equal(await updater.run(), 0, updater.errors.join('\n'));
  assert.equal(candidateDefault, 'no', 'the default answer is No');
  assert.ok(updater.output.some(line => line.startsWith('  replace only if confirmed (not owned by this install): ') && line.endsWith(join('scripts', 'preflight.ts'))), updater.output.join('\n'));
  assert.ok(updater.output.some(line => /Update cancelled: the locally modified or unowned preflight runtime files were not replaced/.test(line)));
  assert.equal(readFileSync(script, 'utf8'), 'unowned local copy\n');
  assert.deepEqual(snapshotTree(folder), runtimeBefore, 'runtime folder unchanged');
  assert.deepEqual(snapshotTree(h.project), projectBefore, 'project files unchanged');
  assert.deepEqual(snapshotTree(h.recovery), recoveryBefore, 'no backup or receipt');
});

test('an explicit yes replaces an unowned file in the Claude runtime folder and records its digest as the before-state (ADR-012 D5, #265 U3.3)', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const folder = seedWithoutRuntimeClaudeInstall(h);
  const script = join(folder, 'scripts', 'preflight.ts');
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, 'unowned local copy\n');
  const updater = updateClaudeProject(h, (question, suggested) => (question.startsWith('Replace 1 locally modified or unowned preflight runtime file(s)') || question.startsWith('Type yes') ? 'yes' : suggested ?? ''));
  assert.equal(await updater.run(), 0, updater.errors.join('\n'));
  const plan = planPreflightRuntime(repoRoot, claudeSettingsReceipt(h).harnessVersion!);
  const planned = plan.files.find(file => file.relativePath === 'scripts/preflight.ts')!;
  assert.equal(createHash('sha256').update(readFileSync(script)).digest('hex'), planned.digest);
  const managed = (claudeSettingsReceipt(h).managedFiles ?? []).filter(entry => entry.kind === 'preflight-runtime');
  assert.deepEqual(managed.map(entry => entry.path).sort(), runtimeEntryPaths(folder, plan));
  const replaced = managed.find(entry => resolve(entry.path) === resolve(script));
  assert.ok(replaced, 'the replaced file is now receipt-owned');
  assert.deepEqual(replaced!.before, { digest: createHash('sha256').update('unowned local copy\n').digest('hex') });
  assert.deepEqual(Object.keys(replaced!.after), ['digest']);
});

test('a Claude Code update without a harness version stamp stops before any prompt or write (ADR-012 D3, #265 U3.3)', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const folder = claudeProjectFolder(h);
  const projectBefore = snapshotTree(h.project);
  const folderBefore = snapshotTree(folder);
  const recoveryBefore = snapshotTree(h.recovery);
  let prompted = false;
  const errors: string[] = [];
  const code = await installClaudeCode({
    mode: 'update',
    scope: 'project',
    project: h.project,
    home: h.root,
    recoveryDirectory: h.recovery,
    ask: async () => { prompted = true; return ''; },
    output: () => {},
    error: message => { errors.push(message); },
  });
  assert.equal(code, 2);
  assert.ok(errors.some(line => /requires a harness version stamp/.test(line)), errors.join('\n'));
  assert.equal(prompted, false, 'no prompt before the stamp check');
  assert.deepEqual(snapshotTree(h.project), projectBefore, 'project files unchanged');
  assert.deepEqual(snapshotTree(folder), folderBefore, 'runtime folder unchanged');
  assert.deepEqual(snapshotTree(h.recovery), recoveryBefore, 'no backup or receipt');
});
