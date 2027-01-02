import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { makeTempRoot } from './temp-directory.ts';
import { runInstallerFlow } from '../src/installer-flow.ts';
import { runUpdateFlow } from '../src/update-cli-flow.ts';
import { claudeSettingsDeny, mergeClaudeSettingsWithOwnership } from '../src/claude-code-compiler.ts';
import { selectUninstallTarget, uninstallPruneRoot } from '../src/uninstall-target.ts';
import { runUninstallFlow } from '../src/uninstall-cli-flow.ts';
import {
  abandonClaudeSettingsRestoredMarker,
  applyManagedFilePlan,
  beginClaudeSettingsRestoredMarker,
  createSuccessorReceipt,
  ManagedRestoreError,
  prepareManagedFilePlan,
  discoverReceiptChain,
  finalizeSuccessor,
  finishClaudeSettingsRestoredMarker,
  readReceiptForRestore,
  writePendingSuccessor,
  type ManagedFileEvidence,
  type V2Receipt,
} from '../src/receipt-lineage.ts';

// Per-entry settings.json lifecycle (#295, ADR-016): install, update, uninstall, and the restored marker, run through the
// real installer, updater, and uninstall flows (uninstall mirrors scripts/uninstall-native-harness.ts after target selection).

type Answer = (question: string, suggested?: string) => string;

function harness(t: { after(fn: () => void): void }, answer: Answer = () => '') {
  const root = makeTempRoot('claude-lifecycle-');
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
type Harness = ReturnType<typeof harness>;

/** MCP answers for install prompts; every other prompt takes its shown default, and the confirmation is yes. */
const answers = (servers: string, allow: string): Answer => question =>
  question.startsWith('External MCP server names') ? servers
    : question.startsWith('Read-only MCP allow rules') ? allow
      : question.startsWith('Type yes') ? 'yes' : '';

const install = (h: Harness) => runInstallerFlow({ scope: 'project', project: h.project, host: 'claude-code', profile: '8-role' }, h.deps);
const installGlobal = (h: Harness) => runInstallerFlow({ scope: 'global', host: 'claude-code' }, h.deps);
const projectSettings = (h: Harness) => join(h.project, '.claude', 'settings.json');
const globalSettings = (h: Harness) => join(h.root, '.claude', 'settings.json');
const settingsText = (path: string) => readFileSync(path, 'utf8');
const parsedSettings = (path: string) => JSON.parse(settingsText(path)) as { agent?: string; permissions?: { allow?: string[]; deny?: string[]; ask?: string[] } };
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const receiptCount = (h: Harness) => existsSync(h.recovery) ? readdirSync(h.recovery).filter(name => /^native-install-.*\.json$/.test(name)).length : 0;
const headReceipt = (h: Harness, path: string): V2Receipt => discoverReceiptChain(h.recovery, path, 'claude-code').head!.receipt as V2Receipt;

/** Uninstalls the Claude Code target the way the CLI does: active receipt, review, confirmation, then the flow. */
async function uninstall(h: Harness, scope: 'project' | 'global', answer = 'uninstall'): Promise<number> {
  const target = selectUninstallTarget({ host: 'claude-code', scope, ...(scope === 'project' ? { project: h.project } : {}), home: h.root, cwd: h.root });
  const current = existsSync(target) ? readFileSync(target, 'utf8') : '';
  const chain = discoverReceiptChain(h.recovery, target, 'claude-code');
  if (!chain.head) throw new Error('No active Claude Code receipt for this target.');
  const receipt = readReceiptForRestore(join(chain.directory, chain.head.file), target);
  return runUninstallFlow({
    receipt, current, backupParent: h.recovery, host: 'claude-code', pruneRoot: uninstallPruneRoot('claude-code', target, h.root),
    confirm: async question => { h.prompts.push(question); return answer; },
    output: message => { h.output.push(message); },
    error: message => { h.errors.push(message); },
    save: () => { throw new Error('the Claude Code settings restore does not save through the flow'); },
  });
}

/** Removes the ownership record from the active receipt in place, to simulate a receipt written before #295. */
function stripClaudeSettingsFromHead(h: Harness) {
  const head = discoverReceiptChain(h.recovery, projectSettings(h), 'claude-code').head!;
  const file = join(h.recovery, head.file);
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  delete raw.claudeSettings;
  writeFileSync(file, JSON.stringify(raw, null, 2) + '\n');
}

/** Writes a pre-#295 receipt: settings.json holds `after`, and the receipt records the settings entry without claudeSettings. Its before-state is the chain's earliest one, as pre-#295 receipts recorded it; `before` is used only when the chain has no settings entry yet. */
function seedLegacySettingsReceipt(h: Harness, before: string | undefined, after: string) {
  mkdirSync(join(h.project, '.claude'), { recursive: true });
  const path = projectSettings(h);
  writeFileSync(path, after);
  const snapshot = discoverReceiptChain(h.recovery, path, 'claude-code');
  // Pre-#295 flows kept a managed file's earliest before-state on every later receipt and updated only its after-state
  // (installer, update, and Claude Code adapter merges), so a later seed carries the settings before-state forward.
  const carried = snapshot.head ? (snapshot.head.receipt as V2Receipt).managedFiles?.find(file => file.path === path) : undefined;
  const managedFiles: ManagedFileEvidence[] = [{
    path, kind: 'config',
    before: carried ? structuredClone(carried.before) : before === undefined ? { absent: true } : { content: before, digest: sha(before) },
    after: { content: after, digest: sha(after) },
  }];
  const successor = createSuccessorReceipt(snapshot, before, after, {}, undefined, { host: 'claude-code', managedFiles });
  finalizeSuccessor(writePendingSuccessor(snapshot, successor), after);
}

const userRuleText = (deny: string[]) => JSON.stringify({ agent: 'lead', permissions: { deny } }, null, 2) + '\n';
const markerFinishCanFail = process.platform !== 'win32' && process.getuid?.() !== 0;

test('F1: rules the user writes after an uninstall are the user\'s, so the next install does not claim them and uninstall keeps them', async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.equal(await uninstall(h, 'project'), 0, h.errors.join('\n'));
  assert.equal(existsSync(projectSettings(h)), false, 'the installer-created settings.json is removed');
  assert.equal(headReceipt(h, projectSettings(h)).claudeSettingsRestored, true, 'the restored marker is recorded');
  const userText = userRuleText(['Bash(gh pr merge)']);
  writeFileSync(projectSettings(h), userText);
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.equal(await uninstall(h, 'project'), 0, h.errors.join('\n'));
  assert.equal(settingsText(projectSettings(h)), userText, 'the user\'s agent and rule are kept byte for byte');
  assert.equal(existsSync(join(h.project, '.claude', 'agents', 'lead.md')), false, 'other managed files still uninstall as before');
});

