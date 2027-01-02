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
import { runUninstallFlow } from '../src/uninstall-cli-flow.ts';
import { diagnoseClaudeCode, diagnoseClaudePreflightRuntime, installClaudeCode } from '../src/claude-code-adapter.ts';
import { diagnoseHost } from '../src/native-diagnostics.ts';
import { claudeChildRoles, claudeManagedTools, claudeSettingsDeny, compileClaudeSubagentFile, mappingsFor } from '../src/claude-code-compiler.ts';
import { loadRoleDefinitions } from '../src/role-definitions.ts';
import { nativeRoles } from '../src/native-role-types.ts';
import { createSuccessorReceipt, discoverReceiptChain, finalizeSuccessor, writePendingSuccessor, type V2Receipt } from '../src/receipt-lineage.ts';
import { applyPreflightRuntimeDeployment, formatPreflightRuntimeReport, planPreflightRuntimeDeployment, preflightRuntimeFolder } from '../src/preflight-runtime-install.ts';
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
  for (const id of ['start-issue', 'review-pr', 'address-pr-feedback', 'report-defect', 'assess-debt', 'grill-me', 'document-agents', 'pr-merged']) {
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
  const repeated = await runInstallerFlow({ scope: 'project', project: repeatedProject, host: 'claude-code', profile: '8-role' }, second.deps);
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
  const status = await runInstallerFlow({ scope: 'project', project: overwriteProject, host: 'claude-code', profile: '8-role' }, overwrite.deps);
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
  const status = await runInstallerFlow({ scope: 'project', project: h.project, host: 'claude-code', profile: '8-role' }, {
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
  // The Claude Code install plans the installed preflight runtime from the checkout (ADR-014), so the fixture carries its sources.
  copyRuntimeSources(harnessRoot);
  const runCommand = (_executable: string, args: string[]) => args[0] === 'rev-parse' ? commit : '';
  assert.equal(await runInstallerFlow({ scope: 'project', project: h.project, host: 'claude-code', profile: '8-role' }, { ...h.deps, harnessRoot, runCommand }), 0);
  assert.equal(versionBeforeConfirm, true, 'version line printed before the final confirmation');
  const head = discoverReceiptChain(h.recovery, join(h.project, '.claude', 'settings.json'), 'claude-code').head;
  assert.equal(head?.receipt.version, 3, 'Claude Code receipts are written as version 3 (#279)');
  assert.deepEqual(head?.receipt.version === 3 ? head.receipt.harnessVersion : undefined, { version: '9.8.7', commit });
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
  const recorded = snapshot.head?.receipt;
  if (recorded?.version !== 3 || !recorded.claudeSettings) throw new Error('the install recorded a v3 receipt with per-entry settings ownership');
  const priorFiles = recorded.managedFiles ?? [];
  // The pre-#200 settings never held the fetch denies, so the successor must not claim them: its owned rules must
  // be present in the settings it records as installed (and the settings entry's after-state must match the bytes written).
  const claudeSettings = structuredClone(recorded.claudeSettings);
  claudeSettings.owned.deny = claudeSettings.owned.deny.filter(rule => !claudeFetchDenies.includes(rule));
  const managedFiles = structuredClone(priorFiles).map(file => {
    const content = file.path.toLowerCase() === operatorPath.toLowerCase() ? pre200Operator
      : file.path.toLowerCase() === memoryPath.toLowerCase() ? pre200Memory
      : file.path.toLowerCase() === settingsPath.toLowerCase() ? pre200Settings
      : undefined;
    return content === undefined ? file : { ...file, after: { content, digest: createHash('sha256').update(content).digest('hex') } };
  });
  assert.ok(managedFiles.some(file => file.path.toLowerCase() === operatorPath.toLowerCase()), 'operator.md is receipt-owned');

  writeFileSync(operatorPath, pre200Operator);
  writeFileSync(settingsPath, pre200Settings);
  writeFileSync(memoryPath, pre200Memory);
  const successor = createSuccessorReceipt(snapshot, currentSettings, pre200Settings, {}, undefined, { host: 'claude-code', managedFiles, claudeSettings });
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

// ADR-014 (#265 U3.3): the installed Claude Code preflight runtime.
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

test('a Claude Code install writes the preflight runtime folder, records digest-only receipt entries, and names the installed command (ADR-014, #265)', async t => {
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

test('a Claude Code install without a harness version stamp stops before any write (ADR-014 D3, #265 H6)', async t => {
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

test('update deploys a missing preflight runtime after the preview and the final confirmation (ADR-014 D5, #265 H1)', async t => {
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

test('update asks before replacing a locally modified preflight runtime file, and declining writes nothing (ADR-014 D5, #265 H2)', async t => {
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

test('an explicit yes replaces the locally modified preflight runtime file and keeps no backup of the replaced bytes (ADR-014 D5, #265 H2)', async t => {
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

test('a second Claude Code update with an unchanged preflight runtime is a no-op (ADR-014 D5, #265)', async t => {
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

test('doctor reports the Claude Code preflight runtime status and drift without writing anything (ADR-014 D4, #265)', async t => {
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

test('a Claude Code reinstall refuses a locally modified preflight runtime file before any write (ADR-014 D5, #265)', async t => {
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
 * folder, the way an install made before ADR-014 would have recorded it. Every other managed file is kept as receipt evidence.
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

test('update of a Claude receipt without runtime entries plans the runtime as new and writes it after confirmation (ADR-014 D5, #265 U3.3)', async t => {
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

test('update asks before replacing an unowned file in the Claude runtime folder, defaults to No, and declining writes nothing (ADR-014 D5, #265 U3.3)', async t => {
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

test('an explicit yes replaces an unowned file in the Claude runtime folder and records its digest as the before-state (ADR-014 D5, #265 U3.3)', async t => {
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

test('a Claude Code update without a harness version stamp stops before any prompt or write (ADR-014 D3, #265 U3.3)', async t => {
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

test('Claude Code global-scope install and update handle runtime decline and replacement (F-02, ADR-014 D2/D5)', async t => {
  const h = harness(t, confirmOnly('yes'));
  assert.equal(await runInstallerFlow({ scope: 'global', host: 'claude-code' }, h.deps), 0, h.errors.join('\n'));
  const folder = preflightRuntimeFolder({ host: 'claude-code', scope: 'global', home: h.root });
  const script = join(folder, 'scripts', 'preflight.ts');
  writeFileSync(script, 'edited globally\n');

  for (const decline of ['', 'no']) {
    const rootBefore = snapshotTree(h.root);
    const recoveryBefore = snapshotTree(h.recovery);
    const prompts: string[] = [];
    const output: string[] = [];
    const errors: string[] = [];
    const status = await runUpdateFlow({ scope: 'global', host: 'claude-code' }, {
      ask: async (question, suggested) => {
        prompts.push(question);
        if (question.startsWith('Replace 1 locally modified')) return decline;
        if (question.startsWith('Type yes')) throw new Error(`confirmation must not be reached: ${question}`);
        return suggested ?? '';
      },
      output: message => { output.push(message); },
      error: message => { errors.push(message); },
      home: h.root,
      recoveryDirectory: h.recovery,
      sharedLocations: async () => 'skipped' as const,
    });
    assert.equal(status, 0, errors.join('\n'));
    assert.ok(output.some(line => /Update cancelled: the locally modified or unowned preflight runtime files were not replaced/.test(line)));
    assert.deepEqual(snapshotTree(h.root), rootBefore);
    assert.deepEqual(snapshotTree(h.recovery), recoveryBefore);
  }

  const acceptErrors: string[] = [];
  const acceptStatus = await runUpdateFlow({ scope: 'global', host: 'claude-code' }, {
    ask: async (question, suggested) => (question.startsWith('Replace 1 locally modified') || question.startsWith('Type yes') ? 'yes' : suggested ?? ''),
    output: () => {},
    error: message => { acceptErrors.push(message); },
    home: h.root,
    recoveryDirectory: h.recovery,
    sharedLocations: async () => 'skipped' as const,
  });
  assert.equal(acceptStatus, 0, acceptErrors.join('\n'));
  const receipt = discoverReceiptChain(h.recovery, join(h.root, '.claude', 'settings.json'), 'claude-code').head!.receipt as V2Receipt;
  const plan = planPreflightRuntime(repoRoot, receipt.harnessVersion!);
  const planned = plan.files.find(file => file.relativePath === 'scripts/preflight.ts')!;
  assert.equal(createHash('sha256').update(readFileSync(script)).digest('hex'), planned.digest);
  const entry = (receipt.managedFiles ?? []).find(item => item.kind === 'preflight-runtime' && resolve(item.path) === resolve(script));
  assert.deepEqual(entry?.after, { digest: planned.digest });
});

test('invalid answers to the Claude Code runtime replacement prompt stop the whole update with exit 0 and zero writes (F-02)', async t => {
  for (const invalid of ['maybe', '1']) {
    const h = harness(t, confirmOnly('yes'));
    assert.equal(await install(h), 0, h.errors.join('\n'));
    const folder = claudeProjectFolder(h);
    writeFileSync(join(folder, 'scripts', 'preflight.ts'), 'edited locally\n');
    const projectBefore = snapshotTree(h.project);
    const runtimeBefore = snapshotTree(folder);
    const recoveryBefore = snapshotTree(h.recovery);
    const updater = updateClaudeProject(h, (question, suggested) => {
      if (question.startsWith('Replace 1 locally modified')) return invalid;
      if (question.startsWith('Type yes')) throw new Error(`confirmation must not be reached for ${invalid}`);
      return suggested ?? '';
    });
    assert.equal(await updater.run(), 0, invalid);
    assert.ok(updater.output.some(line => line.startsWith('Update cancelled: the locally modified or unowned preflight runtime files were not replaced')), invalid);
    assert.deepEqual(snapshotTree(h.project), projectBefore, invalid);
    assert.deepEqual(snapshotTree(folder), runtimeBefore, invalid);
    assert.deepEqual(snapshotTree(h.recovery), recoveryBefore, invalid);
  }
});

test('Claude Code update runtime write failures roll back cleanly before write and retain pending recovery on partial write (F-02, F-03)', async t => {
  // 1. Clean pre-write failure on an owned outdated runtime file preserves prior digest; rerun updates without prompting.
  const clean = harness(t, confirmOnly('yes'));
  assert.equal(await install(clean), 0, clean.errors.join('\n'));
  const folder = claudeProjectFolder(clean);
  const runtimeJson = join(folder, 'runtime.json');
  const settingsPath = join(clean.project, '.claude', 'settings.json');
  const currentVersion = claudeSettingsReceipt(clean).harnessVersion!;
  const oldPlan = planPreflightRuntime(repoRoot, { version: '0.0.1-old', commit: 'a'.repeat(40) });
  const oldDeployment = planPreflightRuntimeDeployment(oldPlan, repoRoot, folder, claudeSettingsReceipt(clean).managedFiles, { mode: 'update' });
  applyPreflightRuntimeDeployment(oldDeployment, { replaceCandidates: true });
  const chain = discoverReceiptChain(clean.recovery, settingsPath, 'claude-code');
  const settingsText = readFileSync(settingsPath, 'utf8');
  const backdatedManaged = structuredClone(claudeSettingsReceipt(clean).managedFiles ?? []);
  for (const ev of oldDeployment.evidence) {
    const existing = backdatedManaged.find(item => resolve(item.path) === resolve(ev.path));
    if (existing) existing.after = ev.after;
  }
  finalizeSuccessor(writePendingSuccessor(chain, createSuccessorReceipt(chain, settingsText, settingsText, {}, undefined, { host: 'claude-code', managedFiles: backdatedManaged })), settingsText);
  const beforeDigest = createHash('sha256').update(readFileSync(runtimeJson)).digest('hex');

  const preWriteErrors: string[] = [];
  const preWriteOutput: string[] = [];
  await assert.rejects(
    installClaudeCode({
      mode: 'update',
      scope: 'project',
      project: clean.project,
      home: clean.root,
      recoveryDirectory: clean.recovery,
      harnessVersion: currentVersion,
      ask: async (question, suggested) => (question.startsWith('Type yes') ? 'yes' : suggested ?? ''),
      output: message => { preWriteOutput.push(message); },
      error: message => { preWriteErrors.push(message); },
      applyPreflightRuntime: () => { throw new Error('simulated disk error before write'); },
    }),
    /simulated disk error before write/
  );
  assert.equal(readdirSync(clean.recovery).some(file => file.endsWith('.json') && JSON.parse(readFileSync(join(clean.recovery, file), 'utf8')).status === 'pending'), false);
  const receiptEntryAfterFail = (claudeSettingsReceipt(clean).managedFiles ?? []).find(item => resolve(item.path) === resolve(runtimeJson));
  assert.deepEqual(receiptEntryAfterFail?.after, { digest: beforeDigest });

  const rerun = updateClaudeProject(clean, (question, suggested) => (question.startsWith('Type yes') ? 'yes' : suggested ?? ''));
  assert.equal(await rerun.run(), 0, rerun.errors.join('\n'));
  assert.equal(rerun.prompts.some(question => question.startsWith('Replace ')), false);
  assert.ok(rerun.output.some(line => line.startsWith('  replace (owned, unmodified, outdated): ') && line.endsWith('runtime.json')), rerun.output.join('\n'));
  assert.equal(readFileSync(runtimeJson, 'utf8'), planPreflightRuntime(repoRoot, currentVersion).runtimeJson);

  // 2. Partial write failure retains pending recovery evidence without finalizing the successor receipt.
  const partial = harness(t, confirmOnly('yes'));
  assert.equal(await install(partial), 0, partial.errors.join('\n'));
  const partialVersion = claudeSettingsReceipt(partial).harnessVersion!;
  seedWithoutRuntimeClaudeInstall(partial);
  const partialErrors: string[] = [];
  await assert.rejects(
    installClaudeCode({
      mode: 'update',
      scope: 'project',
      project: partial.project,
      home: partial.root,
      recoveryDirectory: partial.recovery,
      harnessVersion: partialVersion,
      ask: async (question, suggested) => (question.startsWith('Type yes') ? 'yes' : suggested ?? ''),
      output: () => {},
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
  assert.ok(readdirSync(partial.recovery).some(file => file.endsWith('.json') && JSON.parse(readFileSync(join(partial.recovery, file), 'utf8')).status === 'pending'));
});

// ---- External MCP selection (#279, ADR-013) ----

/** Answers only the MCP prompts and the confirmation; every other prompt takes its shown default. */
const mcpAnswers = (servers: string, allow: string, confirm = 'yes'): Answer => question =>
  question.startsWith('External MCP server names') ? servers
    : question.startsWith('Read-only MCP allow rules') ? allow
      : question.startsWith('Type yes') ? confirm : '';
const externalTools = (h: ReturnType<typeof harness>) => String(frontmatterOf(readFileSync(join(h.project, '.claude', 'agents', 'external.md'), 'utf8')).tools);
const settingsOf = (h: ReturnType<typeof harness>) => JSON.parse(readFileSync(join(h.project, '.claude', 'settings.json'), 'utf8'));

test('MCP selection: cancelling at the confirmation writes no project or global files, backups, or receipts', async t => {
  const h = harness(t, mcpAnswers('github', 'mcp__github__get_*', ''));
  assert.equal(await install(h), 1);
  assert.equal(existsSync(join(h.project, '.claude')), false);
  assert.equal(existsSync(join(h.project, 'CLAUDE.md')), false);
  assert.equal(existsSync(h.recovery), false);
  const globalCase = harness(t, mcpAnswers('github', 'mcp__github__get_*', ''));
  assert.equal(await runInstallerFlow({ scope: 'global', host: 'claude-code' }, globalCase.deps), 1, globalCase.errors.join('\n'));
  assert.equal(existsSync(join(globalCase.root, '.claude')), false);
  assert.equal(existsSync(globalCase.recovery), false);
  assert.ok(globalCase.output.some(line => /apply to every Claude Code session on this machine/.test(line)), 'global disclosure before confirmation');
});

// ---- Per-entry settings.json ownership (#295, ADR-016) ----

test('a settings.json rule the user already had is never recorded as owned, and the agent baseline is absent', async t => {
  const h = harness(t, mcpAnswers('none', ''));
  mkdirSync(join(h.project, '.claude'));
  writeFileSync(join(h.project, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash(gh pr merge)'] } }, null, 2) + '\n');
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const receipt = claudeSettingsReceipt(h);
  assert.ok(receipt.claudeSettings, 'the install records per-entry ownership');
  assert.ok(!receipt.claudeSettings!.owned.deny.includes('Bash(gh pr merge)'), 'a pre-existing rule is not claimed');
  assert.ok(receipt.claudeSettings!.owned.deny.length > 0, 'the rules the merge added are owned');
  assert.deepEqual(receipt.claudeSettings!.agentBefore, { absent: true });
});

test('first MCP selection tidies a pre-existing padded allow rule without claiming it, and uninstall keeps it', async t => {
  const h = harness(t, mcpAnswers('github', 'mcp__github__get_*'));
  const settingsPath = join(h.project, '.claude', 'settings.json');
  mkdirSync(join(h.project, '.claude'));
  writeFileSync(settingsPath, JSON.stringify({
    permissions: { allow: ['  mcp__github__get_*  '] },
  }, null, 2) + '\n');

  let disclosedBeforeConfirmation = false;
  h.deps.ask = async (question: string, suggested?: string) => {
    if (question.startsWith('Type yes')) {
      disclosedBeforeConfirmation = h.output.some(line => line.includes('Tidied settings.json allow rule (repeated or padded copies replaced by one clean copy on confirm): permissions.allow: mcp__github__get_*'));
      return 'yes';
    }
    return mcpAnswers('github', 'mcp__github__get_*')(question, suggested);
  };
  assert.equal(await install(h), 0, h.errors.join('\n'));

  assert.equal(disclosedBeforeConfirmation, true, 'tidying is disclosed before the user confirms');
  assert.deepEqual(settingsOf(h).permissions.allow, ['mcp__github__get_*'], 'the settings list contains exactly one canonical rule');
  const receiptPath = join(h.recovery, discoverReceiptChain(h.recovery, settingsPath, 'claude-code').head!.file);
  const { readReceiptForRestore } = await import('../src/receipt-lineage.ts');
  const receipt = readReceiptForRestore(receiptPath, settingsPath);
  assert.ok(receipt.version === 3 && receipt.claudeSettings, 'the validated active receipt records per-entry settings ownership');
  assert.ok(receipt.claudeSettings, 'the install records settings ownership');
  assert.ok(!receipt.claudeSettings!.owned.allow.includes('mcp__github__get_*'), 'the selected rule existed before install and is not claimed');

  assert.equal(await runUninstallFlow({
    receipt,
    current: readFileSync(settingsPath, 'utf8'),
    backupParent: h.recovery,
    host: 'claude-code',
    pruneRoot: h.project,
    confirm: async (_message: string) => 'uninstall',
    output: (message: string) => { h.output.push(message); },
    error: (message: string) => { h.errors.push(message); },
    save: () => { throw new Error('the Claude Code settings restore does not save through the flow'); },
  }), 0, h.errors.join('\n'));
  assert.deepEqual(settingsOf(h).permissions.allow, ['mcp__github__get_*'], 'uninstall preserves the canonical pre-existing rule');
});

test('deselecting an MCP server removes only the allow rules the harness owns and previews each retired rule', async t => {
  const h = harness(t, mcpAnswers('github', 'mcp__github__get_*'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const edited = settingsOf(h);
  edited.permissions.allow = [...edited.permissions.allow, 'mcp__github__hand_added'];
  writeFileSync(join(h.project, '.claude', 'settings.json'), JSON.stringify(edited, null, 2) + '\n');
  h.deps.ask = async (question: string, suggested?: string) => mcpAnswers('none', '')(question, suggested);
  h.output.length = 0;
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.deepEqual(settingsOf(h).permissions.allow, ['mcp__github__hand_added'], 'only the owned rule was removed');
  assert.ok(h.output.includes('Retired harness settings entry (removed on confirm): permissions.allow: mcp__github__get_*'), h.output.join('\n'));
});

test('cancelling an update that changes the MCP selection writes no settings, receipt, or backup', async t => {
  const h = harness(t, mcpAnswers('github', 'mcp__github__get_*'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const settingsPath = join(h.project, '.claude', 'settings.json');
  const settingsBefore = readFileSync(settingsPath, 'utf8');
  const receiptsBefore = readdirSync(h.recovery).sort();
  h.deps.ask = async (question: string, suggested?: string) => mcpAnswers('none', '', '')(question, suggested);
  assert.equal(await install(h), 1);
  assert.equal(readFileSync(settingsPath, 'utf8'), settingsBefore);
  assert.deepEqual(readdirSync(h.recovery).sort(), receiptsBefore, 'no receipt or backup was written');
});

test('a receipt written before claudeSettings migrates on the next update, and unattributed user entries are reported and kept', async t => {
  const h = harness(t, mcpAnswers('github', 'mcp__github__get_*'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const settingsPath = join(h.project, '.claude', 'settings.json');
  const edited = settingsOf(h);
  edited.permissions.allow = [...edited.permissions.allow, 'Read(./notes/**)'];
  writeFileSync(settingsPath, JSON.stringify(edited, null, 2) + '\n');
  // Simulate the pre-#295 receipt: the same head without the per-entry field.
  const head = discoverReceiptChain(h.recovery, settingsPath, 'claude-code').head!;
  const headPath = join(h.recovery, head.file);
  const raw = JSON.parse(readFileSync(headPath, 'utf8')) as Record<string, unknown>;
  delete raw.claudeSettings;
  writeFileSync(headPath, JSON.stringify(raw, null, 2) + '\n');
  h.deps.ask = async (question: string, suggested?: string) => mcpAnswers('github,jira', 'mcp__github__get_*')(question, suggested);
  h.output.length = 0;
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.ok(h.output.includes('settings.json: not attributed; kept: permissions.allow: Read(./notes/**)'), h.output.join('\n'));
  const migrated = claudeSettingsReceipt(h);
  assert.ok(migrated.claudeSettings, 'the successor records per-entry ownership');
  assert.ok(migrated.claudeSettings!.owned.allow.includes('mcp__github__get_*'), 'the installed MCP rule is attributed');
  assert.ok(!migrated.claudeSettings!.owned.allow.includes('Read(./notes/**)'), 'the user rule is not claimed');
  assert.ok(settingsOf(h).permissions.allow.includes('Read(./notes/**)'), 'the user rule is kept');
});

test('MCP selection: a selected server reaches External only, with typed read-only allow rules, and the receipt is version 3', async t => {
  const h = harness(t, mcpAnswers('mcp__github__', 'mcp__github__get_*'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.ok(h.output.some(line => line.includes('External MCP (normalized): mcp__github__*')), h.output.join('\n'));
  assert.ok(h.output.some(line => line.includes('MCP allow rules (permissions.allow): mcp__github__get_*')), h.output.join('\n'));
  // Without a customized external.md the summary is final: no requested, applied, or revised labels (#292).
  assert.equal(h.output.some(line => /External MCP \(requested|MCP allow rules \(requested|External MCP applied|MCP allow rules applied|revised after keeping external\.md/.test(line)), false, h.output.join('\n'));
  assert.ok(externalTools(h).split(', ').includes('mcp__github__*'));
  for (const role of nativeRoles.filter(role => role !== 'external')) {
    const meta = frontmatterOf(readFileSync(join(h.project, '.claude', 'agents', `${role}.md`), 'utf8'));
    assert.ok(!String(meta.tools).includes('mcp__'), role);
    assert.ok(String(meta.disallowedTools).split(', ').includes('mcp__*'), role);
  }
  assert.deepEqual(settingsOf(h).permissions.allow, ['mcp__github__get_*']);
  const head = discoverReceiptChain(h.recovery, join(h.project, '.claude', 'settings.json'), 'claude-code').head;
  assert.equal(head?.receipt.version, 3);
  assert.deepEqual(head?.receipt.version === 3 ? head.receipt.claudeMcp : undefined, { servers: ['github'], allow: ['mcp__github__get_*'] });
  assert.equal((await diagnoseClaudeCode({ project: h.project, home: h.root, recoveryDirectory: h.recovery })).ok, true);
});

test('MCP selection: Enter keeps the previous selection, Enter with nothing previous is none, a changed selection replaces, and - or none clears', async t => {
  const h = harness(t, question => question.startsWith('Type yes') ? 'yes' : '');
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.equal(externalTools(h).includes('mcp__'), false, 'Enter with nothing previous is none');
  const selected = await runWith(h, mcpAnswers('github', 'mcp__github__get_*'));
  assert.equal(selected.status, 0, selected.errors.join('\n'));
  assert.ok(externalTools(h).includes('mcp__github__*'));
  const kept = await runWith(h, question => question.startsWith('Type yes') ? 'yes' : '');
  assert.equal(kept.status, 0, kept.errors.join('\n'));
  assert.ok(kept.output.some(line => /No selected file needs changes/.test(line)), 'Enter keeps the selection with no writes');
  assert.ok(externalTools(h).includes('mcp__github__*'));
  const replaced = await runWith(h, mcpAnswers('jira', 'mcp__jira__search*'));
  assert.equal(replaced.status, 0, replaced.errors.join('\n'));
  assert.ok(externalTools(h).includes('mcp__jira__*') && !externalTools(h).includes('mcp__github__'));
  assert.deepEqual(settingsOf(h).permissions.allow, ['mcp__jira__search*'], 'a changed selection replaces rather than accumulates');
  const cleared = await runWith(h, mcpAnswers('-', '-'));
  assert.equal(cleared.status, 0, cleared.errors.join('\n'));
  assert.equal(externalTools(h).includes('mcp__'), false);
  assert.deepEqual(settingsOf(h).permissions.allow, [], 'clearing removes the harness allow rules');
  const noneWord = await runWith(h, mcpAnswers('github', 'mcp__github__get_*'));
  assert.equal(noneWord.status, 0, noneWord.errors.join('\n'));
  const cleared2 = await runWith(h, mcpAnswers('none', 'none'));
  assert.equal(cleared2.status, 0, cleared2.errors.join('\n'));
  assert.equal(externalTools(h).includes('mcp__'), false, '"none" clears as well');
});

test('MCP selection: malformed, colliding, duplicate, and server-wide entries fail after three attempts with no writes', async t => {
  const cases: Array<{ servers: string; allow: string; pattern: RegExp }> = [
    { servers: 'bad name*', allow: 'mcp__bad_name__x', pattern: /whitespace and "\*" are not allowed/ },
    { servers: 'my.server, my_server', allow: 'mcp__my_server__x', pattern: /both normalize to "my_server"/ },
    { servers: 'github, mcp__github__', allow: 'mcp__github__x', pattern: /Duplicate MCP server "github"/ },
    { servers: 'github', allow: 'mcp__github', pattern: /server-wide/ },
    { servers: 'github', allow: 'mcp__github__*', pattern: /server-wide/ },
    { servers: 'github', allow: 'mcp__github__', pattern: /server-wide/ },
    { servers: 'github', allow: 'mcp__jira__search', pattern: /not selected for External/ },
    { servers: 'my.server.', allow: 'mcp__my_server_', pattern: /"my\.server\." normalizes to "my_server_"/ },
    { servers: '_x', allow: 'mcp___x__get_*', pattern: /"_x" normalizes to "_x"/ },
  ];
  for (const { servers, allow, pattern } of cases) {
    const h = harness(t, mcpAnswers(servers, allow));
    assert.equal(await install(h), 2, `${servers} | ${allow}`);
    assert.ok(h.errors.some(line => pattern.test(line)), h.errors.join('\n'));
    assert.ok(h.errors.some(line => /after 3 attempts/.test(line)), h.errors.join('\n'));
    assert.equal(existsSync(join(h.project, '.claude')), false, servers);
    assert.equal(existsSync(h.recovery), false, servers);
  }
});

test('MCP doctor: a selection is healthy; a leak, a malformed prefix, an unprefixed recorded selection, and a server-wide allow rule are reported', async t => {
  const h = harness(t, mcpAnswers('github', 'mcp__github__get_*'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const doctorOptions = { project: h.project, home: h.root, recoveryDirectory: h.recovery };
  const healthy = await diagnoseClaudeCode(doctorOptions);
  assert.equal(healthy.ok, true, healthy.issues.join('\n'));
  assert.deepEqual(healthy.warnings, []);
  assert.ok(healthy.notes.some(note => /External MCP selection: mcp__github__\*; allow rules: mcp__github__get_\*/.test(note)), healthy.notes.join('\n'));

  const operatorPath = join(h.project, '.claude', 'agents', 'operator.md');
  const operatorText = readFileSync(operatorPath, 'utf8');
  writeFileSync(operatorPath, operatorText.replace('tools: ', 'tools: mcp__github__*, '));
  const leaked = await diagnoseClaudeCode(doctorOptions);
  assert.equal(leaked.ok, false);
  assert.ok(leaked.issues.some(issue => issue === 'operator.md can see MCP tools; only External may have MCP access (ADR-013).'), leaked.issues.join('\n'));
  writeFileSync(operatorPath, operatorText);

  const externalPath = join(h.project, '.claude', 'agents', 'external.md');
  const externalText = readFileSync(externalPath, 'utf8');
  writeFileSync(externalPath, externalText.replace('mcp__github__*', 'mcp__github'));
  const malformed = await diagnoseClaudeCode(doctorOptions);
  assert.ok(malformed.warnings.some(warning => /malformed MCP prefix/.test(warning)), malformed.warnings.join('\n'));
  writeFileSync(externalPath, externalText.replace(', mcp__github__*', ''));
  const unprefixed = await diagnoseClaudeCode(doctorOptions);
  assert.ok(unprefixed.warnings.some(warning => /External has no MCP server prefix although MCP servers are recorded \(github\)/.test(warning)), unprefixed.warnings.join('\n'));
  writeFileSync(externalPath, externalText);

  const settingsPath = join(h.project, '.claude', 'settings.json');
  const settingsText = readFileSync(settingsPath, 'utf8');
  const settingsObject = JSON.parse(settingsText);
  settingsObject.permissions.allow = [...settingsObject.permissions.allow, 'mcp__github'];
  writeFileSync(settingsPath, JSON.stringify(settingsObject, null, 2));
  const serverWide = await diagnoseClaudeCode(doctorOptions);
  assert.ok(serverWide.warnings.some(warning => /malformed or server-wide MCP rule/.test(warning)), serverWide.warnings.join('\n'));
  writeFileSync(settingsPath, settingsText);
  // A user-owned rule for a server that is not recorded gets no warning; a server-wide rule under the recorded server still warns.
  const scopedSettings = JSON.parse(settingsText);
  scopedSettings.permissions.allow = [...scopedSettings.permissions.allow, 'mcp__other__*', 'mcp__github__*'];
  writeFileSync(settingsPath, JSON.stringify(scopedSettings, null, 2));
  const scoped = await diagnoseClaudeCode(doctorOptions);
  assert.equal(scoped.warnings.some(warning => /mcp__other__/.test(warning)), false, scoped.warnings.join('\n'));
  assert.ok(scoped.warnings.some(warning => /"mcp__github__\*" is a malformed or server-wide MCP rule/.test(warning)), scoped.warnings.join('\n'));
  writeFileSync(settingsPath, settingsText);
  assert.equal((await diagnoseClaudeCode(doctorOptions)).ok, true);
});

test('MCP doctor: a version 2 receipt without claudeMcp (pre-#279 install) falls back to External files and reports no false outdated state', async t => {
  const h = harness(t, mcpAnswers('github', 'mcp__github__get_*'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const settingsPath = join(h.project, '.claude', 'settings.json');
  const headFile = join(h.recovery, discoverReceiptChain(h.recovery, settingsPath, 'claude-code').head!.file);
  const raw = JSON.parse(readFileSync(headFile, 'utf8'));
  raw.version = 2;
  delete raw.claudeMcp;
  writeFileSync(headFile, JSON.stringify(raw, null, 2) + '\n');
  const doctor = await diagnoseClaudeCode({ project: h.project, home: h.root, recoveryDirectory: h.recovery });
  assert.equal(doctor.ok, true, doctor.issues.join('\n'));
  assert.ok(doctor.notes.some(note => /External MCP selection: mcp__github__\*; allow rules: mcp__github__get_\*/.test(note)), doctor.notes.join('\n'));
});

const mcpSettingsPath = (h: ReturnType<typeof harness>) => join(h.project, '.claude', 'settings.json');
const externalFilePath = (h: ReturnType<typeof harness>) => join(h.project, '.claude', 'agents', 'external.md');
/** Rewrites External's tools line in place; the edit must change the file. */
function editExternalTools(h: ReturnType<typeof harness>, edit: (line: string) => string) {
  const text = readFileSync(externalFilePath(h), 'utf8');
  const next = text.replace(/^tools: .*$/m, edit);
  assert.notEqual(next, text, 'external.md has a tools line');
  writeFileSync(externalFilePath(h), next);
}

/**
 * A pre-#279 Claude Code install: the active receipt is version 2 without claudeMcp, so the MCP selection
 * comes from External's files and settings.json. External also gets the malformed entries and the duplicate
 * allow rules that an older or hand-edited install could leave behind.
 */
async function craftedPre279McpInstall(t: { after(fn: () => void): void }): Promise<ReturnType<typeof harness>> {
  const h = harness(t, mcpAnswers('github', 'mcp__github__get_*'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const headFile = join(h.recovery, discoverReceiptChain(h.recovery, mcpSettingsPath(h), 'claude-code').head!.file);
  const raw = JSON.parse(readFileSync(headFile, 'utf8'));
  raw.version = 2;
  // A pre-#279 receipt has neither claudeMcp nor claudeSettings (ownership is recorded only from #295 on).
  delete raw.claudeMcp;
  delete raw.claudeSettings;
  writeFileSync(headFile, JSON.stringify(raw, null, 2) + '\n');
  editExternalTools(h, line => `${line}, mcp___x__*, mcp__x___*`);
  const settings = JSON.parse(readFileSync(mcpSettingsPath(h), 'utf8'));
  settings.permissions.allow = ['mcp__github__get_*', 'mcp__github__get_*', 'mcp__github__get_*'];
  writeFileSync(mcpSettingsPath(h), JSON.stringify(settings, null, 2));
  return h;
}

test('PR-F1: a pre-#279 state with leading or trailing "_" tool servers and duplicate allow rules does not crash doctor', async t => {
  const h = await craftedPre279McpInstall(t);
  const doctor = await diagnoseClaudeCode({ project: h.project, home: h.root, recoveryDirectory: h.recovery });
  assert.ok(!doctor.issues.some(issue => /Cannot compile/.test(issue)), doctor.issues.join('\n'));
  assert.ok(doctor.notes.some(note => /External MCP selection: mcp__github__\*; allow rules: mcp__github__get_\*\./.test(note)), doctor.notes.join('\n'));
  assert.ok(doctor.warnings.some(warning => /"mcp___x__\*" is a malformed MCP prefix/.test(warning)), doctor.warnings.join('\n'));
  assert.ok(doctor.warnings.some(warning => /"mcp__x___\*" is a malformed MCP prefix/.test(warning)), doctor.warnings.join('\n'));
});

test('PR-F1: the same pre-#279 state does not crash install; duplicates collapse and the selection is written as a version 3 receipt', async t => {
  const h = await craftedPre279McpInstall(t);
  const run = await runWith(h, mcpAnswers('', ''));
  assert.equal(run.status, 0, run.errors.join('\n'));
  assert.deepEqual(settingsOf(h).permissions.allow, ['mcp__github__get_*'], 'duplicate allow rules collapse to one');
  const head = discoverReceiptChain(h.recovery, mcpSettingsPath(h), 'claude-code').head;
  assert.deepEqual(head?.receipt.version === 3 ? head.receipt.claudeMcp : undefined, { servers: ['github'], allow: ['mcp__github__get_*'] });
});

test('PR-F1: the same pre-#279 state does not crash update, and the update keeps the valid selection', async t => {
  const h = await craftedPre279McpInstall(t);
  const updater = updateClaudeProject(h, (question, suggested) => question.startsWith('Type yes') ? 'yes' : suggested ?? '');
  assert.equal(await updater.run(), 0, updater.errors.join('\n'));
  assert.deepEqual(settingsOf(h).permissions.allow, ['mcp__github__get_*']);
  assert.ok(externalTools(h).includes('mcp__github__*'));
});

/** N2: a pre-#279 install whose only allow rule under the recorded server carries surrounding whitespace. */
async function craftedPaddedAllowInstall(t: { after(fn: () => void): void }): Promise<ReturnType<typeof harness>> {
  const h = await craftedPre279McpInstall(t);
  const settings = settingsOf(h);
  settings.permissions.allow = ['  mcp__github__get_*  '];
  writeFileSync(mcpSettingsPath(h), JSON.stringify(settings, null, 2));
  assert.deepEqual(settingsOf(h).permissions.allow, ['  mcp__github__get_*  '], 'padded rule is in place before the update');
  return h;
}

test('N2: update retires a whitespace-padded allow rule under a recorded server and writes the canonical rule once', async t => {
  const h = await craftedPaddedAllowInstall(t);
  const updater = updateClaudeProject(h, (question, suggested) => question.startsWith('Type yes') ? 'yes' : suggested ?? '');
  assert.equal(await updater.run(), 0, updater.errors.join('\n'));
  assert.deepEqual(settingsOf(h).permissions.allow, ['mcp__github__get_*'], 'no padded or duplicate entry remains');
  const doctor = await diagnoseClaudeCode({ project: h.project, home: h.root, recoveryDirectory: h.recovery });
  assert.ok(!doctor.warnings.some(warning => /permissions\.allow entry/.test(warning)), doctor.warnings.join('\n'));
});

test('N2: reinstall retires a whitespace-padded allow rule under a recorded server and writes the canonical rule once', async t => {
  const h = await craftedPaddedAllowInstall(t);
  const run = await runWith(h, mcpAnswers('', ''));
  assert.equal(run.status, 0, run.errors.join('\n'));
  assert.deepEqual(settingsOf(h).permissions.allow, ['mcp__github__get_*'], 'no padded or duplicate entry remains');
});

test('N2: doctor reports a whitespace-padded allow rule under a recorded server that is still in settings.json, and stays ok', async t => {
  const h = harness(t, mcpAnswers('github', 'mcp__github__get_*'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const settings = settingsOf(h);
  // Unrecorded-server rules are not this harness's to judge, padded or not.
  settings.permissions.allow = [...settings.permissions.allow, '  mcp__github__get_*  ', '  mcp__other__*  '];
  writeFileSync(mcpSettingsPath(h), JSON.stringify(settings, null, 2));
  const doctor = await diagnoseClaudeCode({ project: h.project, home: h.root, recoveryDirectory: h.recovery });
  assert.equal(doctor.ok, true, doctor.issues.join('\n'));
  assert.ok(doctor.warnings.includes('.claude/settings.json permissions.allow entry "  mcp__github__get_*  " is a malformed or server-wide MCP rule; use an exact tool or prefix glob.'), doctor.warnings.join('\n'));
  assert.equal(doctor.warnings.some(warning => /mcp__other__/.test(warning)), false, doctor.warnings.join('\n'));
});

test('PR-F2a: a non-External role whose disallowedTools lacks mcp__* is a blocking doctor issue', async t => {
  const h = harness(t, mcpAnswers('github', 'mcp__github__get_*'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const operatorPath = join(h.project, '.claude', 'agents', 'operator.md');
  const text = readFileSync(operatorPath, 'utf8');
  const weakened = text.replace(/, mcp__\*/, '');
  assert.notEqual(weakened, text, 'operator.md lists mcp__* in disallowedTools');
  writeFileSync(operatorPath, weakened);
  const doctor = await diagnoseClaudeCode({ project: h.project, home: h.root, recoveryDirectory: h.recovery });
  assert.equal(doctor.ok, false);
  assert.ok(doctor.issues.includes('operator.md must deny mcp__* in disallowedTools; only External may have MCP access (ADR-013).'), doctor.issues.join('\n'));
});

test('PR-F2b: every recorded server missing from External tools gets its own warning, not only the first', async t => {
  const h = harness(t, mcpAnswers('github, jira', 'none'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  editExternalTools(h, line => line.replaceAll('mcp__github__*', 'mcp__other__*').replaceAll('mcp__jira__*', 'mcp__other2__*'));
  const doctor = await diagnoseClaudeCode({ project: h.project, home: h.root, recoveryDirectory: h.recovery });
  const warnings = doctor.warnings.join('\n');
  assert.match(warnings, /External has no MCP server prefix although MCP servers are recorded \(github\): mcp__github__\* is missing from its tools/, warnings);
  assert.match(warnings, /External has no MCP server prefix although MCP servers are recorded \(jira\): mcp__jira__\* is missing from its tools/, warnings);
});

test('PR-F2c: entries and rules the installer rejects are reported as malformed, using its validator', async t => {
  const h = harness(t, mcpAnswers('github', 'mcp__github__get_*'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  editExternalTools(h, line => `${line}, mcp___x__*, mcp__github__a__b`);
  const settings = settingsOf(h);
  settings.permissions.allow = [...settings.permissions.allow, 'mcp__github__a__b'];
  writeFileSync(mcpSettingsPath(h), JSON.stringify(settings, null, 2));
  const doctor = await diagnoseClaudeCode({ project: h.project, home: h.root, recoveryDirectory: h.recovery });
  assert.ok(doctor.warnings.includes('External tool entry "mcp___x__*" is a malformed MCP prefix; expected mcp__<server>__*.'), doctor.warnings.join('\n'));
  assert.ok(doctor.warnings.includes('External tool entry "mcp__github__a__b" is a malformed MCP prefix; expected mcp__<server>__*.'), doctor.warnings.join('\n'));
  assert.ok(doctor.warnings.includes('.claude/settings.json permissions.allow entry "mcp__github__a__b" is a malformed or server-wide MCP rule; use an exact tool or prefix glob.'), doctor.warnings.join('\n'));
});

test('PR-F3: declining the overwrite of a customized external.md keeps the installed selection in settings.json, CLAUDE.md, and the receipt', async t => {
  // The answer is swapped between the two installs; the first install runs with the github selection.
  let answer: Answer = mcpAnswers('github', 'mcp__github__get_*');
  const h = harness(t, (question, suggested) => answer(question, suggested));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const customized = `${readFileSync(externalFilePath(h), 'utf8')}\nTeam addition.\n`;
  writeFileSync(externalFilePath(h), customized);
  let requestedBeforePrompt = false;
  answer = question => {
    if (question.startsWith('External MCP server names')) return 'jira';
    if (question.startsWith('Read-only MCP allow rules')) return 'mcp__jira__search*';
    if (question.startsWith('Overwrite customized/unowned file .claude/agents/external.md')) {
      // The requested-label lines must already be on screen when the overwrite decision is asked (#292).
      requestedBeforePrompt = h.output.some(line => line.includes('External MCP (requested; depends on the external.md overwrite decision): mcp__jira__*'))
        && h.output.some(line => line.includes('MCP allow rules (requested): mcp__jira__search*'));
      return 'no';
    }
    if (modelPrompt(question) === 'planner') return 'haiku';
    return question.startsWith('Type yes') ? 'yes' : '';
  };
  const outputStart = h.output.length;
  const status = await install(h);
  const run = h.output.slice(outputStart);
  assert.equal(status, 0, h.errors.join('\n'));
  assert.equal(requestedBeforePrompt, true, 'the requested selection is printed before the overwrite prompt');
  assert.ok(run.some(line => /MCP selection was not applied because external\.md was kept/.test(line)), run.join('\n'));
  assert.ok(run.some(line => line.includes('External MCP applied (normalized): mcp__github__*')), run.join('\n'));
  assert.ok(run.some(line => line.includes('MCP allow rules applied (permissions.allow): mcp__github__get_*')), run.join('\n'));
  assert.ok(run.some(line => line.includes('Files to deploy (revised after keeping external.md):')), run.join('\n'));
  // The unlabelled normalized summary lines are never printed in this run (#292); each output entry may start with "\n".
  assert.equal(run.some(line => /^\n?(External MCP \(normalized\)|MCP allow rules \(permissions\.allow\))/.test(line)), false, run.join('\n'));
  assert.equal(readFileSync(externalFilePath(h), 'utf8'), customized, 'external.md is kept');
  assert.deepEqual(settingsOf(h).permissions.allow, ['mcp__github__get_*'], 'settings.json keeps the prior allow rules');
  const memory = readFileSync(join(h.project, 'CLAUDE.md'), 'utf8');
  assert.ok(memory.includes('mcp__github__*') && !memory.includes('mcp__jira__'), 'CLAUDE.md block keeps the prior selection');
  assert.ok(externalTools(h).includes('mcp__github__*') && !externalTools(h).includes('mcp__jira__'), 'External tools keep the prior selection');
  assert.equal(frontmatterModel(h, 'planner'), 'haiku', 'the other change in the same run is still applied');
  const head = discoverReceiptChain(h.recovery, mcpSettingsPath(h), 'claude-code').head;
  assert.equal(head?.receipt.version, 3);
  assert.deepEqual(head?.receipt.version === 3 ? head.receipt.claudeMcp : undefined, { servers: ['github'], allow: ['mcp__github__get_*'] });
});

test('PR-F3b: accepting the overwrite of a customized external.md applies the requested selection with no revised list or not-applied line (#292)', async t => {
  let answer: Answer = mcpAnswers('github', 'mcp__github__get_*');
  const h = harness(t, (question, suggested) => answer(question, suggested));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  writeFileSync(externalFilePath(h), `${readFileSync(externalFilePath(h), 'utf8')}\nTeam addition.\n`);
  let requestedBeforePrompt = false;
  answer = question => {
    if (question.startsWith('External MCP server names')) return 'jira';
    if (question.startsWith('Read-only MCP allow rules')) return 'mcp__jira__search*';
    if (question.startsWith('Overwrite customized/unowned file .claude/agents/external.md')) {
      // The requested-label lines must already be on screen when the overwrite decision is asked (#292).
      requestedBeforePrompt = h.output.some(line => line.includes('External MCP (requested; depends on the external.md overwrite decision): mcp__jira__*'))
        && h.output.some(line => line.includes('MCP allow rules (requested): mcp__jira__search*'));
      return 'yes';
    }
    return question.startsWith('Type yes') ? 'yes' : '';
  };
  const outputStart = h.output.length;
  const status = await install(h);
  const run = h.output.slice(outputStart);
  assert.equal(status, 0, h.errors.join('\n'));
  assert.equal(requestedBeforePrompt, true, 'the requested selection is printed before the overwrite prompt');
  assert.ok(run.some(line => line.includes('External MCP applied (normalized): mcp__jira__*')), run.join('\n'));
  assert.ok(run.some(line => line.includes('MCP allow rules applied (permissions.allow): mcp__jira__search*')), run.join('\n'));
  assert.equal(run.some(line => line.includes('revised after keeping external.md')), false, run.join('\n'));
  assert.equal(run.some(line => /MCP selection was not applied/.test(line)), false, run.join('\n'));
  // The unlabelled normalized summary lines are never printed in this run (#292); each output entry may start with "\n".
  assert.equal(run.some(line => /^\n?(External MCP \(normalized\)|MCP allow rules \(permissions\.allow\))/.test(line)), false, run.join('\n'));
  assert.equal(readFileSync(externalFilePath(h), 'utf8').includes('Team addition.'), false, 'external.md is overwritten');
  assert.ok(externalTools(h).includes('mcp__jira__*') && !externalTools(h).includes('mcp__github__'), 'External tools take the requested selection');
  assert.deepEqual(settingsOf(h).permissions.allow, ['mcp__jira__search*']);
  const head = discoverReceiptChain(h.recovery, mcpSettingsPath(h), 'claude-code').head;
  assert.deepEqual(head?.receipt.version === 3 ? head.receipt.claudeMcp : undefined, { servers: ['jira'], allow: ['mcp__jira__search*'] });
});

test('R2-02: declining overwrite of customized external.md while changing MCP keeps the installed preflight command on regenerated roles', async t => {
  const h = harness(t, mcpAnswers('github', 'mcp__github__get_*'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const customized = `${readFileSync(externalFilePath(h), 'utf8')}\nTeam addition.\n`;
  writeFileSync(externalFilePath(h), customized);
  const run = await runWith(h, question => {
    if (question.startsWith('External MCP server names')) return 'jira';
    if (question.startsWith('Read-only MCP allow rules')) return 'mcp__jira__search*';
    if (question.startsWith('Overwrite customized/unowned file .claude/agents/external.md')) return 'no';
    return question.startsWith('Type yes') ? 'yes' : '';
  });
  assert.equal(run.status, 0, run.errors.join('\n'));
  const expectedCommand = `node "${claudeProjectFolder(h)}/scripts/preflight.ts"`;
  const operator = readFileSync(join(h.project, '.claude', 'agents', 'operator.md'), 'utf8');
  assert.ok(operator.includes(expectedCommand), 'operator.md keeps the installed preflight command');
  assert.equal(operator.includes('npm run harness:preflight'), false, 'operator.md must not fall back to checkout npm form');
});

test('PR-F4: normalized server names are printed before the allow-rule prompt, and an unselected-server error lists them', async t => {
  let printedBeforeAllowPrompt = false;
  const h = harness(t, question => {
    if (question.startsWith('External MCP server names')) return 'my.server';
    if (question.startsWith('Read-only MCP allow rules')) {
      printedBeforeAllowPrompt = h.output.some(line => line.includes('Selected MCP servers (normalized): my_server. '));
      return 'mcp__my_server__get_*';
    }
    return question.startsWith('Type yes') ? 'yes' : '';
  });
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.equal(printedBeforeAllowPrompt, true, 'the normalized name is shown before the allow-rule prompt');
  assert.deepEqual(settingsOf(h).permissions.allow, ['mcp__my_server__get_*']);

  const rejected = harness(t, mcpAnswers('my.server', 'mcp__jira__search'));
  assert.equal(await install(rejected), 2);
  assert.ok(rejected.errors.some(line => /selected servers: my_server\./.test(line)), rejected.errors.join('\n'));
  assert.ok(rejected.output.some(line => /selected servers: my_server\./.test(line)), rejected.output.join('\n'));
  assert.equal(existsSync(join(rejected.project, '.claude')), false, 'no files were written');
});
