import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeTempRoot } from './temp-directory.ts';
import { runInstallerFlow } from '../src/installer-flow.ts';
import { readReceiptDocument } from '../src/installation-receipt.ts';
import {
  applyManagedFilePlan,
  discoverReceiptChain,
  planV2Restore,
  prepareManagedFilePlan,
  readReceiptForRestore,
  validateV2Receipt,
} from '../src/receipt-lineage.ts';
import { assertNoForeignManagedFileClaims } from '../src/procedure-deployment.ts';

type Mcp = { servers: string; allow: string };

/** Real installer flow for a project. Enter (empty) keeps the shown MCP value; "yes" confirms. */
function fixture(t: { after(fn: () => void): void }) {
  const root = makeTempRoot('claude-mcp-receipt-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  mkdirSync(project);
  const recovery = join(root, 'recovery');
  const settingsPath = join(project, '.claude', 'settings.json');
  const install = async (mcp: Mcp) => runInstallerFlow({ scope: 'project', project, host: 'claude-code', profile: '8-role' }, {
    ask: async (question: string, suggested?: string) => question.startsWith('External MCP server names') ? mcp.servers
      : question.startsWith('Read-only MCP allow rules') ? mcp.allow
        : question.startsWith('Type yes') ? 'yes' : (suggested ?? ''),
    output: () => {},
    error: () => {},
    home: root,
    recoveryDirectory: recovery,
  });
  const head = () => discoverReceiptChain(recovery, settingsPath, 'claude-code').head!;
  const headPath = () => join(recovery, head().file);
  return { root, project, recovery, settingsPath, install, head, headPath };
}

test('a version 3 Claude Code receipt validates; claudeMcp is rejected on version 2; unknown keys and server-wide rules are rejected', async t => {
  const f = fixture(t);
  assert.equal(await f.install({ servers: 'github', allow: 'mcp__github__get_*' }), 0);
  const raw = JSON.parse(readFileSync(f.headPath(), 'utf8')) as Record<string, unknown>;
  assert.equal(raw.version, 3);
  assert.deepEqual(raw.claudeMcp, { servers: ['github'], allow: ['mcp__github__get_*'] });
  assert.doesNotThrow(() => validateV2Receipt(raw, f.settingsPath));
  assert.throws(() => validateV2Receipt({ ...raw, version: 2 }, f.settingsPath), /claudeMcp is valid only in receipt version 3/);
  assert.throws(() => validateV2Receipt({ ...raw, unknownKey: true }, f.settingsPath), /Unsupported lineage receipt fields/);
  assert.throws(() => validateV2Receipt({ ...raw, claudeMcp: { servers: ['github'], allow: ['mcp__github__*'] } }, f.settingsPath), /server-wide/);
  assert.throws(() => validateV2Receipt({ ...raw, claudeMcp: { servers: ['github'], allow: [], extra: 1 } }, f.settingsPath), /unsupported keys/);
  const withoutSelection = { ...raw };
  delete withoutSelection.claudeMcp;
  assert.doesNotThrow(() => validateV2Receipt(withoutSelection, f.settingsPath), 'claudeMcp is optional on version 3');
});

test('version 3 and claudeMcp are accepted only for Claude Code: a version 3 receipt with another host or no host is rejected', async t => {
  const f = fixture(t);
  assert.equal(await f.install({ servers: 'github', allow: 'mcp__github__get_*' }), 0);
  const raw = JSON.parse(readFileSync(f.headPath(), 'utf8')) as Record<string, unknown>;
  assert.throws(() => validateV2Receipt({ ...raw, host: 'opencode' }, f.settingsPath), /valid only for Claude Code receipts/);
  const withoutHost = { ...raw };
  delete withoutHost.host;
  assert.throws(() => validateV2Receipt(withoutHost, f.settingsPath), /valid only for Claude Code receipts/);
});

test('a version 2 receipt written before #279 still loads and is read as a lineage receipt', async t => {
  const f = fixture(t);
  assert.equal(await f.install({ servers: '', allow: '' }), 0);
  const raw = JSON.parse(readFileSync(f.headPath(), 'utf8')) as Record<string, unknown>;
  delete raw.claudeMcp;
  delete raw.claudeSettings;
  raw.version = 2;
  writeFileSync(f.headPath(), JSON.stringify(raw, null, 2) + '\n');
  const loaded = readReceiptDocument(f.headPath(), f.settingsPath);
  assert.equal(loaded.version, 2);
  assert.equal(f.head().receipt.version, 2);
});

test('a version 3 successor may extend a version 2 predecessor, and its selection is then recorded', async t => {
  const f = fixture(t);
  assert.equal(await f.install({ servers: '', allow: '' }), 0);
  const raw = JSON.parse(readFileSync(f.headPath(), 'utf8')) as Record<string, unknown>;
  delete raw.claudeMcp;
  delete raw.claudeSettings;
  raw.version = 2;
  writeFileSync(f.headPath(), JSON.stringify(raw, null, 2) + '\n');
  const predecessor = f.head();
  assert.equal(predecessor.receipt.version, 2);

  assert.equal(await f.install({ servers: 'github', allow: 'mcp__github__get_*' }), 0);
  const chain = discoverReceiptChain(f.recovery, f.settingsPath, 'claude-code');
  assert.equal(chain.entries.length, 2);
  const next = chain.head!.receipt as { version: number; predecessor: { identity: string } | null; claudeMcp?: unknown };
  assert.equal(next.version, 3);
  assert.equal(next.predecessor?.identity, predecessor.identity);
  assert.deepEqual(next.claudeMcp, { servers: ['github'], allow: ['mcp__github__get_*'] });
});

test('a version 2 successor of a version 3 receipt is refused as a regression rather than read as a v2 head', async t => {
  const f = fixture(t);
  assert.equal(await f.install({ servers: '', allow: '' }), 0);
  assert.equal(await f.install({ servers: 'github', allow: 'mcp__github__get_*' }), 0);
  const raw = JSON.parse(readFileSync(f.headPath(), 'utf8')) as Record<string, unknown>;
  raw.version = 2;
  delete raw.claudeMcp;
  delete raw.claudeSettings;
  writeFileSync(f.headPath(), JSON.stringify(raw, null, 2) + '\n');
  assert.throws(() => discoverReceiptChain(f.recovery, f.settingsPath, 'claude-code'), /regressed from 3 to 2/);
});

test('other hosts see an active version 3 Claude Code receipt as a foreign owner of its managed settings file', async t => {
  const f = fixture(t);
  assert.equal(await f.install({ servers: 'github', allow: 'mcp__github__get_*' }), 0);
  assert.throws(() => assertNoForeignManagedFileClaims(f.recovery, 'antigravity', [f.settingsPath]), /another host's active receipt ownership/);
});

test('an unedited version 3 install is restorable, and its restore removes the files the install created', async t => {
  const f = fixture(t);
  assert.equal(await f.install({ servers: 'github', allow: 'mcp__github__get_*' }), 0);
  const receipt = readReceiptForRestore(f.headPath(), f.settingsPath);
  assert.equal(receipt.version, 3);
  const backupParent = join(f.root, 'backups');
  mkdirSync(backupParent);
  const conflicts = planV2Restore(receipt as Parameters<typeof planV2Restore>[0], readFileSync(f.settingsPath, 'utf8')).conflicts;
  assert.deepEqual(conflicts, [], 'an unedited install is restorable');
  const prepared = prepareManagedFilePlan(receipt as Parameters<typeof prepareManagedFilePlan>[0], backupParent);
  applyManagedFilePlan(receipt as Parameters<typeof applyManagedFilePlan>[0], backupParent, prepared);
  assert.equal(existsSync(join(f.project, '.claude', 'agents', 'lead.md')), false, 'an absent prior file is removed');
});

test('managed restore distinguishes a prior absent file (removed) from a prior zero-byte file (restored as empty)', () => {
  const root = makeTempRoot('claude-mcp-zero-');
  try {
    const zeroByte = join(root, 'settings.json'), created = join(root, 'agents', 'lead.md');
    mkdirSync(join(root, 'agents'));
    writeFileSync(zeroByte, '{"agent":"lead"}\n');
    writeFileSync(created, 'lead\n');
    const digest = (text: string) => createHash('sha256').update(text).digest('hex');
    const receipt = {
      version: 3 as const, id: '11111111-2222-4333-8444-555555555555', target: zeroByte, complete: true, status: 'complete' as const,
      provenance: 'installer' as const, host: 'claude-code' as const, predecessor: null, changes: [], createdContainers: [], permissions: [],
      managedFiles: [
        { path: zeroByte, kind: 'config' as const, before: { content: '', digest: digest('') }, after: { content: '{"agent":"lead"}\n', digest: digest('{"agent":"lead"}\n') } },
        { path: created, kind: 'rules' as const, before: { absent: true as const }, after: { content: 'lead\n', digest: digest('lead\n') } },
      ],
      claudeMcp: { servers: [], allow: [] },
    };
    const validated = validateV2Receipt(receipt, zeroByte);
    const backupParent = join(root, 'backups');
    mkdirSync(backupParent);
    applyManagedFilePlan(validated, backupParent, prepareManagedFilePlan(validated, backupParent));
    assert.equal(readFileSync(zeroByte, 'utf8'), '', 'a present zero-byte prior file is restored as empty, not removed');
    assert.equal(existsSync(created), false, 'an absent prior file is removed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a user edit to settings.json after install is kept and only the harness entries are removed (#295)', async t => {
  const f = fixture(t);
  assert.equal(await f.install({ servers: 'github', allow: 'mcp__github__get_*' }), 0);
  const receipt = readReceiptForRestore(f.headPath(), f.settingsPath);
  const edited = readFileSync(f.settingsPath, 'utf8').replace('"agent": "lead"', '"agent": "lead",\n  "editorHint": true');
  writeFileSync(f.settingsPath, edited);
  const restore = planV2Restore(receipt as Parameters<typeof planV2Restore>[0], edited);
  assert.deepEqual(restore.conflicts, [], restore.conflicts.join('\n'));
  assert.ok(restore.actions.some(action => /settings\.json: remove harness entries; keep your edits/.test(action)), restore.actions.join('\n'));
  const backupParent = join(f.root, 'backups');
  mkdirSync(backupParent);
  applyManagedFilePlan(receipt as Parameters<typeof applyManagedFilePlan>[0], backupParent, prepareManagedFilePlan(receipt as Parameters<typeof prepareManagedFilePlan>[0], backupParent));
  const kept = JSON.parse(readFileSync(f.settingsPath, 'utf8')) as Record<string, unknown>;
  assert.deepEqual(kept, { editorHint: true }, 'the user edit survives and every harness entry is gone');
});

const digestOf = (text: string) => createHash('sha256').update(text).digest('hex');

test('claudeSettings is accepted only on version 3 Claude Code receipts, and its lists are validated (#295)', async t => {
  const f = fixture(t);
  assert.equal(await f.install({ servers: 'github', allow: 'mcp__github__get_*' }), 0);
  const raw = JSON.parse(readFileSync(f.headPath(), 'utf8')) as Record<string, any>;
  assert.ok(raw.claudeSettings, 'the install records claudeSettings');
  const v2: Record<string, any> = { ...raw, version: 2 };
  delete v2.claudeMcp;
  assert.throws(() => validateV2Receipt(v2, f.settingsPath), /claudeSettings is valid only in receipt version 3/);
  assert.throws(() => validateV2Receipt({ ...raw, host: 'opencode' }, f.settingsPath), /valid only for Claude Code receipts/);
  const owned = raw.claudeSettings.owned;
  assert.throws(() => validateV2Receipt({ ...raw, claudeSettings: { ...raw.claudeSettings, owned: { ...owned, deny: [owned.deny[0], owned.deny[0]] } } }, f.settingsPath), /Invalid claudeSettings owned rule list/);
  assert.throws(() => validateV2Receipt({ ...raw, claudeSettings: { ...raw.claudeSettings, owned: { ...owned, ask: [1] } } }, f.settingsPath), /Invalid claudeSettings owned rule list/);
  assert.throws(() => validateV2Receipt({ ...raw, claudeSettings: { ...raw.claudeSettings, createdKeys: ['model'] } }, f.settingsPath), /Invalid claudeSettings created keys/);
  const settingsEntry = (raw.managedFiles as Array<Record<string, any>>).find(entry => entry.kind === 'config')!;
  const withBefore = (content: string) => ({ ...raw, managedFiles: (raw.managedFiles as Array<Record<string, any>>).map(entry => entry === settingsEntry ? { ...entry, before: { content, digest: digestOf(content) } } : entry) });
  assert.throws(() => validateV2Receipt(withBefore('{"permissions":{"allow":["mcp__github__get_*"]}}\n'), f.settingsPath), /owns a pre-existing settings rule/, 'an owned rule may not appear in the prior settings');
  const afterWithout = '{\n  "agent": "lead"\n}\n';
  const missing = { ...raw, managedFiles: (raw.managedFiles as Array<Record<string, any>>).map(entry => entry === settingsEntry ? { ...entry, after: { content: afterWithout, digest: digestOf(afterWithout) } } : entry) };
  assert.throws(() => validateV2Receipt(missing, f.settingsPath), /owns a rule missing from the installed settings/, 'an owned rule must be in the recorded installed settings');
});

test('lineage refuses a successor that drops claudeSettings or changes its agent baseline (#295)', async t => {
  const f = fixture(t);
  assert.equal(await f.install({ servers: '', allow: '' }), 0);
  assert.equal(await f.install({ servers: 'github', allow: 'mcp__github__get_*' }), 0);
  // Capture the head path before tampering: f.headPath() re-runs discovery, which throws while a tampered head is on disk.
  const headFile = f.headPath();
  const raw = JSON.parse(readFileSync(headFile, 'utf8')) as Record<string, unknown>;
  const dropped = { ...raw };
  delete dropped.claudeSettings;
  writeFileSync(headFile, JSON.stringify(dropped, null, 2) + '\n');
  assert.throws(() => discoverReceiptChain(f.recovery, f.settingsPath, 'claude-code'), /Successor lost claudeSettings evidence/);
  writeFileSync(headFile, JSON.stringify(raw, null, 2) + '\n');
  const changed = { ...raw, claudeSettings: { ...(raw.claudeSettings as Record<string, unknown>), agentBefore: { value: 'lead' } } };
  writeFileSync(headFile, JSON.stringify(changed, null, 2) + '\n');
  assert.throws(() => discoverReceiptChain(f.recovery, f.settingsPath, 'claude-code'), /agent baseline/);
  writeFileSync(headFile, JSON.stringify(raw, null, 2) + '\n');
  assert.equal(discoverReceiptChain(f.recovery, f.settingsPath, 'claude-code').entries.length, 2);
});
