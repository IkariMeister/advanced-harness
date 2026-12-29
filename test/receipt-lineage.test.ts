import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync, unlinkSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempRoot } from './temp-directory.ts';
import { createSuccessorReceipt, discoverReceiptChain, finalizeSuccessor, readReceiptForRestore, receiptReconciliationOptions, recoverFailedSuccessor, revalidatePendingSuccessor, writePendingSuccessor, planV2Restore, prepareManagedFilePlan, applyManagedFilePlan, type V2Receipt } from '../src/receipt-lineage.ts';
import { adoptExisting, createReceipt, planUninstall, readInstallationReceipt, writeAdoptionReceipt, writeInstallationReceipt } from '../src/installation-receipt.ts';
import { reconcilePermissions, type PermissionRule, type ReconciliationResult } from '../src/permission-reconciliation.ts';
import { loadNativeDefinitions, nativeRoles, parseConfiguration, updateNativeConfiguration, type NativeRole } from '../src/native-installer.ts';
import { updateConnectionConfig } from '../src/integration-setup.ts';
import { runUninstallFlow } from '../src/uninstall-cli-flow.ts';

function fixture(t: test.TestContext) {
  const directory = makeTempRoot('harness-lineage-');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, target: join(directory, 'opencode.jsonc') };
}
const rule = (resource: string): PermissionRule => ({ action: 'shell', resource, effect: 'ask' });
const config = (rules: PermissionRule[], system = 'managed') => JSON.stringify({ agents: { lead: { system, permissions: rules } } });

test('two finalized successors retain original baseline, shared sources and active-head restore', async t => {
  const { directory, target } = fixture(t);
  const a = rule('a'), b = rule('b'), user = rule('user');
  const firstPlan = reconcilePermissions({ existing: [], desired: [{ rule: a, sources: ['native:lead'] }] });
  const initial = discoverReceiptChain(directory, target);
  const first = createSuccessorReceipt(initial, undefined, config([a]), { lead: firstPlan });
  const pending = writePendingSuccessor(initial, first);
  assert.throws(() => discoverReceiptChain(directory, target), /Pending/);
  assert.throws(() => planUninstall(readInstallationReceipt(pending.path, target, true), config([a])), /Pending receipt/);
  writeFileSync(target, config([a])); finalizeSuccessor(pending, config([a]));
  const snapshot = discoverReceiptChain(directory, target);
  const options = receiptReconciliationOptions(snapshot);
  const secondPlan = reconcilePermissions({ existing: [a], desired: [{ rule: a, sources: ['integration:github'] }, { rule: b, sources: ['integration:github'] }], ...options.permissions!.lead });
  const second = createSuccessorReceipt(snapshot, config([a]), config([a, b], 'updated'), { lead: secondPlan });
  assert.deepEqual(second.changes.find(c => c.path.at(-1) === 'system')?.before, { absent: true });
  const next = writePendingSuccessor(snapshot, second);
  writeFileSync(target, config([a, b], 'updated')); finalizeSuccessor(next, config([a, b], 'updated'));
  assert.throws(() => readInstallationReceipt(pending.path, target), /Superseded/);
  assert.throws(() => readInstallationReceipt(pending.path, target, true), /Superseded/);
  const activeReceipt = readInstallationReceipt(next.path, target);
  let saved: string | undefined;
  const cancelledStatus = await runUninstallFlow({ receipt: activeReceipt, current: config([a, b, user], 'updated'), confirm: async () => 'cancel', output: () => {}, error: message => assert.fail(message), save: updated => { saved = updated; } });
  assert.equal(cancelledStatus, 0);
  assert.equal(saved, undefined);
  let errorMsg = '';
  const conflictStatus = await runUninstallFlow({ receipt: activeReceipt, current: config([a, a, b], 'updated'), confirm: async () => assert.fail('should not confirm on conflict'), output: () => {}, error: message => { errorMsg = message; }, save: () => assert.fail('should not save on conflict') });
  assert.equal(conflictStatus, 1);
  assert.match(errorMsg, /Uninstall blocked by concurrent edits/);
  const status = await runUninstallFlow({ receipt: activeReceipt, current: config([a, b, user], 'updated'), confirm: async () => 'uninstall', output: () => {}, error: message => assert.fail(message), save: updated => { saved = updated; } });
  assert.equal(status, 0);
  assert.deepEqual(JSON.parse(saved!), { agents: { lead: { permissions: [user] } } });
});