test('F1: a receipt without claudeSettings, uninstalled by this version, is marked so the next install does not migrate its evidence', async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  stripClaudeSettingsFromHead(h);
  assert.equal(await uninstall(h, 'project'), 0, h.errors.join('\n'));
  assert.equal(headReceipt(h, projectSettings(h)).claudeSettingsRestored, true);
  const userText = userRuleText(['Bash(gh pr merge)']);
  writeFileSync(projectSettings(h), userText);
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.equal(h.output.some(line => line.includes('not attributed')), false, 'nothing is migrated from the old receipt');
  assert.equal(await uninstall(h, 'project'), 0, h.errors.join('\n'));
  assert.equal(settingsText(projectSettings(h)), userText);
});

test('F2: a second uninstall leaves settings.json alone, so a further copy the first uninstall kept is not removed', async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const rule = claudeSettingsDeny[0]!;
  const edited = JSON.parse(settingsText(projectSettings(h))) as { permissions: { deny: string[] } };
  edited.permissions.deny.push(rule);
  writeFileSync(projectSettings(h), JSON.stringify(edited, null, 2) + '\n');
  h.output.length = 0;
  assert.equal(await uninstall(h, 'project'), 0, h.errors.join('\n'));
  assert.ok(h.output.some(line => line.includes(`kept a further copy of harness rule permissions.deny "${rule}"`)), h.output.join('\n'));
  const afterFirst = settingsText(projectSettings(h));
  assert.deepEqual(JSON.parse(afterFirst), { permissions: { deny: [rule] } });
  const receipts = receiptCount(h);
  h.output.length = 0;
  assert.equal(await uninstall(h, 'project'), 0, h.errors.join('\n'));
  assert.equal(settingsText(projectSettings(h)), afterFirst, 'the second uninstall leaves settings.json unchanged');
  assert.equal(receiptCount(h), receipts, 'and writes no receipt');
  assert.ok(h.output.some(line => line.includes('already restored by an earlier uninstall')), h.output.join('\n'));
});

test('a cancelled uninstall writes no settings change, marker, or receipt', async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const installed = settingsText(projectSettings(h));
  const receipts = receiptCount(h);
  assert.equal(await uninstall(h, 'project', 'cancel'), 0, h.errors.join('\n'));
  assert.equal(settingsText(projectSettings(h)), installed);
  assert.equal(receiptCount(h), receipts);
  assert.equal(headReceipt(h, projectSettings(h)).claudeSettingsRestored, undefined);
});

