import assert from 'node:assert/strict';
import test from 'node:test';
import { claudeSettingsAsk, claudeSettingsDeny, mergeClaudeSettingsWithOwnership } from '../src/claude-code-compiler.ts';
import { planClaudeSettingsRestore, validateClaudeSettingsOwnership, type ClaudeSettingsOwnership, type SettingsEvidenceState } from '../src/claude-settings-ownership.ts';

const selection = { servers: [], allow: [] };
const file = (before: SettingsEvidenceState) => ({ path: '/project/.claude/settings.json', before });
const absent = { absent: true as const };
const content = (text: string): SettingsEvidenceState => ({ content: text });

/** Installs over `before` (fresh, no prior evidence) and returns the merged text and recorded ownership. */
function install(before: string | undefined) {
  return mergeClaudeSettingsWithOwnership(before, selection);
}

test('owned entries are removed on uninstall and pre-existing entries are kept; the exact prior bytes are restored', () => {
  const before = '{\n  "permissions": {\n    "deny": ["Bash(rm -rf *)"]\n  }\n}\n';
  const merged = install(before);
  assert.ok(merged.ownership.owned.deny.every(rule => rule !== 'Bash(rm -rf *)'), 'a pre-existing rule is never claimed');
  assert.ok(merged.ownership.owned.deny.includes(claudeSettingsDeny[0]!), 'a rule the merge added is owned');
  const restore = planClaudeSettingsRestore(merged.ownership, file(content(before)), Buffer.from(merged.text, 'utf8'));
  assert.equal(restore.kind, 'write');
  if (restore.kind !== 'write') return;
  assert.equal(restore.keepsEdits, false);
  assert.equal(restore.next?.toString('utf8'), before, 'the result equals the prior settings, so the prior bytes are written');
});

test('agent: an absent agent is owned and removed, while an agent already set to lead is never owned', () => {
  const fresh = install(undefined);
  assert.deepEqual(fresh.ownership.agentBefore, { absent: true });
  const existing = '{\n  "agent": "lead"\n}\n';
  const kept = install(existing);
  assert.deepEqual(kept.ownership.agentBefore, { value: 'lead' });
  const restore = planClaudeSettingsRestore(kept.ownership, file(content(existing)), Buffer.from(kept.text, 'utf8'));
  assert.equal(restore.kind, 'write');
  if (restore.kind === 'write') assert.equal(restore.next?.toString('utf8'), existing, 'the pre-existing agent survives');
});

test('an owned agent the user changed is kept and reported', () => {
  const merged = install(undefined);
  const changed = merged.text.replace('"agent": "lead"', '"agent": "reviewer"');
  const restore = planClaudeSettingsRestore(merged.ownership, file(absent), Buffer.from(changed, 'utf8'));
  assert.equal(restore.kind, 'write');
  if (restore.kind !== 'write') return;
  assert.equal(JSON.parse(restore.next!.toString('utf8')).agent, 'reviewer');
  assert.ok(restore.actions.some(action => /kept agent "reviewer"/.test(action)), restore.actions.join('\n'));
});

test('an owned rule the user already removed is not a conflict', () => {
  const merged = install(undefined);
  const parsed = JSON.parse(merged.text) as { permissions: { deny: string[] } };
  parsed.permissions.deny = parsed.permissions.deny.slice(1);
  const restore = planClaudeSettingsRestore(merged.ownership, file(absent), Buffer.from(JSON.stringify(parsed, null, 2), 'utf8'));
  assert.notEqual(restore.kind, 'conflict');
});

test('a further exact copy of an owned rule is kept and reported; one occurrence is removed', () => {
  const merged = install(undefined);
  const parsed = JSON.parse(merged.text) as { permissions: { deny: string[] } };
  parsed.permissions.deny.push(claudeSettingsDeny[0]!);
  const restore = planClaudeSettingsRestore(merged.ownership, file(absent), Buffer.from(JSON.stringify(parsed, null, 2), 'utf8'));
  assert.equal(restore.kind, 'write');
  if (restore.kind !== 'write') return;
  const remaining = JSON.parse(restore.next!.toString('utf8')) as { permissions?: { deny?: string[] } };
  assert.deepEqual(remaining.permissions?.deny, [claudeSettingsDeny[0]], 'one copy remains');
  assert.ok(restore.actions.some(action => /kept a further copy/.test(action)), restore.actions.join('\n'));
});