test('a relocated misordered * * deny keeps the unowned default out of the owned set and restores it unowned', async t => {
  const { directory, target } = fixture(t);
  const readAllow: PermissionRule = { action: 'read', resource: '*', effect: 'allow' };
  const deny: PermissionRule = { action: '*', resource: '*', effect: 'deny' };
  const before = config([readAllow, deny]);
  const initial = discoverReceiptChain(directory, target);
  const firstPlan: ReconciliationResult = {
    rules: [readAllow, deny],
    provenance: [{ rule: deny, sources: ['native:lead'] }],
    preview: { additions: [], removals: [], retainedObsolete: [], order: [readAllow, deny], conflicts: [] },
  };
  const pending = writePendingSuccessor(initial, createSuccessorReceipt(initial, undefined, before, { lead: firstPlan }));
  writeFileSync(target, before); finalizeSuccessor(pending, before);

  // Relocating the deny ahead of the unowned default is a successor that changes order, not ownership.
  const snapshot = discoverReceiptChain(directory, target);
  const options = receiptReconciliationOptions(snapshot);
  const plan = reconcilePermissions({
    existing: [readAllow, deny],
    desired: [{ rule: deny, sources: ['native:lead'] }, { rule: readAllow, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
    ...options.permissions!.lead,
  });
  assert.deepEqual(plan.preview.conflicts, []);
  assert.deepEqual(plan.rules, [deny, readAllow]);
  assert.deepEqual(plan.preview.nowLive, [readAllow]);
  const after = config([deny, readAllow]);
  const next = writePendingSuccessor(snapshot, createSuccessorReceipt(snapshot, before, after, { lead: plan }));
  writeFileSync(target, after); finalizeSuccessor(next, after);

  // The successor validates, and only the deny is owned.
  const head = readInstallationReceipt(next.path, target);
  assert.equal(head.version, 2);
  const leadEvidence = head.version === 2 ? head.permissions.find(p => p.path[1] === 'lead') : undefined;
  assert.deepEqual(leadEvidence?.owned, [{ rule: deny, sources: ['native:lead'] }]);

  // Uninstall removes the owned deny and gives back the unowned default.
  const restore = planUninstall(head, after);
  assert.deepEqual(restore.conflicts, []);
  assert.deepEqual((parseConfiguration(restore.updated, target).agents as Record<string, { permissions?: PermissionRule[] }>).lead!.permissions, [readAllow]);
});

test('a superseded copy of a non-Claude receipt is not refused by the Claude Code superseded-copy check (#295 Minor 2)', async t => {
  const { directory, target } = fixture(t);
  const initial = discoverReceiptChain(directory, target);
  const first = createSuccessorReceipt(initial, undefined, '{"model":"p/m"}', {});
  const firstPending = writePendingSuccessor(initial, first);
  writeFileSync(target, '{"model":"p/m"}'); finalizeSuccessor(firstPending, '{"model":"p/m"}');
  const snapshot = discoverReceiptChain(directory, target);
  const second = createSuccessorReceipt(snapshot, '{"model":"p/m"}', '{"model":"p/x"}', {});
  const secondPending = writePendingSuccessor(snapshot, second);
  writeFileSync(target, '{"model":"p/x"}'); finalizeSuccessor(secondPending, '{"model":"p/x"}');
  // The copy (`first`) is superseded by `second` in the recovery directory, but its host is OpenCode, so it is not refused.
  const copyDirectory = join(directory, 'copy');
  mkdirSync(copyDirectory, { recursive: true });
  const copyPath = join(copyDirectory, basename(firstPending.path));
  writeFileSync(copyPath, readFileSync(firstPending.path));
  const copy = readReceiptForRestore(copyPath, target);
  const errors: string[] = [];
  await runUninstallFlow({ receipt: copy, receiptPath: copyPath, backupParent: directory, current: '{"model":"p/x"}', confirm: async () => 'cancel', output: () => {}, error: message => errors.push(message), save: () => assert.fail('cancel must not save') });
  assert.ok(!errors.some(message => /superseded copy|could not be checked/.test(message)), errors.join('\n'));
});

test('pending finalization failure leaves predecessor unsuperseded and pending evidence intact', t => {
  const { directory, target } = fixture(t);
  const snapshot = discoverReceiptChain(directory, target);
  const receipt = createSuccessorReceipt(snapshot, '{}', '{"model":"p/m"}', {});
  const pending = writePendingSuccessor(snapshot, receipt);
  writeFileSync(target, '{"model":"user/change"}');
  assert.throws(() => finalizeSuccessor(pending, '{"model":"p/m"}'), /Configuration changed/);
  assert.equal(JSON.parse(readFileSync(pending.path, 'utf8')).status, 'pending');
  assert.throws(() => discoverReceiptChain(directory, target), /Pending/);
});

test('legacy arrays remain opaque while new v2 additions receive attributable evidence', t => {
  const { directory, target } = fixture(t);
  const a = rule('legacy'), b = rule('new'), user = rule('user');
  const before = config([], 'original'), installed = config([a]);
  const legacyPath = writeInstallationReceipt(directory, createReceipt(target, before, installed));
  const snapshot = discoverReceiptChain(directory, target);
  const plan = reconcilePermissions({ existing: [a], desired: [{ rule: b, sources: ['integration'] }] });
  const next = createSuccessorReceipt(snapshot, installed, config([a, b]), { lead: plan });
  assert.deepEqual(next.permissions[0]!.owned.map(o => o.rule), [b]);
  const pending = writePendingSuccessor(snapshot, next);
  writeFileSync(target, config([a, b])); finalizeSuccessor(pending, config([a, b]));
  assert.throws(() => readInstallationReceipt(legacyPath, target), /Superseded/);
  const loaded = readInstallationReceipt(pending.path, target);
  assert.deepEqual(JSON.parse(planUninstall(loaded, config([a, b])).updated), JSON.parse(before));
  const edited = config([a, b, user]);
  const conflict = planUninstall(loaded, edited);
  assert.ok(conflict.conflicts.some(c => c.includes('opaque')));
  assert.equal(conflict.updated, edited);
});

test('missing, altered, duplicate and forked receipt evidence fails closed', t => {
  const { directory, target } = fixture(t);
  const oldPath = writeInstallationReceipt(directory, createReceipt(target, '{}', '{"model":"p/old"}'));
  const original = readFileSync(oldPath, 'utf8');
  const snapshot = discoverReceiptChain(directory, target);
  const next = createSuccessorReceipt(snapshot, '{"model":"p/old"}', '{"model":"p/new"}', {});
  const pending = writePendingSuccessor(snapshot, next);
  writeFileSync(target, '{"model":"p/new"}'); finalizeSuccessor(pending, '{"model":"p/new"}');
  writeFileSync(oldPath, original + ' ');
  assert.throws(() => discoverReceiptChain(directory, target), /altered/);
  unlinkSync(oldPath); assert.throws(() => discoverReceiptChain(directory, target), /Missing/);
  writeFileSync(oldPath, original);
  const duplicate = join(directory, 'native-install-copy.json');
  writeFileSync(duplicate, readFileSync(pending.path));
  assert.throws(() => discoverReceiptChain(directory, target), /Duplicate/);
  writeFileSync(duplicate, JSON.stringify({ ...next, id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' }));
  assert.throws(() => discoverReceiptChain(directory, target), /Forked/);
});

test('managed-file receipts preserve and restore arbitrary binary bytes exactly', t => {
  const { directory, target } = fixture(t);
  const managedPath = join(directory, '.agents', 'skills', 'harness-procedure-documentation-impact', 'fixtures', 'sample.bin');
  const before = Buffer.from([0, 255, 192, 128, 13, 10, 1]);
  const after = Buffer.from([255, 0, 254, 128, 10, 0, 255]);
  const encode = (bytes: Buffer) => ({ contentBase64: bytes.toString('base64'), digest: createHash('sha256').update(bytes).digest('hex') });
  const snapshot = discoverReceiptChain(directory, target, 'opencode');
  const receipt = createSuccessorReceipt(snapshot, undefined, '{}', {}, undefined, {
    host: 'opencode',
    managedFiles: [{ path: managedPath, kind: 'skills', before: encode(before), after: encode(after) }],
  });
  const pending = writePendingSuccessor(snapshot, receipt);
  mkdirSync(dirname(managedPath), { recursive: true });
  writeFileSync(managedPath, before);
  writeFileSync(managedPath, after);
  writeFileSync(target, '{}');
  finalizeSuccessor(pending, '{}');
  const loaded = readInstallationReceipt(pending.path, target);
  assert.deepEqual(planUninstall(loaded, '{}').conflicts, []);
  const prepared = prepareManagedFilePlan(loaded as V2Receipt, join(directory, 'backups'));
  const applied = applyManagedFilePlan(loaded as V2Receipt, join(directory, 'backups'), prepared);
  assert.deepEqual(readFileSync(managedPath), before);
  assert.deepEqual(readFileSync(applied.backups[0]!), after);
});

test('receipt inventory is revalidated before pending writes, config save, and restore', t => {
  const { directory, target } = fixture(t);
  const snapshot = discoverReceiptChain(directory, target);
  const receipt = createSuccessorReceipt(snapshot, '{}', '{"model":"p/new"}', {});
  const pending = writePendingSuccessor(snapshot, receipt);
  writeFileSync(pending.path, pending.text + ' ');
  assert.throws(() => revalidatePendingSuccessor(pending), /Pending receipt changed/);
  writeFileSync(pending.path, pending.text);
  writeFileSync(target, '{"model":"p/new"}'); finalizeSuccessor(pending, '{"model":"p/new"}');
  const loaded = readInstallationReceipt(pending.path, target);
  writeFileSync(pending.path, readFileSync(pending.path, 'utf8') + ' ');
  assert.throws(() => planUninstall(loaded, '{"model":"p/new"}'), /evidence changed/);
  assert.throws(() => writePendingSuccessor(snapshot, receipt), /evidence changed/);
});

test('ambiguous managed-rule duplicates and movement prevent any restore', t => {
  const { directory, target } = fixture(t);
  const a = rule('a'), b = rule('b');
  const snapshot = discoverReceiptChain(directory, target);
  const plan = reconcilePermissions({ existing: [], desired: [a, b].map(rule => ({ rule, sources: ['native'] })) });
  const receipt = createSuccessorReceipt(snapshot, '{}', config([a, b]), { lead: plan });
  const pending = writePendingSuccessor(snapshot, receipt);
  writeFileSync(target, config([a, b])); finalizeSuccessor(pending, config([a, b]));
  const loaded = readInstallationReceipt(pending.path, target);
  for (const text of [config([a, a, b]), config([b, a])]) {
    const restore = planUninstall(loaded, text);
    assert.ok(restore.conflicts.length); assert.equal(restore.updated, text);
  }
});

test('real native installation, integration setup, customized upgrade and cumulative restore compose', t => {
  const { directory, target } = fixture(t);
  const definitions = loadNativeDefinitions(fileURLToPath(new URL('../agents/', import.meta.url)));
  const assignments = Object.fromEntries(nativeRoles.map(role => [role, definitions[role].model])) as Record<NativeRole, string>;
  let current = '{"custom":"preserve"}';
  const apply = (operation: (options: ReturnType<typeof receiptReconciliationOptions>) => string) => {
    const snapshot = discoverReceiptChain(directory, target);
    const options = receiptReconciliationOptions(snapshot);
    const plans: Partial<Record<NativeRole, ReconciliationResult>> = {};
    options.onPermissionPlan = (role, plan) => { plans[role] = plan; };
    const after = operation(options);
    const receipt = createSuccessorReceipt(snapshot, current, after, plans);
    const pending = writePendingSuccessor(snapshot, receipt);
    writeFileSync(target, after); finalizeSuccessor(pending, after);
    current = after;
    return pending.path;
  };
  apply(options => updateNativeConfiguration(current, definitions, assignments, false, false, [], options));
  apply(options => updateConnectionConfig(current, [{ path: target, text: current, value: parseConfiguration(current, target) }], [{ name: 'customjira', create: { type: 'remote', url: 'https://example.test/mcp', disabled: true } }], true, options));
  const customized = JSON.parse(current);
  customized.agents.lead.color = 'purple';
  customized.agents.lead.model = { providerID: 'company', model: 'custom', variant: 'low' };
  customized.agents.lead.permissions.push(rule('user command'));
  current = JSON.stringify(customized);
  // Model customizations are preserved during upgrade and intentionally conflict on restore.
  const upgraded = { ...definitions, lead: { ...definitions.lead, system: 'new managed system' } };
  const head = apply(options => updateNativeConfiguration(current, upgraded, assignments, false, false, [], options));
  assert.deepEqual(JSON.parse(current).agents.lead.model, customized.agents.lead.model);
  const loaded = readInstallationReceipt(head, target);
  const blocked = planUninstall(loaded, current);
  assert.ok(blocked.conflicts.includes('agents.lead.model'));
  assert.equal(blocked.updated, current);
  const resolved = JSON.parse(current); resolved.agents.lead.model = definitions.lead.model;
  const restored = planUninstall(loaded, JSON.stringify(resolved));
  assert.deepEqual(restored.conflicts, []);
  const value = JSON.parse(restored.updated);
  assert.deepEqual(value.agents, { lead: { color: 'purple', permissions: [rule('user command')] } });
  assert.equal(value.custom, 'preserve');
  assert.equal(value.mcp.servers.customjira.disabled, true);
});

test('failed-save cleanup never discards changed receipt evidence', t => {
  const { directory, target } = fixture(t);
  const snapshot = discoverReceiptChain(directory, target);
  const receipt = createSuccessorReceipt(snapshot, undefined, '{"model":"p/new"}', {});
  const pending = writePendingSuccessor(snapshot, receipt);
  writeFileSync(pending.path, pending.text + ' ');
  assert.equal(recoverFailedSuccessor(pending, undefined), 'retained');
  writeFileSync(pending.path, pending.text);
  assert.equal(recoverFailedSuccessor(pending, undefined), 'cleared');
  assert.equal(discoverReceiptChain(directory, target).head, undefined);
});

test('v1 adopted baselines extend to v2 without adopting unknown permissions or containers', t => {
  const { directory, target } = fixture(t);
  const original = config([rule('user')], 'before');
  const adopted = config([rule('user')], 'adopted');
  const path = writeAdoptionReceipt(directory, adoptExisting(target, adopted, original, ['agents.lead.system'], [], []));
  const snapshot = discoverReceiptChain(directory, target);
  const next = config([rule('user')], 'new');
  const receipt = createSuccessorReceipt(snapshot, adopted, next, {});
  assert.deepEqual(receipt.createdContainers, []);
  assert.deepEqual(receipt.permissions, []);
  const pending = writePendingSuccessor(snapshot, receipt);
  writeFileSync(target, next); finalizeSuccessor(pending, next);
  assert.throws(() => readInstallationReceipt(path, target), /Superseded/);
  assert.deepEqual(JSON.parse(planUninstall(readInstallationReceipt(pending.path, target), next).updated), JSON.parse(original));
});

test('v2 rule restore preserves BOM, CRLF and unrelated comments', t => {
  const { directory, target } = fixture(t);
  const a = rule('managed');
  const snapshot = discoverReceiptChain(directory, target);
  const after = '\uFEFF{\r\n// user comment\r\n"agents":{"lead":{"permissions":' + JSON.stringify([a]) + '}},\r\n"custom":true\r\n}\r\n';
  const plan = reconcilePermissions({ existing: [], desired: [{ rule: a, sources: ['native:lead'] }] });
  const receipt = createSuccessorReceipt(snapshot, '{"custom":true}', after, { lead: plan });
  const pending = writePendingSuccessor(snapshot, receipt);
  writeFileSync(target, after); finalizeSuccessor(pending, after);
  const restored = planUninstall(readInstallationReceipt(pending.path, target), after);
  assert.deepEqual(restored.conflicts, []);
  assert.ok(restored.updated.startsWith('\uFEFF'));
  assert.match(restored.updated, /user comment/);
  assert.ok(!restored.updated.replaceAll('\r\n', '').includes('\n'));
  assert.deepEqual(parseConfiguration(restored.updated, target), { custom: true });
});

test('unrelated heads, pending overlaps and cyclic references are rejected', t => {
  const { directory, target } = fixture(t);
  writeInstallationReceipt(directory, createReceipt(target, '{}', '{"model":"p/m"}'));
  const other = writeInstallationReceipt(directory, createReceipt(target, '{}', '{"default_agent":"lead"}'));
  assert.throws(() => discoverReceiptChain(directory, target), /unrelated/);
  unlinkSync(other);
  const snapshot = discoverReceiptChain(directory, target);
  const receipt = createSuccessorReceipt(snapshot, '{"model":"p/m"}', '{"model":"p/n"}', {});
  const pending = writePendingSuccessor(snapshot, receipt);
  assert.throws(() => discoverReceiptChain(directory, target), /Pending/);
  writeFileSync(pending.path, JSON.stringify({ ...receipt, predecessor: { file: pending.path.split(/[\\/]/).at(-1), identity: receipt.id, digest: '0'.repeat(64) } }));
  assert.throws(() => discoverReceiptChain(directory, target), /altered|Cyclic/);
});

test('managed receipt restore handles digest-only lineage conservatively and blocks all writes on conflict', async t => {
  const { directory, target } = fixture(t);
  const managed = join(directory, 'managed.md');
  writeFileSync(managed, 'installed');
  const snapshot = discoverReceiptChain(directory, target);
  const receipt = createSuccessorReceipt(snapshot, '{}', '{"model":"p/m"}', {}, undefined, { managedFiles: [
    { path: managed, kind: 'instructions', before: { digest: 'a'.repeat(64) }, after: { content: 'installed' } },
  ] });
  const pending = writePendingSuccessor(snapshot, receipt);
  writeFileSync(target, '{"model":"p/m"}'); finalizeSuccessor(pending, '{"model":"p/m"}');
  const loaded = readInstallationReceipt(pending.path, target);
  const plan = planUninstall(loaded, '{"model":"p/m"}');
  assert.ok(plan.conflicts.some(conflict => conflict.includes('digest-only')));
  let saves = 0;
  const backups = join(directory, 'backups');
  const status = await runUninstallFlow({ receipt: loaded, current: '{"model":"p/m"}', confirm: async () => { assert.fail('conflict must block confirmation'); }, output: () => {}, error: () => {}, save: () => { saves++; }, backupParent: backups });
  assert.equal(status, 1); assert.equal(saves, 0); assert.equal(existsSync(backups), false);
});

test('managed restore distinguishes absent files from empty files and restores legitimate empty prior bytes', t => {
  const { directory, target } = fixture(t);
  const absentBefore = join(directory, 'absent-before.txt');
  const absentAfter = join(directory, 'absent-after.txt');
  const emptyPrior = join(directory, 'empty-prior.txt');
  writeFileSync(absentBefore, '');
  writeFileSync(absentAfter, '');
  writeFileSync(emptyPrior, 'installed');
  const snapshot = discoverReceiptChain(directory, target);
  const receipt = createSuccessorReceipt(snapshot, undefined, '{}', {}, undefined, { managedFiles: [
    { path: absentBefore, kind: 'skills', before: { absent: true }, after: { content: 'installed' } },
    { path: absentAfter, kind: 'skills', before: { content: 'prior' }, after: { absent: true } },
    { path: emptyPrior, kind: 'skills', before: { content: '' }, after: { content: 'installed' } },
  ] });
  const pending = writePendingSuccessor(snapshot, receipt);
  writeFileSync(target, '{}'); finalizeSuccessor(pending, '{}');
  const loaded = readInstallationReceipt(pending.path, target);
  const restore = planV2Restore(loaded as V2Receipt, '{}');
  assert.ok(restore.conflicts.some(conflict => conflict.includes(absentBefore)));
  assert.ok(restore.conflicts.some(conflict => conflict.includes(absentAfter)));
  assert.ok(restore.actions.some(action => action === `${emptyPrior}: restore prior skills`));
  assert.ok(!restore.actions.some(action => action === `${absentAfter}: remove installer-created skills`));

  const validTarget = join(directory, 'empty-opencode.json');
  const validPath = join(directory, 'legitimate-empty.txt'); writeFileSync(validPath, 'installed');
  const validSnapshot = discoverReceiptChain(directory, validTarget);
  const validEmptyReceipt = createSuccessorReceipt(validSnapshot, undefined, '{}', {}, undefined, { managedFiles: [
    { path: validPath, kind: 'skills', before: { content: '' }, after: { content: 'installed' } },
  ] });
  const validPending = writePendingSuccessor(validSnapshot, validEmptyReceipt);
  writeFileSync(validTarget, '{}'); finalizeSuccessor(validPending, '{}');
  const validLoaded = readInstallationReceipt(validPending.path, validTarget);
  const prepared = prepareManagedFilePlan(validLoaded as V2Receipt, directory);
  applyManagedFilePlan(validLoaded as V2Receipt, directory, prepared);
  assert.equal(existsSync(validPath), true);
  assert.equal(readFileSync(validPath).length, 0);
});

test('managed file backup identities distinguish equal basenames and preflight every target before mutation', async t => {
  const { directory, target } = fixture(t);
  const left = join(directory, 'left', 'same.txt'), right = join(directory, 'right', 'same.txt');
  const { mkdirSync } = await import('node:fs'); mkdirSync(join(directory, 'left')); mkdirSync(join(directory, 'right'));
  writeFileSync(left, 'left-installed'); writeFileSync(right, 'right-installed');
  const snapshot = discoverReceiptChain(directory, target);
  const receipt = createSuccessorReceipt(snapshot, '{}', '{"model":"p/m"}', {}, undefined, { managedFiles: [
    { path: left, kind: 'instructions', before: { content: 'left-before' }, after: { content: 'left-installed' } },
    { path: right, kind: 'instructions', before: { content: 'right-before' }, after: { content: 'right-installed' } },
  ] });
  const pending = writePendingSuccessor(snapshot, receipt); writeFileSync(target, '{"model":"p/m"}'); finalizeSuccessor(pending, '{"model":"p/m"}');
  const loaded = readInstallationReceipt(pending.path, target);
  const backups = join(directory, 'backups');
  await runUninstallFlow({ receipt: loaded, current: '{"model":"p/m"}', confirm: async () => 'uninstall', output: () => {}, error: message => assert.fail(message), save: () => {}, backupParent: backups });
  const backupPaths = readdirSync(join(backups, readdirSync(backups)[0]!)).map(name => join(backups, readdirSync(backups)[0]!, name));
  assert.equal(new Set(backupPaths).size, 2); assert.notEqual(backupPaths[0], backupPaths[1]);
});

test('managed restore cancellation has no writes/backups and confirmation-time drift blocks every write', async t => {
  const { directory, target } = fixture(t);
  const file = join(directory, 'managed.md'); writeFileSync(file, 'installed');
  const snapshot = discoverReceiptChain(directory, target);
  const receipt = createSuccessorReceipt(snapshot, undefined, '{"model":"p/m"}', {}, undefined, { managedFiles: [
    { path: file, kind: 'instructions', before: { absent: true }, after: { content: 'installed' } },
  ] });
  const pending = writePendingSuccessor(snapshot, receipt); writeFileSync(target, '{"model":"p/m"}'); finalizeSuccessor(pending, '{"model":"p/m"}');
  const loaded = readInstallationReceipt(pending.path, target), backups = join(directory, 'backups');
  const cancelled = await runUninstallFlow({ receipt: loaded, current: '{"model":"p/m"}', confirm: async () => 'cancel', output: () => {}, error: () => {}, save: () => assert.fail('cancel must not save'), backupParent: backups });
  assert.equal(cancelled, 0); assert.equal(readFileSync(file, 'utf8'), 'installed'); assert.equal(existsSync(backups), false);
  let saves = 0;
  const stale = await runUninstallFlow({ receipt: loaded, current: '{"model":"p/m"}', confirm: async () => { writeFileSync(file, 'user edit'); return 'uninstall'; }, output: () => {}, error: () => {}, save: () => { saves++; }, backupParent: backups });
  assert.equal(stale, 1); assert.equal(saves, 0); assert.equal(readFileSync(file, 'utf8'), 'user edit'); assert.equal(existsSync(backups), false);
});

test('unsafe backup destination is rejected in uninstall preflight before configuration save', async t => {
  const { directory, target } = fixture(t);
  const file = join(directory, 'managed.md'); writeFileSync(file, 'installed');
  const snapshot = discoverReceiptChain(directory, target);
  const receipt = createSuccessorReceipt(snapshot, undefined, '{"model":"p/m"}', {}, undefined, { managedFiles: [
    { path: file, kind: 'instructions', before: { absent: true }, after: { content: 'installed' } },
  ] });
  const pending = writePendingSuccessor(snapshot, receipt); writeFileSync(target, '{"model":"p/m"}'); finalizeSuccessor(pending, '{"model":"p/m"}');
  const loaded = readInstallationReceipt(pending.path, target);
  const invalidBackupParent = join(directory, 'not-a-directory'); writeFileSync(invalidBackupParent, 'file');
  let saves = 0; const errors: string[] = [];
  const status = await runUninstallFlow({ receipt: loaded, current: '{"model":"p/m"}', confirm: async () => 'uninstall', output: () => {}, error: message => errors.push(message), save: () => { saves++; }, backupParent: invalidBackupParent });
  assert.equal(status, 1); assert.equal(saves, 0); assert.deepEqual(readdirSync(directory).filter(name => name.startsWith('20')), []);
  assert.ok(errors.some(message => message.includes('preflight failed'))); assert.equal(readFileSync(file, 'utf8'), 'installed');
});

test('failure creating the second managed backup reports the first completed restore and backup', async t => {
  const { directory, target } = fixture(t);
  const first = join(directory, 'first', 'same.txt'), second = join(directory, 'second', 'same.txt');
  const { mkdirSync } = await import('node:fs'); mkdirSync(join(directory, 'first')); mkdirSync(join(directory, 'second'));
  writeFileSync(first, 'first-installed'); writeFileSync(second, 'second-installed');
  const snapshot = discoverReceiptChain(directory, target);
  const receipt = createSuccessorReceipt(snapshot, undefined, '{"model":"p/m"}', {}, undefined, { managedFiles: [
    { path: first, kind: 'instructions', before: { content: 'first-before' }, after: { content: 'first-installed' } },
    { path: second, kind: 'instructions', before: { content: 'second-before' }, after: { content: 'second-installed' } },
  ] });
  const prepared = prepareManagedFilePlan(receipt, directory);
  let backups = 0;
  assert.throws(() => applyManagedFilePlan(receipt, directory, prepared, { writeBackup: (path, content) => {
    if (++backups === 2) throw new Error('injected second backup failure');
    writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
  } }), error => {
    assert.match(String(error), /partially completed/);
    assert.match(String(error), /first.*restored/);
    assert.match(String(error), /Backups:.*same\.txt/);
    assert.match(String(error), /injected second backup failure/);
    return true;
  });
  assert.equal(readFileSync(first, 'utf8'), 'first-before');
  assert.equal(readFileSync(second, 'utf8'), 'second-installed');
});

test('validateV2Receipt accepts commands kind and rejects unknown kinds', t => {
  const { directory, target } = fixture(t);
  const snapshot = discoverReceiptChain(directory, target);
  const validReceipt = createSuccessorReceipt(snapshot, undefined, '{"model":"p/m"}', {}, undefined, { managedFiles: [
    { path: join(directory, 'cmd.md'), kind: 'commands', before: { absent: true }, after: { content: 'cmd' } },
  ] });
  assert.equal(validReceipt.managedFiles?.[0]?.kind, 'commands');

  assert.throws(() => {
    createSuccessorReceipt(snapshot, undefined, '{"model":"p/m"}', {}, undefined, { managedFiles: [
      { path: join(directory, 'cmd.md'), kind: 'unknown-kind' as never, before: { absent: true }, after: { content: 'cmd' } },
    ] });
  }, /Invalid managedFiles evidence item/);
});

test('binary managed evidence validates canonical base64 and hashes decoded bytes', t => {
  const { directory, target } = fixture(t);
  const snapshot = discoverReceiptChain(directory, target);
  const bytes = Buffer.from([0, 255, 128, 13]);
  const encoded = bytes.toString('base64');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const base = { path: join(directory, 'binary.dat'), kind: 'skills' as const, before: { absent: true as const } };
  const receipt = createSuccessorReceipt(snapshot, undefined, '{}', {}, undefined, { managedFiles: [{ ...base, after: { contentBase64: encoded, digest } }] });
  assert.ok(receipt.managedFiles?.[0] && 'contentBase64' in receipt.managedFiles[0].after);
  assert.equal(receipt.managedFiles?.[0] && 'contentBase64' in receipt.managedFiles[0].after ? receipt.managedFiles[0].after.contentBase64 : undefined, encoded);
  assert.throws(() => createSuccessorReceipt(snapshot, undefined, '{}', {}, undefined, { managedFiles: [{ ...base, after: { contentBase64: 'abc', digest } }] }), /Invalid or contradictory/);
  assert.throws(() => createSuccessorReceipt(snapshot, undefined, '{}', {}, undefined, { managedFiles: [{ ...base, after: { contentBase64: encoded, digest: '0'.repeat(64) } }] }), /Invalid or contradictory/);
  assert.throws(() => createSuccessorReceipt(snapshot, undefined, '{}', {}, undefined, { managedFiles: [{ ...base, after: { contentBase64: encoded, content: 'not bytes', digest } }] }), /Invalid or contradictory/);
});

test('successor receipts inherit the predecessor harnessVersion unless an explicit stamp is passed', async t => {
  const { directory, target } = fixture(t);
  const a = rule('a');
  const stamp = { version: '0.1.0', commit: 'a'.repeat(40) };
  const initial = discoverReceiptChain(directory, target);
  const first = createSuccessorReceipt(initial, undefined, config([a]), { lead: reconcilePermissions({ existing: [], desired: [{ rule: a, sources: ['native:lead'] }] }) }, stamp);
  assert.deepEqual(first.harnessVersion, stamp);
  assert.equal('harnessVersion' in createSuccessorReceipt(initial, undefined, config([a]), { lead: reconcilePermissions({ existing: [], desired: [{ rule: a, sources: ['native:lead'] }] }) }), false, 'no parent and no stamp');
  const pending = writePendingSuccessor(initial, first);
  writeFileSync(target, config([a])); finalizeSuccessor(pending, config([a]));
  const snapshot = discoverReceiptChain(directory, target);
  const inherited = createSuccessorReceipt(snapshot, config([a]), config([a], 'updated'), {});
  assert.deepEqual(inherited.harnessVersion, stamp);
  const override = { version: '0.2.0', commit: 'b'.repeat(40), dirty: true };
  assert.deepEqual(createSuccessorReceipt(snapshot, config([a]), config([a], 'other'), {}, override).harnessVersion, override);
});