test('F3: after a deselected server and a deleted empty allow key, the next update succeeds and keeps its evidence', async t => {
  const h = harness(t, answers('github', 'mcp__github__get_*'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  h.deps.ask = async (question, suggested) => answers('none', '')(question, suggested);
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.deepEqual(parsedSettings(projectSettings(h)).permissions?.allow, [], 'the deselected rule is retired and the list stays empty');
  const withoutAllow = JSON.parse(settingsText(projectSettings(h))) as { permissions: Record<string, unknown> };
  delete withoutAllow.permissions.allow;
  writeFileSync(projectSettings(h), JSON.stringify(withoutAllow, null, 2) + '\n');
  // A model change makes the update write a successor receipt, which the missing created key used to refuse.
  h.deps.ask = async (question, suggested) => (/^lead: Claude Code model/.test(question) ? 'opus' : answers('none', '')(question, suggested));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.ok(headReceipt(h, projectSettings(h)).claudeSettings!.createdKeys.includes('permissions.allow'), 'the first MCP selection evidence is kept');
});

test('F4: deselecting an MCP server during migration removes the allow rule the head receipt recorded', () => {
  const baseline = '{\n  "model": "sonnet"\n}\n';
  const firstInstalled = mergeClaudeSettingsWithOwnership(baseline, { servers: [], allow: [] }).text;
  const current = JSON.parse(firstInstalled) as { permissions: { allow?: string[] } };
  current.permissions.allow = ['mcp__github__get_*'];
  const migrated = mergeClaudeSettingsWithOwnership(JSON.stringify(current), { servers: [], allow: [] }, { kind: 'migrate', baseline, firstInstalled, mcpAllow: ['mcp__github__get_*'] });
  assert.ok(migrated.retired.includes('permissions.allow: mcp__github__get_*'), migrated.retired.join('\n'));
  assert.deepEqual(JSON.parse(migrated.text).permissions.allow, []);
  const withoutRecord = mergeClaudeSettingsWithOwnership(JSON.stringify(current), { servers: [], allow: [] }, { kind: 'migrate', baseline, firstInstalled });
  assert.deepEqual(withoutRecord.retired, [], 'without the recorded selection the rule is not attributed');
  assert.ok(withoutRecord.notAttributed.includes('permissions.allow: mcp__github__get_*'));
});

test('F5: a migration uses the earliest receipt that has a settings entry, not a root receipt without one', async t => {
  const h = harness(t, answers('none', ''));
  mkdirSync(join(h.project, '.claude'), { recursive: true });
  const memory = join(h.project, 'CLAUDE.md');
  // Root receipt: it records only CLAUDE.md, so it has no settings.json entry.
  writeFileSync(projectSettings(h), '{}\n');
  const root = discoverReceiptChain(h.recovery, projectSettings(h), 'claude-code');
  const rootReceipt = createSuccessorReceipt(root, undefined, '{}\n', {}, undefined, {
    host: 'claude-code',
    managedFiles: [{ path: memory, kind: 'instructions', before: { absent: true }, after: { content: 'memo\n', digest: sha('memo\n') } }],
  });
  finalizeSuccessor(writePendingSuccessor(root, rootReceipt), '{}\n');
  // Its successor, written before #295, carries the settings entry and is the head.
  const installed = mergeClaudeSettingsWithOwnership('{}\n', { servers: [], allow: [] }).text;
  seedLegacySettingsReceipt(h, '{}\n', installed);
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const owned = headReceipt(h, projectSettings(h)).claudeSettings!.owned;
  assert.ok(owned.deny.includes(claudeSettingsDeny[0]!), 'the rules the earliest settings entry added are attributed');
});

test('F6: a non-array deny, ask, or allow list stops install before any prompt or write', async t => {
  for (const category of ['deny', 'ask', 'allow']) {
    const h = harness(t, answers('none', ''));
    mkdirSync(join(h.project, '.claude'), { recursive: true });
    const original = JSON.stringify({ permissions: { [category]: 'Bash(x)' } }, null, 2) + '\n';
    writeFileSync(projectSettings(h), original);
    assert.equal(await install(h), 2, category);
    assert.ok(h.errors.some(line => line.includes(`permissions.${category} must be a JSON array`)), h.errors.join('\n'));
    assert.deepEqual(h.prompts, [], `${category}: no prompt`);
    assert.equal(settingsText(projectSettings(h)), original, `${category}: settings.json unchanged`);
    assert.equal(existsSync(join(h.project, 'CLAUDE.md')), false, `${category}: no CLAUDE.md`);
    assert.equal(existsSync(h.recovery), false, `${category}: no receipt`);
  }
});

test('F7: a receipt without claudeSettings migrates on an update even when settings.json already matches, after confirmation', async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  stripClaudeSettingsFromHead(h);
  const receipts = receiptCount(h);
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.ok(headReceipt(h, projectSettings(h)).claudeSettings, 'the ownership record is written');
  assert.equal(receiptCount(h), receipts + 1, 'exactly one successor receipt is written');
});

test('F9: a padded copy of an owned allow rule is kept and reported by uninstall, not removed', async t => {
  const h = harness(t, answers('github', 'mcp__github__get_*'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const parsed = JSON.parse(settingsText(projectSettings(h))) as { permissions: { allow: string[] } };
  parsed.permissions.allow = ['  mcp__github__get_*  '];
  writeFileSync(projectSettings(h), JSON.stringify(parsed, null, 2) + '\n');
  h.output.length = 0;
  assert.equal(await uninstall(h, 'project'), 0, h.errors.join('\n'));
  assert.ok(h.output.some(line => line.includes('kept a further copy of harness rule permissions.allow "mcp__github__get_*"')), h.output.join('\n'));
  assert.deepEqual(parsedSettings(projectSettings(h)).permissions?.allow, ['  mcp__github__get_*  ']);
});

test('a retired owned deny rule is listed and removed by the next install', () => {
  const retiredRule = 'Bash(legacy harness rule)';
  const merged = mergeClaudeSettingsWithOwnership(JSON.stringify({ permissions: { deny: [retiredRule] } }, null, 2) + '\n', { servers: [], allow: [] }, {
    kind: 'receipt',
    baseline: '{}\n',
    ownership: { agentBefore: { absent: true }, owned: { deny: [retiredRule], ask: [], allow: [] }, createdKeys: ['permissions', 'permissions.deny'] },
  });
  assert.ok(merged.retired.includes(`permissions.deny: ${retiredRule}`), merged.retired.join('\n'));
  assert.equal(JSON.parse(merged.text).permissions.deny.includes(retiredRule), false);
});

test('several updates in a row, including several pre-#295 updates before migration, attribute the earliest settings entry only', async t => {
  const h = harness(t, answers('none', ''));
  const first = mergeClaudeSettingsWithOwnership(undefined, { servers: [], allow: [] }).text;
  seedLegacySettingsReceipt(h, undefined, first);
  const edited = JSON.parse(first) as { permissions: { allow?: string[] } };
  edited.permissions.allow = ['Read(./notes/**)'];
  const second = JSON.stringify(edited, null, 2) + '\n';
  seedLegacySettingsReceipt(h, first, second);
  const third = JSON.stringify({ ...JSON.parse(second) as Record<string, unknown>, editorHint: true }, null, 2) + '\n';
  seedLegacySettingsReceipt(h, second, third);
  h.output.length = 0;
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.ok(h.output.includes('settings.json: not attributed; kept: permissions.allow: Read(./notes/**)'), h.output.join('\n'));
  const migrated = headReceipt(h, projectSettings(h)).claudeSettings!;
  assert.ok(migrated.owned.deny.includes(claudeSettingsDeny[0]!), 'an installed rule is attributed');
  assert.equal(migrated.owned.allow.includes('Read(./notes/**)'), false);
  assert.equal(parsedSettings(projectSettings(h)).permissions?.allow?.includes('Read(./notes/**)'), true);
  h.deps.ask = async (question, suggested) => answers('github', 'mcp__github__get_*')(question, suggested);
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const next = headReceipt(h, projectSettings(h)).claudeSettings!;
  assert.ok(next.owned.allow.includes('mcp__github__get_*'), 'the selected MCP rule is attributed');
  assert.equal(next.owned.allow.includes('Read(./notes/**)'), false);
  assert.equal(parsedSettings(projectSettings(h)).permissions?.allow?.includes('Read(./notes/**)'), true, 'the user rule is still kept');
});

test('MCP deselect then reselect: the rule is retired, then claimed again and owned', async t => {
  const h = harness(t, answers('github', 'mcp__github__get_*'));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  h.deps.ask = async (question, suggested) => answers('none', '')(question, suggested);
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.equal(parsedSettings(projectSettings(h)).permissions?.allow?.includes('mcp__github__get_*'), false);
  h.deps.ask = async (question, suggested) => answers('github', 'mcp__github__get_*')(question, suggested);
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.equal(parsedSettings(projectSettings(h)).permissions?.allow?.includes('mcp__github__get_*'), true);
  assert.ok(headReceipt(h, projectSettings(h)).claudeSettings!.owned.allow.includes('mcp__github__get_*'));
});

test('global update keeps a user rule and records ownership; global uninstall then keeps the rule', async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await installGlobal(h), 0, h.errors.join('\n'));
  const parsed = JSON.parse(settingsText(globalSettings(h))) as { permissions: { deny: string[] } };
  parsed.permissions.deny.push('Bash(user rule)');
  writeFileSync(globalSettings(h), JSON.stringify(parsed, null, 2) + '\n');
  const status = await runUpdateFlow({ scope: 'global', host: 'claude-code' }, {
    ...h.deps,
    ask: async (question: string, suggested?: string) => (question.startsWith('Type yes') ? 'yes' : answers('none', '')(question, suggested)),
  });
  assert.equal(status, 0, h.errors.join('\n'));
  assert.equal(await uninstall(h, 'global'), 0, h.errors.join('\n'));
  assert.deepEqual(JSON.parse(settingsText(globalSettings(h))), { permissions: { deny: ['Bash(user rule)'] } });
});

test('invalid settings.json blocks install and uninstall before any prompt or write', async t => {
  const invalid = '{ "permissions": ';
  const h = harness(t, answers('none', ''));
  mkdirSync(join(h.project, '.claude'), { recursive: true });
  writeFileSync(projectSettings(h), invalid);
  assert.equal(await install(h), 2);
  assert.ok(h.errors.some(line => /not strict JSON/.test(line)), h.errors.join('\n'));
  assert.deepEqual(h.prompts, []);
  assert.equal(settingsText(projectSettings(h)), invalid);
  assert.equal(existsSync(h.recovery), false);

  const u = harness(t, answers('none', ''));
  assert.equal(await install(u), 0, u.errors.join('\n'));
  writeFileSync(projectSettings(u), invalid);
  const receipts = receiptCount(u);
  u.prompts.length = 0;
  assert.equal(await uninstall(u, 'project'), 1);
  assert.ok(u.errors.some(line => line.includes('Uninstall blocked')), u.errors.join('\n'));
  assert.deepEqual(u.prompts, [], 'no confirmation is asked');
  assert.equal(settingsText(projectSettings(u)), invalid);
  assert.equal(receiptCount(u), receipts);
});

test('a pending restored marker blocks discovery until it is finished or abandoned, and a changed file keeps it', async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const path = projectSettings(h);
  const original = settingsText(path);
  const head = headReceipt(h, path);
  const pending = beginClaudeSettingsRestoredMarker(h.recovery, head);
  assert.ok(pending, 'a pending marker is written');
  assert.throws(() => discoverReceiptChain(h.recovery, path, 'claude-code'), /Pending recovery receipt/);
  assert.equal(abandonClaudeSettingsRestoredMarker(pending, original), 'cleared');
  assert.equal((discoverReceiptChain(h.recovery, path, 'claude-code').head!.receipt as V2Receipt).claudeSettingsRestored, undefined);

  const again = beginClaudeSettingsRestoredMarker(h.recovery, head)!;
  writeFileSync(path, '{"changed":true}\n');
  assert.throws(() => finishClaudeSettingsRestoredMarker(again, original), /Configuration changed/);
  assert.equal(abandonClaudeSettingsRestoredMarker(again, original), 'retained', 'a changed settings.json keeps the pending receipt');
  assert.throws(() => discoverReceiptChain(h.recovery, path, 'claude-code'), /Pending recovery receipt/);
});