test('a modified owned string is kept, because only exact strings are removed', () => {
  const merged = install(undefined);
  const parsed = JSON.parse(merged.text) as { permissions: { ask: string[] } };
  parsed.permissions.ask[0] = 'Read(./changed)';
  const restore = planClaudeSettingsRestore(merged.ownership, file(absent), Buffer.from(JSON.stringify(parsed, null, 2), 'utf8'));
  assert.equal(restore.kind, 'write');
  if (restore.kind === 'write') assert.ok(JSON.parse(restore.next!.toString('utf8')).permissions.ask.includes('Read(./changed)'));
});

test('created keys are removed only when empty, and a created file that ends up empty is removed', () => {
  const merged = install(undefined);
  assert.ok(merged.ownership.createdKeys.includes('permissions'));
  const restore = planClaudeSettingsRestore(merged.ownership, file(absent), Buffer.from(merged.text, 'utf8'));
  assert.deepEqual(restore.kind === 'write' ? restore.next : 'not-write', undefined, 'an absent prior file with nothing left is removed');
});

test('a zero-byte prior file is restored as zero bytes, distinct from an absent prior file', () => {
  const merged = install('');
  const restore = planClaudeSettingsRestore(merged.ownership, file(content('')), Buffer.from(merged.text, 'utf8'));
  assert.equal(restore.kind, 'write');
  if (restore.kind !== 'write') return;
  assert.ok(restore.next !== undefined, 'a present zero-byte prior file is not removed');
  assert.equal(restore.next!.length, 0);
});

test('a missing settings file is a no-op when the prior file was absent and a conflict when it existed', () => {
  const merged = install(undefined);
  assert.equal(planClaudeSettingsRestore(merged.ownership, file(absent), undefined).kind, 'noop');
  assert.equal(planClaudeSettingsRestore(merged.ownership, file(content('{}\n')), undefined).kind, 'conflict');
});

test('invalid JSON, a non-object root, a non-object permissions, and a non-array owned category are conflicts', () => {
  const merged = install(undefined);
  const cases: Array<[string, string]> = [
    ['invalid JSON', '{ "permissions": '],
    ['non-object root', '[]'],
    ['non-object permissions', '{"permissions": []}'],
    ['non-array owned category', '{"permissions": {"deny": "Bash(x)"}}'],
  ];
  for (const [name, text] of cases) {
    const restore = planClaudeSettingsRestore(merged.ownership, file(absent), Buffer.from(text, 'utf8'));
    assert.equal(restore.kind, 'conflict', name);
  }
});

test('user formatting and CRLF line endings are kept when harness entries are removed', () => {
  const ownership: ClaudeSettingsOwnership = { agentBefore: absent, owned: { deny: ['Bash(gh pr merge)'], ask: [], allow: [] }, createdKeys: ['permissions', 'permissions.deny'] };
  const current = '{\r\n  "theme": "dark",\r\n  "agent": "lead",\r\n  "permissions": {\r\n    "deny": ["Bash(gh pr merge)"]\r\n  }\r\n}\r\n';
  const restore = planClaudeSettingsRestore(ownership, file(absent), Buffer.from(current, 'utf8'));
  assert.equal(restore.kind, 'write');
  if (restore.kind !== 'write') return;
  assert.deepEqual(JSON.parse(restore.next!.toString('utf8')), { theme: 'dark' });
  assert.equal(restore.keepsEdits, true);
  assert.ok(restore.next!.toString('utf8').includes('\r\n'), 'CRLF is kept');
});

test('a migrated receipt keeps user additions unattributed and claims only what the first install added', () => {
  const baseline = '{\n  "model": "sonnet"\n}\n';
  const firstInstalled = mergeClaudeSettingsWithOwnership(baseline, selection).text;
  const current = JSON.parse(firstInstalled) as { permissions: { allow?: string[]; deny: string[] } };
  current.permissions.allow = ['Read(./notes/**)'];
  const migrated = mergeClaudeSettingsWithOwnership(JSON.stringify(current), selection, { kind: 'migrate', baseline, firstInstalled });
  assert.ok(migrated.ownership.owned.deny.includes(claudeSettingsDeny[0]!), 'an installed rule is attributed');
  assert.ok(migrated.notAttributed.includes('permissions.allow: Read(./notes/**)'), migrated.notAttributed.join('\n'));
  assert.ok(!migrated.ownership.owned.allow.includes('Read(./notes/**)'));
  assert.ok(claudeSettingsAsk.every(rule => migrated.ownership.owned.ask.includes(rule)), 'every installed ask rule is attributed');
});