test('a restored marker that cannot be written stops uninstall before any settings.json change', async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const installed = settingsText(projectSettings(h));
  const receipts = receiptCount(h);
  chmodSync(h.recovery, 0o500);
  try {
    assert.equal(await uninstall(h, 'project'), 1);
  } finally {
    chmodSync(h.recovery, 0o700);
  }
  assert.ok(h.errors.some(line => line.includes('Uninstall partially completed')), h.errors.join('\n'));
  assert.equal(settingsText(projectSettings(h)), installed);
  assert.equal(receiptCount(h), receipts, 'no pending receipt is left behind');
});

test('a failure in another managed file leaves settings.json unstripped, so the retry keeps a further copy the user added', async t => {
  const h = harness(t, answers('none', ''));
  writeFileSync(join(h.project, 'CLAUDE.md'), '# Team notes\n');
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const parsed = JSON.parse(settingsText(projectSettings(h))) as { permissions: { deny: string[] } };
  parsed.permissions.deny.push(claudeSettingsDeny[0]!);
  writeFileSync(projectSettings(h), JSON.stringify(parsed, null, 2) + '\n');
  const edited = settingsText(projectSettings(h));
  const memory = join(h.project, 'CLAUDE.md');
  chmodSync(memory, 0o444);
  try {
    assert.equal(await uninstall(h, 'project'), 1);
  } finally {
    chmodSync(memory, 0o644);
  }
  assert.equal(settingsText(projectSettings(h)), edited, 'settings.json is unchanged after the failed uninstall');
  assert.equal(headReceipt(h, projectSettings(h)).claudeSettingsRestored, undefined, 'no marker is recorded');
  assert.equal(await uninstall(h, 'project'), 0, h.errors.join('\n'));
  assert.deepEqual(JSON.parse(settingsText(projectSettings(h))), { permissions: { deny: [claudeSettingsDeny[0]] } }, 'the further copy is kept, not stripped again');
});

test('N2: a failure while pruning empty directories after settings.json is restored still leaves the marker recorded', { skip: process.platform === 'win32' }, async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const agents = join(h.project, '.claude', 'agents');
  // Searchable and writable but not readable: the managed files can still be removed, and listing the emptied directory fails.
  chmodSync(agents, 0o300);
  let code = 0;
  try {
    code = await uninstall(h, 'project');
  } finally {
    chmodSync(agents, 0o700);
  }
  assert.equal(code, 1, h.errors.join('\n'));
  assert.ok(h.errors.some(line => line.includes('Uninstall partially completed')), h.errors.join('\n'));
  assert.ok(h.output.some(line => line.startsWith('Receipt marked: settings.json restored')), h.output.join('\n'));
  assert.equal(existsSync(projectSettings(h)), false, 'settings.json was restored');
  // headReceipt throws while a pending receipt remains, so this also checks that no pending marker is left behind.
  assert.equal(headReceipt(h, projectSettings(h)).claudeSettingsRestored, true, 'the marker is recorded on the active head');
});

test('N4: a legacy whole-file settings.json restore runs after the other managed files, so a failure there leaves settings.json unchanged', async t => {
  const h = harness(t, answers('none', ''));
  mkdirSync(join(h.project, '.claude'), { recursive: true });
  const settings = projectSettings(h);
  const memory = join(h.project, 'CLAUDE.md');
  const settingsBefore = '{}\n';
  const settingsAfter = '{\n  "agent": "lead"\n}\n';
  const memoryBefore = '# Team notes\n';
  const memoryAfter = '# Team notes\nmemo\n';
  writeFileSync(settings, settingsAfter);
  writeFileSync(memory, memoryAfter);
  // Whole-file evidence with no claudeSettings, listed before CLAUDE.md: only the restore ordering keeps settings.json unchanged.
  const receipt = createSuccessorReceipt(discoverReceiptChain(h.recovery, settings, 'claude-code'), settingsBefore, settingsAfter, {}, undefined, {
    host: 'claude-code',
    managedFiles: [
      { path: settings, kind: 'config', before: { content: settingsBefore, digest: sha(settingsBefore) }, after: { content: settingsAfter, digest: sha(settingsAfter) } },
      { path: memory, kind: 'instructions', before: { content: memoryBefore, digest: sha(memoryBefore) }, after: { content: memoryAfter, digest: sha(memoryAfter) } },
    ],
  });
  assert.equal(receipt.claudeSettings, undefined, 'the receipt is a legacy whole-file record');
  const backups = join(h.root, 'backups');
  mkdirSync(backups);
  const plan = prepareManagedFilePlan(receipt, backups);
  chmodSync(memory, 0o444);
  try {
    assert.throws(() => applyManagedFilePlan(receipt, backups, plan), (err: unknown) => err instanceof ManagedRestoreError && err.settingsWriteStarted === false && /Managed restore partially completed/.test(err.message));
  } finally {
    chmodSync(memory, 0o644);
  }
  assert.equal(settingsText(settings), settingsAfter, 'settings.json is unchanged because it is restored last');
  assert.equal(settingsText(memory), memoryAfter, 'the failed CLAUDE.md is unchanged');
});

test('N6: a failed settings.json write reports that the settings write started, so the uninstall does not clear the marker', { skip: !markerFinishCanFail }, async t => {
  const h = harness(t, answers('none', ''));
  mkdirSync(join(h.project, '.claude'), { recursive: true });
  const settings = projectSettings(h);
  const memory = join(h.project, 'CLAUDE.md');
  const settingsBefore = '{}\n';
  const settingsAfter = '{\n  "agent": "lead"\n}\n';
  const memoryBefore = '# Team notes\n';
  const memoryAfter = '# Team notes\nmemo\n';
  writeFileSync(settings, settingsAfter);
  writeFileSync(memory, memoryAfter);
  const receipt = createSuccessorReceipt(discoverReceiptChain(h.recovery, settings, 'claude-code'), settingsBefore, settingsAfter, {}, undefined, {
    host: 'claude-code',
    managedFiles: [
      { path: settings, kind: 'config', before: { content: settingsBefore, digest: sha(settingsBefore) }, after: { content: settingsAfter, digest: sha(settingsAfter) } },
      { path: memory, kind: 'instructions', before: { content: memoryBefore, digest: sha(memoryBefore) }, after: { content: memoryAfter, digest: sha(memoryAfter) } },
    ],
  });
  const backups = join(h.root, 'backups');
  mkdirSync(backups);
  const plan = prepareManagedFilePlan(receipt, backups);
  // settings.json is the last plan: CLAUDE.md is restored first, then the read-only settings.json write fails.
  chmodSync(settings, 0o444);
  try {
    assert.throws(() => applyManagedFilePlan(receipt, backups, plan), (err: unknown) => err instanceof ManagedRestoreError && err.settingsWriteStarted === true);
  } finally {
    chmodSync(settings, 0o644);
  }
  assert.equal(settingsText(settings), settingsAfter, 'the failed settings.json write left the file unchanged');
});

test('N5: an uninstall of a receipt outside the recovery directory records the marker beside that receipt', async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const path = projectSettings(h);
  const external = join(h.root, 'external-receipts');
  mkdirSync(external);
  const head = discoverReceiptChain(h.recovery, path, 'claude-code').head!;
  renameSync(join(h.recovery, head.file), join(external, head.file));
  const receipt = readReceiptForRestore(join(external, head.file), path);
  const status = await runUninstallFlow({
    receipt, current: settingsText(path), backupParent: h.recovery, receiptPath: join(external, head.file), host: 'claude-code', pruneRoot: uninstallPruneRoot('claude-code', path, h.root),
    confirm: async () => 'uninstall',
    output: message => { h.output.push(message); },
    error: message => { h.errors.push(message); },
    save: () => { throw new Error('the Claude Code settings restore does not save through the flow'); },
  });
  assert.equal(status, 0, h.errors.join('\n'));
  assert.equal((discoverReceiptChain(external, path, 'claude-code').head!.receipt as V2Receipt).claudeSettingsRestored, true, 'the marker is recorded beside the receipt');
  assert.equal(readdirSync(h.recovery).some(name => /^native-install-/.test(name)), false, 'no receipt is written to the recovery directory');
});

test('N3: the recovery steps for a pending restored marker give a valid receipt, or a rerunnable uninstall', async t => {
  // settings.json already restored: set status and complete in the pending receipt; it must then validate as the active head.
  const restored = harness(t, answers('none', ''));
  assert.equal(await install(restored), 0, restored.errors.join('\n'));
  const restoredPath = projectSettings(restored);
  const pending = beginClaudeSettingsRestoredMarker(restored.recovery, headReceipt(restored, restoredPath))!;
  rmSync(restoredPath);
  assert.throws(() => discoverReceiptChain(restored.recovery, restoredPath, 'claude-code'), /Pending recovery receipt/);
  const raw = JSON.parse(readFileSync(pending.path, 'utf8')) as Record<string, unknown>;
  assert.equal(raw.status, 'pending');
  assert.equal(raw.complete, false);
  writeFileSync(pending.path, JSON.stringify({ ...raw, status: 'complete', complete: true }, null, 2) + '\n');
  assert.equal((readReceiptForRestore(pending.path, restoredPath) as V2Receipt).claudeSettingsRestored, true, 'the edited receipt validates');
  const chain = discoverReceiptChain(restored.recovery, restoredPath, 'claude-code');
  assert.equal(chain.head!.file, basename(pending.path), 'the edited receipt is the active head');

  // settings.json still holds its installed content: deleting the pending receipt lets the rerun proceed.
  const installed = harness(t, answers('none', ''));
  assert.equal(await install(installed), 0, installed.errors.join('\n'));
  const installedPath = projectSettings(installed);
  const stillInstalled = beginClaudeSettingsRestoredMarker(installed.recovery, headReceipt(installed, installedPath))!;
  unlinkSync(stillInstalled.path);
  assert.equal(await uninstall(installed, 'project'), 0, installed.errors.join('\n'));
  assert.equal(headReceipt(installed, installedPath).claudeSettingsRestored, true);
});

test('an install, uninstall, install, update, uninstall cycle with a changed agentBefore keeps the user agent and rules', async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.deepEqual(headReceipt(h, projectSettings(h)).claudeSettings!.agentBefore, { absent: true });
  assert.equal(await uninstall(h, 'project'), 0, h.errors.join('\n'));
  const userText = userRuleText(['Bash(gh pr merge)']);
  writeFileSync(projectSettings(h), userText);
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.deepEqual(headReceipt(h, projectSettings(h)).claudeSettings!.agentBefore, { value: 'lead' }, 'the reinstall starts a new agent baseline');
  h.deps.ask = async (question, suggested) => (/^lead: Claude Code model/.test(question) ? 'opus' : answers('none', '')(question, suggested));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  assert.deepEqual(headReceipt(h, projectSettings(h)).claudeSettings!.agentBefore, { value: 'lead' }, 'the update keeps that baseline');
  assert.equal(await uninstall(h, 'project'), 0, h.errors.join('\n'));
  assert.equal(settingsText(projectSettings(h)), userText, 'the user agent and rule are kept byte for byte');
  assert.equal(headReceipt(h, projectSettings(h)).claudeSettingsRestored, true);
});