test('a retired owned rule is listed and removed by the next merge; a hand-added rule under the same prefix is kept', () => {
  const first = mergeClaudeSettingsWithOwnership(undefined, { servers: ['github'], allow: ['mcp__github__get_*'] });
  const edited = JSON.parse(first.text) as { permissions: { allow: string[] } };
  edited.permissions.allow.push('mcp__github__hand_added');
  const next = mergeClaudeSettingsWithOwnership(JSON.stringify(edited), selection, { kind: 'receipt', baseline: undefined, ownership: first.ownership });
  assert.deepEqual(next.retired, ['permissions.allow: mcp__github__get_*']);
  assert.deepEqual(JSON.parse(next.text).permissions.allow, ['mcp__github__hand_added']);
});

test('an owned rule the user deleted is added back by the next merge and stays owned', () => {
  const first = mergeClaudeSettingsWithOwnership(undefined, selection);
  const edited = JSON.parse(first.text) as { permissions: { deny: string[] } };
  edited.permissions.deny = edited.permissions.deny.slice(1);
  const next = mergeClaudeSettingsWithOwnership(JSON.stringify(edited), selection, { kind: 'receipt', baseline: undefined, ownership: first.ownership });
  assert.ok(next.ownership.owned.deny.includes(claudeSettingsDeny[0]!));
  assert.ok(JSON.parse(next.text).permissions.deny.includes(claudeSettingsDeny[0]));
});

const githubAllow = { servers: ['github'], allow: ['mcp__github__get_*'] };

test('tidy: repeated and padded copies of an owned allow rule collapse to one clean copy; the user rule under the same prefix is kept', () => {
  const first = mergeClaudeSettingsWithOwnership(undefined, githubAllow);
  const edited = JSON.parse(first.text) as { permissions: { allow: string[] } };
  edited.permissions.allow = ['  mcp__github__get_*  ', 'mcp__github__get_*', 'mcp__github__get_issue'];
  const next = mergeClaudeSettingsWithOwnership(JSON.stringify(edited), githubAllow, { kind: 'receipt', baseline: undefined, ownership: first.ownership });
  assert.deepEqual(JSON.parse(next.text).permissions.allow, ['mcp__github__get_*', 'mcp__github__get_issue']);
  assert.deepEqual(next.ownership.owned.allow, ['mcp__github__get_*'], 'the clean copy stays owned');
  assert.deepEqual(next.retired, []);
  assert.equal(next.tidied.length, 1, next.tidied.join('\n'));
  assert.match(next.tidied[0]!, /^permissions\.allow: mcp__github__get_\* \(tidied from /);
  const restore = planClaudeSettingsRestore(next.ownership, file(absent), Buffer.from(next.text, 'utf8'));
  assert.equal(restore.kind, 'write');
  if (restore.kind === 'write') assert.deepEqual(JSON.parse(restore.next!.toString('utf8')).permissions.allow, ['mcp__github__get_issue']);
});

for (const pre of ['mcp__github__get_*', '  mcp__github__get_*  ']) {
  test(`tidy: a pre-existing allow rule (${JSON.stringify(pre)}) is never claimed; the rule is in canonical form afterwards`, () => {
    const before = JSON.stringify({ permissions: { allow: [pre] } }, null, 2) + '\n';
    const merged = mergeClaudeSettingsWithOwnership(before, githubAllow);
    assert.deepEqual(merged.ownership.owned.allow, [], 'the user already had this rule');
    assert.deepEqual(JSON.parse(merged.text).permissions.allow, ['mcp__github__get_*'], 'the rule is written in canonical form');
    assert.equal(validateClaudeSettingsOwnership(merged.ownership, content(before), content(merged.text)).owned.allow.length, 0);
    const forged = { ...merged.ownership, owned: { deny: merged.ownership.owned.deny, ask: merged.ownership.owned.ask, allow: ['mcp__github__get_*'] } };
    assert.throws(() => validateClaudeSettingsOwnership(forged, content(before), content(merged.text)), /pre-existing/);
    const restore = planClaudeSettingsRestore(merged.ownership, file(content(before)), Buffer.from(merged.text, 'utf8'));
    assert.equal(restore.kind, 'write');
    if (restore.kind === 'write') assert.deepEqual(JSON.parse(restore.next!.toString('utf8')).permissions.allow, ['mcp__github__get_*'], 'uninstall keeps the normalized rule because it was never claimed');
  });
}

test('tidy: a repeated pre-existing copy of a desired allow rule is tidied to one copy and is not claimed', () => {
  const before = '{\n  "permissions": {\n    "allow": ["mcp__github__get_*", "mcp__github__get_*"]\n  }\n}\n';
  const merged = mergeClaudeSettingsWithOwnership(before, githubAllow);
  assert.deepEqual(JSON.parse(merged.text).permissions.allow, ['mcp__github__get_*']);
  assert.deepEqual(merged.ownership.owned.allow, []);
  assert.equal(merged.tidied.length, 1, merged.tidied.join('\n'));
});

test('tidy: a retired owned allow rule loses its padded and repeated copies, each named in the preview; a hand-added rule under the same prefix is kept', () => {
  const first = mergeClaudeSettingsWithOwnership(undefined, githubAllow);
  const edited = JSON.parse(first.text) as { permissions: { allow: string[] } };
  edited.permissions.allow = ['mcp__github__get_*', '  mcp__github__get_*  ', 'mcp__github__hand_added'];
  const next = mergeClaudeSettingsWithOwnership(JSON.stringify(edited), selection, { kind: 'receipt', baseline: undefined, ownership: first.ownership });
  assert.deepEqual(JSON.parse(next.text).permissions.allow, ['mcp__github__hand_added']);
  assert.deepEqual(next.retired, [
    'permissions.allow: mcp__github__get_*',
    'permissions.allow: mcp__github__get_* (copy written as "  mcp__github__get_*  ")',
  ]);
  assert.deepEqual(next.ownership.owned.allow, []);
  assert.deepEqual(next.tidied, []);
});

const priorWithUserRules = '{\n  "model": "sonnet",\n  "permissions": {\n    "deny": ["Bash(user one)", "Bash(user two)"]\n  }\n}\n';
/** Reverses the key order of every object, at every depth; array order is kept. */
const reverseKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverseKeys(item)]));
  return value;
};