/** Uninstalls the active receipt; onRestored runs when the flow reports settings.json restored, before the marker is finished. */
async function uninstallWithHook(h: Harness, onRestored: () => void): Promise<number> {
  const target = projectSettings(h);
  const chain = discoverReceiptChain(h.recovery, target, 'claude-code');
  const receipt = readReceiptForRestore(join(chain.directory, chain.head!.file), target);
  return runUninstallFlow({
    receipt, current: settingsText(target), backupParent: h.recovery, host: 'claude-code', pruneRoot: uninstallPruneRoot('claude-code', target, h.root),
    confirm: async () => 'uninstall',
    output: message => { h.output.push(message); if (message.startsWith('Managed file restored:') && message.includes(target)) onRestored(); },
    error: message => { h.errors.push(message); },
    save: () => { throw new Error('the Claude Code settings restore does not save through the flow'); },
  });
}

/** Pre-write backups of settings.json under the recovery directory: <timestamp>-<uuid>/<hash16>-settings.json. */
function settingsBackups(h: Harness): string[] {
  return readdirSync(h.recovery, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .flatMap(entry => readdirSync(join(h.recovery, entry.name)).filter(name => /^[0-9a-f]{16}-settings\.json$/.test(name)).map(name => join(h.recovery, entry.name, name)));
}

const pendingReceiptPath = (h: Harness) => join(h.recovery, readdirSync(h.recovery).find(name => /^native-install-.*\.json$/.test(name) && (JSON.parse(readFileSync(join(h.recovery, name), 'utf8')) as { complete?: boolean }).complete === false)!);

/**
 * Runs the uninstall with settings.json tampered and the recovery directory read-only, both inside the hook: the managed
 * restore (settings write and backup) has already run, so only the restored marker finish fails (#295 R1). Restored in finally.
 * A read-only directory does not stop a root user, and Windows has no equivalent mode, so the R1 tests skip there.
 */
async function uninstallWithFailingMarker(h: Harness, tamper: () => void): Promise<number> {
  try {
    return await uninstallWithHook(h, () => { tamper(); chmodSync(h.recovery, 0o500); });
  } finally {
    chmodSync(h.recovery, 0o700);
  }
}
const markerRecorded = (h: Harness) => h.output.some(line => line.startsWith('Receipt marked'));

test('R1: a pending marker after a settings write says to mark it complete, names the backup, and the rerun keeps the file', { skip: !markerFinishCanFail }, async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const path = projectSettings(h);
  const installed = settingsText(path);
  // The file is edited after the restore, so its content changed but the harness entries are still in it.
  assert.equal(await uninstallWithFailingMarker(h, () => writeFileSync(path, installed + '\n')), 1);
  assert.equal(markerRecorded(h), false, 'no "Receipt marked" line is printed');
  const message = h.errors[h.errors.length - 1]!;
  assert.match(message, /^Uninstall partially completed: the restored marker could not be recorded/);
  assert.match(message, /This uninstall started writing settings\.json/);
  assert.match(message, /Set "status" to "complete" and "complete" to true in .+, then rerun uninstall without --receipt\./);
  assert.doesNotMatch(message, /Delete .+, then rerun|Observed|with --receipt/);
  const backups = settingsBackups(h);
  assert.equal(backups.length, 1, 'one pre-write backup of settings.json exists');
  assert.match(message, /If settings\.json is damaged \(for example, invalid JSON\), save a copy of the current settings\.json first, then restore it from the pre-write backup .+, rerun uninstall, and re-add your own later changes\./);
  assert.equal(settingsText(backups[0]!), installed, 'the backup holds the content before the settings write');
  assert.ok(message.includes(backups[0]!), 'the message names the backup');
  assert.throws(() => discoverReceiptChain(h.recovery, path, 'claude-code'), /Pending recovery receipt/, 'the pending receipt is kept');
  const pending = pendingReceiptPath(h);
  const raw = JSON.parse(readFileSync(pending, 'utf8')) as Record<string, unknown>;
  writeFileSync(pending, JSON.stringify({ ...raw, status: 'complete', complete: true }, null, 2) + '\n');
  assert.equal(await uninstall(h, 'project'), 0, h.errors.join('\n'));
  assert.equal(headReceipt(h, path).claudeSettingsRestored, true, 'the marker is recorded on the active head');
  assert.equal(settingsText(path), installed + '\n', 'the rerun leaves settings.json alone');
});

test('R1: a further copy of a harness deny rule survives a failed marker finish, and following the mark-complete step keeps it', { skip: !markerFinishCanFail }, async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const path = projectSettings(h);
  const rule = claudeSettingsDeny[0]!;
  const parsed = JSON.parse(settingsText(path)) as { permissions: { deny: string[] } };
  parsed.permissions.deny.push(rule);
  writeFileSync(path, JSON.stringify(parsed, null, 2) + '\n');
  assert.equal(await uninstallWithFailingMarker(h, () => {}), 1);
  assert.equal(markerRecorded(h), false, 'no "Receipt marked" line is printed');
  const message = h.errors[h.errors.length - 1]!;
  assert.match(message, /Set "status" to "complete" and "complete" to true in .+, then rerun uninstall without --receipt\./);
  assert.doesNotMatch(message, /Delete .+, then rerun/);
  assert.deepEqual(JSON.parse(settingsText(path)), { permissions: { deny: [rule] } }, 'the first run removed one copy and kept the further copy');
  const pending = pendingReceiptPath(h);
  const raw = JSON.parse(readFileSync(pending, 'utf8')) as Record<string, unknown>;
  writeFileSync(pending, JSON.stringify({ ...raw, status: 'complete', complete: true }, null, 2) + '\n');
  assert.equal(await uninstall(h, 'project'), 0, h.errors.join('\n'));
  assert.deepEqual(JSON.parse(settingsText(path)), { permissions: { deny: [rule] } }, 'the rerun keeps the user copy');
  assert.equal(headReceipt(h, path).claudeSettingsRestored, true);
});

test('R1: a failure before the settings.json write clears the pending marker with no write, and the rerun removes settings.json once', async t => {
  // CLAUDE.md is restored before settings.json, so this failure comes before any settings.json write: the marker is cleared.
  const h = harness(t, answers('none', ''));
  writeFileSync(join(h.project, 'CLAUDE.md'), '# Team notes\n');
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const path = projectSettings(h);
  const installed = settingsText(path);
  const memory = join(h.project, 'CLAUDE.md');
  chmodSync(memory, 0o444);
  try {
    assert.equal(await uninstall(h, 'project'), 1);
  } finally {
    chmodSync(memory, 0o644);
  }
  assert.equal(settingsText(path), installed, 'settings.json was not written');
  assert.ok(h.errors.some(line => line.includes('the pending restored marker was cleared')), h.errors.join('\n'));
  assert.equal(await uninstall(h, 'project'), 0, h.errors.join('\n'));
  assert.equal(existsSync(path), false, 'the rerun removes the installer-created settings.json once');
});

test('R1: a pending marker beside an external --receipt copy says install and update do not read it, and marking it complete reruns with that file', { skip: !markerFinishCanFail }, async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const path = projectSettings(h);
  const head = discoverReceiptChain(h.recovery, path, 'claude-code').head!;
  const external = join(h.root, 'external-receipts');
  mkdirSync(external);
  renameSync(join(h.recovery, head.file), join(external, head.file));
  const status = await runUninstallFlow({
    receipt: readReceiptForRestore(join(external, head.file), path), current: settingsText(path), backupParent: h.recovery, receiptPath: join(external, head.file), host: 'claude-code', pruneRoot: uninstallPruneRoot('claude-code', path, h.root),
    confirm: async () => 'uninstall',
    output: message => {
      h.output.push(message);
      // The pending receipt is written beside the copy, so making that directory read-only fails the marker finish only.
      if (message.startsWith('Managed file restored:') && message.includes(path)) chmodSync(external, 0o500);
    },
    error: message => { h.errors.push(message); },
    save: () => { throw new Error('the Claude Code settings restore does not save through the flow'); },
  });
  chmodSync(external, 0o700);
  assert.equal(status, 1, h.errors.join('\n'));
  const message = h.errors[h.errors.length - 1]!;
  const pendingName = readdirSync(external).find(name => name !== head.file && /^native-install-.*\.json$/.test(name))!;
  assert.ok(message.includes(join(external, pendingName)), 'the message names the pending receipt beside the copy');
  assert.match(message, /beside the --receipt copy\. Install and update read only the recovery directory, so they do not see it\./);
  assert.doesNotMatch(message, /stop until it is resolved/);
  assert.match(message, /Set "status" to "complete" and "complete" to true in .+, then rerun uninstall with --receipt /);
  assert.equal(readdirSync(h.recovery).some(name => /^native-install-/.test(name)), false, 'nothing is written to the recovery directory');
  const afterFirst = existsSync(path) ? settingsText(path) : null;
  const pendingCopy = join(external, pendingName);
  const raw = JSON.parse(readFileSync(pendingCopy, 'utf8')) as Record<string, unknown>;
  writeFileSync(pendingCopy, JSON.stringify({ ...raw, status: 'complete', complete: true }, null, 2) + '\n');
  const rerunStatus = await runUninstallFlow({
    receipt: readReceiptForRestore(join(external, pendingName), path), current: afterFirst ?? '', backupParent: h.recovery, receiptPath: join(external, pendingName), host: 'claude-code', pruneRoot: uninstallPruneRoot('claude-code', path, h.root),
    confirm: async () => 'uninstall',
    output: message => { h.output.push(message); },
    error: message => { h.errors.push(message); },
    save: () => { throw new Error('the Claude Code settings restore does not save through the flow'); },
  });
  assert.equal(rerunStatus, 0, h.errors.join('\n'));
  assert.equal(existsSync(path) ? settingsText(path) : null, afterFirst, 'the rerun leaves settings.json alone');
});

test('R1: a pending marker on a receipt without per-entry settings evidence says to delete it and rerun, and names the backup if settings.json was edited', { skip: !markerFinishCanFail }, async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  stripClaudeSettingsFromHead(h);
  assert.equal(await uninstallWithFailingMarker(h, () => writeFileSync(projectSettings(h), '{"x":1}\n')), 1);
  assert.equal(markerRecorded(h), false, 'no "Receipt marked" line is printed');
  const message = h.errors[h.errors.length - 1]!;
  assert.match(message, /has no per-entry settings record, so settings\.json is restored as a whole file/);
  assert.match(message, /Delete .+, then rerun uninstall\./);
  const backups = settingsBackups(h);
  assert.equal(backups.length, 1, 'one pre-write backup of settings.json exists');
  assert.ok(message.includes(backups[0]!), 'the message names the backup to restore from');
  assert.match(message, /save a copy of the current settings\.json first, then restore it from the pre-write backup .+, rerun uninstall, and re-add your own later changes; otherwise the rerun stops with "concurrently modified"\./);
  assert.match(message, /concurrently modified/);
});

test('R3: a copy of the active receipt records the marker in the recovery directory, where the active chain is', async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const path = projectSettings(h);
  const head = discoverReceiptChain(h.recovery, path, 'claude-code').head!;
  const copyDirectory = join(h.root, 'copied-receipts');
  mkdirSync(copyDirectory);
  const copy = join(copyDirectory, head.file);
  writeFileSync(copy, head.text);
  const status = await runUninstallFlow({
    receipt: readReceiptForRestore(copy, path), current: settingsText(path), backupParent: h.recovery, receiptPath: copy, host: 'claude-code', pruneRoot: uninstallPruneRoot('claude-code', path, h.root),
    confirm: async () => 'uninstall',
    output: message => { h.output.push(message); },
    error: message => { h.errors.push(message); },
    save: () => { throw new Error('the Claude Code settings restore does not save through the flow'); },
  });
  assert.equal(status, 0, h.errors.join('\n'));
  assert.equal(headReceipt(h, path).claudeSettingsRestored, true, 'the active receipt in the recovery directory is marked');
  assert.deepEqual(readdirSync(copyDirectory), [head.file], 'no marker is written beside the copy');
});

test('R3: an unreadable recovery directory stops uninstall before the confirmation, with no writes', async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const path = projectSettings(h);
  const installed = settingsText(path);
  const head = discoverReceiptChain(h.recovery, path, 'claude-code').head!;
  const copyDirectory = join(h.root, 'copied-receipts');
  mkdirSync(copyDirectory);
  const copy = join(copyDirectory, head.file);
  writeFileSync(copy, head.text);
  writeFileSync(join(h.recovery, 'native-install-broken.json'), '{not json');
  const prompts: string[] = [];
  const status = await runUninstallFlow({
    receipt: readReceiptForRestore(copy, path), current: installed, backupParent: h.recovery, receiptPath: copy, host: 'claude-code', pruneRoot: uninstallPruneRoot('claude-code', path, h.root),
    confirm: async question => { prompts.push(question); return 'uninstall'; },
    output: message => { h.output.push(message); },
    error: message => { h.errors.push(message); },
    save: () => { throw new Error('the Claude Code settings restore does not save through the flow'); },
  });
  assert.equal(status, 1);
  assert.ok(h.errors.some(line => line.startsWith('Uninstall blocked before confirmation')), h.errors.join('\n'));
  assert.deepEqual(prompts, [], 'no confirmation is asked');
  assert.equal(settingsText(path), installed);
  assert.deepEqual(readdirSync(copyDirectory), [head.file], 'no marker is written beside the copy');
  assert.deepEqual(settingsBackups(h), [], 'no backup is written');
});