test('F1: settings that differ from the prior state only in key order or layout restore the exact prior bytes', () => {
  const merged = install(priorWithUserRules);
  assert.ok(merged.ownership.owned.deny.length > 0, 'the install added deny rules');
  const reordered = JSON.stringify(reverseKeys(JSON.parse(merged.text)), null, 4) + '\n';
  const restore = planClaudeSettingsRestore(merged.ownership, file(content(priorWithUserRules)), Buffer.from(reordered, 'utf8'));
  assert.equal(restore.kind, 'write');
  if (restore.kind !== 'write') return;
  assert.equal(restore.keepsEdits, false, 'key order alone is not a user edit');
  assert.equal(restore.next?.toString('utf8'), priorWithUserRules, 'the exact prior bytes are written');
});

test('F1: reordered user rules inside a permissions list are kept as the user\'s edit; the swapped order is preserved and harness rules are removed', () => {
  const merged = install(priorWithUserRules);
  assert.ok(merged.ownership.owned.deny.length > 0, 'the install added deny rules');
  const parsed = JSON.parse(merged.text) as { permissions: { deny: string[] } };
  parsed.permissions.deny = [...parsed.permissions.deny].reverse();
  const restore = planClaudeSettingsRestore(merged.ownership, file(content(priorWithUserRules)), Buffer.from(JSON.stringify(parsed, null, 2) + '\n', 'utf8'));
  assert.equal(restore.kind, 'write');
  if (restore.kind !== 'write') return;
  assert.equal(restore.keepsEdits, true, 'a reordered list is an edit');
  const kept = JSON.parse(restore.next!.toString('utf8')) as { model: string; permissions: { deny: string[] } };
  assert.deepEqual(kept, { model: 'sonnet', permissions: { deny: ['Bash(user two)', 'Bash(user one)'] } });
  for (const rule of merged.ownership.owned.deny) assert.ok(!kept.permissions.deny.includes(rule), `${rule} is removed`);
});