// Minor 2 (#295, ADR-016): a receipt copy that the recovery directory shows as superseded is refused before any write, backup, or prompt.

const recoveryEntries = (h: Harness) => existsSync(h.recovery) ? readdirSync(h.recovery).sort() : [];
const receiptFiles = (h: Harness) => recoveryEntries(h).filter(name => /^native-install-.*\.json$/.test(name)).map(name => [name, readFileSync(join(h.recovery, name), 'utf8')]);

/** Writes a copy of the active head to its own directory, as a user keeps a receipt copy before uninstalling. */
function copyOfActiveHead(h: Harness, copyDirectory: string): string {
  const head = discoverReceiptChain(h.recovery, projectSettings(h), 'claude-code').head!;
  mkdirSync(copyDirectory, { recursive: true });
  const copy = join(copyDirectory, head.file);
  writeFileSync(copy, head.text);
  return copy;
}

/** Uninstalls with a --receipt copy the way scripts/uninstall-native-harness.ts does; the confirmation answer is yes. */
async function uninstallFromCopy(h: Harness, copy: string, backupParent = h.recovery): Promise<number> {
  const path = projectSettings(h);
  const current = existsSync(path) ? settingsText(path) : '';
  return runUninstallFlow({
    receipt: readReceiptForRestore(copy, path), current, backupParent, receiptPath: copy, host: 'claude-code', pruneRoot: uninstallPruneRoot('claude-code', path, h.root),
    confirm: async question => { h.prompts.push(question); return 'uninstall'; },
    output: message => { h.output.push(message); },
    error: message => { h.errors.push(message); },
    save: () => { throw new Error('the Claude Code settings restore does not save through the flow'); },
  });
}

test('Minor 2: a copy of the receipt that an earlier uninstall superseded is refused before any write, backup, or prompt', async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const path = projectSettings(h);
  const copy = copyOfActiveHead(h, join(h.root, 'copies'));
  assert.equal(await uninstall(h, 'project'), 0, h.errors.join('\n'));
  assert.equal(headReceipt(h, path).claudeSettingsRestored, true, 'the marked receipt is the active head');
  // The user re-adds a copy of a harness rule; the stale copy would strip it again.
  const userText = userRuleText([claudeSettingsDeny[0]!]);
  writeFileSync(path, userText);
  const receiptsBefore = receiptFiles(h);
  const entriesBefore = recoveryEntries(h);
  const backupsBefore = settingsBackups(h);
  const outputBefore = h.output.length, errorsBefore = h.errors.length, promptsBefore = h.prompts.length;

  assert.equal(await uninstallFromCopy(h, copy), 1);
  assert.match(h.errors[errorsBefore]!, /^Uninstall blocked: .+ is a superseded copy of a receipt; the active receipt in the recovery directory is native-install-.+\.json\. No configuration, backup, or receipt writes made\. Rerun uninstall without --receipt to use the active receipt\.$/);
  assert.equal(h.errors.length, errorsBefore + 1, 'one refusal is printed');
  assert.equal(h.output.length, outputBefore, 'nothing is printed as a planned or restored action');
  assert.equal(h.prompts.length, promptsBefore, 'no confirmation is asked');
  assert.equal(settingsText(path), userText, 'the user rule the stale copy would strip is kept');
  assert.deepEqual(receiptFiles(h), receiptsBefore, 'no receipt is written or changed');
  assert.deepEqual(recoveryEntries(h), entriesBefore, 'no receipt or backup directory is added');
  assert.deepEqual(settingsBackups(h), backupsBefore, 'no backup is written');
});

test('Minor 2: a current copy of the active head is not refused, and a rerun after the restore leaves settings.json alone', async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const path = projectSettings(h);
  // The install receipt is copied beside the marked receipt, so the copy directory holds the whole chain.
  const chainCopies = join(h.root, 'current-copy');
  copyOfActiveHead(h, chainCopies);
  assert.equal(await uninstall(h, 'project'), 0, h.errors.join('\n'));
  const userText = userRuleText([claudeSettingsDeny[0]!]);
  writeFileSync(path, userText);
  // A copy taken after the uninstall is the active head itself.
  const current = copyOfActiveHead(h, chainCopies);
  assert.equal(await uninstallFromCopy(h, current), 0, h.errors.join('\n'));
  assert.equal(settingsText(path), userText, 'the restored marker keeps the user rule');
  assert.equal(headReceipt(h, path).claudeSettingsRestored, true);
});

test('Minor 2: a copy of the active head before uninstall still uninstalls and marks the active receipt', async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const path = projectSettings(h);
  const copy = copyOfActiveHead(h, join(h.root, 'copies'));
  assert.equal(await uninstallFromCopy(h, copy), 0, h.errors.join('\n'));
  assert.equal(existsSync(path), false, 'the installer-created settings.json is removed');
  assert.equal(headReceipt(h, path).claudeSettingsRestored, true, 'the active receipt in the recovery directory is marked');
  assert.deepEqual(readdirSync(join(h.root, 'copies')), [basename(copy)], 'no marker is written beside the copy');
});

test('Minor 2: a receipt copy with no record in the recovery directory is not refused', async t => {
  const h = harness(t, answers('none', ''));
  assert.equal(await install(h), 0, h.errors.join('\n'));
  const path = projectSettings(h);
  const copy = copyOfActiveHead(h, join(h.root, 'moved-copy'));
  // A custom recovery location holds no record of this receipt, as on a moved machine.
  const customRecovery = join(h.root, 'custom-recovery');
  assert.equal(await uninstallFromCopy(h, copy, customRecovery), 0, h.errors.join('\n'));
  assert.equal(existsSync(path), false, 'the installer-created settings.json is removed');
  const marked = discoverReceiptChain(join(h.root, 'moved-copy'), path, 'claude-code').head!.receipt as V2Receipt;
  assert.equal(marked.claudeSettingsRestored, true, 'the marker is recorded beside the copy');
});
