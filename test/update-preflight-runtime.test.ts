import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { makeTempRoot } from './temp-directory.ts';
import { runUpdateFlow, type UpdateFlowDependencies } from '../src/update-cli-flow.ts';
import { createSuccessorReceipt, discoverReceiptChain, finalizeSuccessor, writePendingSuccessor, type ManagedFileEvidence, type V2Receipt } from '../src/receipt-lineage.ts';
import { nativeRoles, loadNativeDefinitions, type NativeRole } from '../src/native-installer.ts';
import { reconcilePermissions, type PermissionRule, type ReconciliationResult } from '../src/permission-reconciliation.ts';
import { applyPreflightRuntimeDeployment, planPreflightRuntimeDeployment, resolveOpenCodePreflightCommand } from '../src/preflight-runtime-install.ts';
import { planPreflightRuntime, sha256Hex } from '../src/preflight-runtime.ts';

/*
 * ADR-014 D5 (#265 U3.2): OpenCode update deploys the installed preflight runtime after preview and confirmation.
 * A locally modified or unowned runtime file needs an explicit yes (default No); declining stops the whole update.
 */

const repoRoot = resolve(import.meta.dirname, '..');
const released = JSON.parse(readFileSync(join(repoRoot, 'test', 'fixtures', 'released-operator-permissions.json'), 'utf8')) as Record<string, PermissionRule[]>;
const definitions = loadNativeDefinitions(join(repoRoot, 'agents'));
const pkgVersion = (JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { version: string }).version;
/** The stamp the update computes: package.json version, and the commit that the test's rev-parse answers with. */
const stamp = { version: pkgVersion, commit: '1111222233334444' };

type Scope = 'project' | 'global';

/**
 * A v2 install of a released Operator policy. `runtime` records an earlier runtime deployment with its own stamp, so the
 * receipt already owns those files; without it the runtime is missing.
 */
function v2Install(t: test.TestContext, operator: readonly PermissionRule[], options: { scope?: Scope; runtime?: { stamp: { version: string; commit: string } } } = {}) {
  const scope = options.scope ?? 'project';
  const root = makeTempRoot('harness-update-runtime-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = scope === 'global' ? join(root, 'xdg', 'opencode') : join(root, 'project');
  mkdirSync(directory, { recursive: true });
  const config = join(directory, 'opencode.json');
  const recovery = join(root, 'recovery');
  mkdirSync(recovery);
  const rulesFor = (role: NativeRole) => role === 'operator' ? operator : definitions[role].permissions as PermissionRule[];
  const plans = Object.fromEntries(nativeRoles.map(role => [role, reconcilePermissions({ existing: [], desired: rulesFor(role).map(rule => ({ rule, sources: [`native:${role}`] })) })])) as Record<NativeRole, ReconciliationResult>;
  const installed = JSON.stringify({ agents: Object.fromEntries(nativeRoles.map(role => [role, {
    description: definitions[role].description,
    mode: definitions[role].mode,
    model: 'custom/model#low',
    system: definitions[role].system,
    permissions: plans[role].rules
  }])) }, null, 2);
  const folder = scope === 'global'
    ? resolveOpenCodePreflightCommand({ home: root, scope: 'global' }).folder
    : resolveOpenCodePreflightCommand({ home: root, scope: 'project', project: directory }).folder;
  let managedFiles: ManagedFileEvidence[] | undefined;
  if (options.runtime) {
    const deployment = planPreflightRuntimeDeployment(planPreflightRuntime(repoRoot, options.runtime.stamp), repoRoot, folder);
    applyPreflightRuntimeDeployment(deployment);
    managedFiles = deployment.evidence;
  }
  const chain = discoverReceiptChain(recovery, config, 'opencode');
  const pending = writePendingSuccessor(chain, createSuccessorReceipt(chain, undefined, installed, plans, undefined, { host: 'opencode', ...(managedFiles ? { managedFiles } : {}) }));
  writeFileSync(config, installed);
  finalizeSuccessor(pending, installed);
  return { root, directory, config, recovery, installed, folder, scope };
}

type Fixture = ReturnType<typeof v2Install>;
type Script = {
  /** Answer to the Operator template prompt, if it is asked. A prompt with no scripted answer fails the test. */
  template?: string;
  /** Answer to the runtime replacement question. A question with no scripted answer fails the test. */
  replace?: string;
  /** Answer to the final `Type update` confirmation. */
  confirm?: string;
  /** Every prompt takes its suggested default, as pressing Enter does. */
  enter?: boolean;
  /** Runs right after the successor receipt is finalized. */
  afterFinalize?: () => void;
  /** Overrides applyPreflightRuntimeDeployment to simulate write failures. */
  applyPreflightRuntime?: UpdateFlowDependencies['applyPreflightRuntime'];
  /** The update is expected to reject; the rejection is returned instead of thrown. */
  expectRejection?: boolean;
};

const isReplacementQuestion = (question: string) => question.startsWith('Replace ') && question.includes('preflight runtime file');

async function update(fixture: Fixture, script: Script) {
  const asked: { question: string; suggested: string | undefined; outputAt: number }[] = [];
  const output: string[] = [], errors: string[] = [];
  const unscripted = (question: string): never => { throw new Error(`Unscripted prompt: ${question}`); };
  const deps: UpdateFlowDependencies = {
    ask: async (question, suggested) => {
      asked.push({ question, suggested, outputAt: output.length });
      if (script.enter) return suggested ?? '';
      if (/^Update (?:lead|operator|reviewer|qa|external) system prompt/.test(question)) return script.template ?? unscripted(question);
      if (question.startsWith('Choose new models')) return 'no';
      if (isReplacementQuestion(question)) return script.replace ?? unscripted(question);
      if (question.startsWith('Type update')) return script.confirm ?? 'update';
      throw new Error(`Unexpected prompt: ${question}`);
    },
    output: text => output.push(text), error: text => errors.push(text),
    home: fixture.root, recoveryDirectory: fixture.recovery,
    runCommand: (_cmd, args) => args[0] === 'rev-parse' ? '1111222233334444' : '',
    verify: async () => ({ ok: true, checks: [] } as never), printReport: () => {},
    ...(fixture.scope === 'global' ? { xdgConfigHome: join(fixture.root, 'xdg') } : {}),
    ...(script.applyPreflightRuntime ? { applyPreflightRuntime: script.applyPreflightRuntime } : {}),
    ...(script.afterFinalize ? { finalize: (pending: Parameters<typeof finalizeSuccessor>[0], updated: Parameters<typeof finalizeSuccessor>[1]) => { finalizeSuccessor(pending, updated); script.afterFinalize!(); } } : {})
  };
  const options = fixture.scope === 'global' ? { scope: 'global', checkRemote: false } : { scope: 'project', project: fixture.directory, checkRemote: false };
  let rejection: unknown;
  const status = await runUpdateFlow(options, deps).catch(err => {
    if (!script.expectRejection) throw err;
    rejection = err;
    return -1;
  });
  return { status, rejection, asked, output, errors };
}

const confirmation = (asked: { question: string; suggested: string | undefined; outputAt: number }[]) => asked.find(item => item.question.startsWith('Type update'));

/** Every file under a directory as base64 content, keyed by its path relative to that directory. Missing directories are empty. */
function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (directory: string) => {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else out[relative(root, path).split('\\').join('/')] = readFileSync(path).toString('base64');
    }
  };
  walk(root);
  return out;
}

/** The runtime files the checkout plans for the update stamp, with absolute receipt paths. */
function plannedRuntime(folder: string) {
  const plan = planPreflightRuntime(repoRoot, stamp);
  const files = [
    ...plan.files.map(file => ({ path: resolve(join(folder, ...file.relativePath.split('/'))), relativePath: file.relativePath, digest: file.digest })),
    { path: resolve(join(folder, 'runtime.json')), relativePath: 'runtime.json', digest: sha256Hex(Buffer.from(plan.runtimeJson, 'utf8')) },
  ];
  return { plan, files };
}

const headManaged = (recovery: string, config: string): ManagedFileEvidence[] => (discoverReceiptChain(recovery, config, 'opencode').head!.receipt as V2Receipt).managedFiles ?? [];
const runtimeEntry = (managed: ManagedFileEvidence[], path: string) => managed.find(entry => entry.kind === 'preflight-runtime' && resolve(entry.path) === resolve(path));

test('update lists the runtime lines before the final confirmation, writes the runtime before finalizing the receipt, and records digest-only entries', async t => {
  const fixture = v2Install(t, released['v0.2.0']!);
  let runtimeExistedAtFinalize = false;
  const result = await update(fixture, {
    template: 'yes',
    afterFinalize: () => { runtimeExistedAtFinalize = existsSync(join(fixture.folder, 'runtime.json')); }
  });
  assert.equal(result.status, 0, result.errors.join('\n'));

  const confirm = confirmation(result.asked);
  assert.ok(confirm, 'the final confirmation was asked');
  const previewLine = result.output.findIndex(line => line.startsWith('  write (new): '));
  assert.ok(previewLine >= 0 && previewLine < confirm.outputAt, result.output.join('\n'));
  assert.ok(result.output.some(line => line.trim() === `Preflight runtime: ${fixture.folder}`), result.output.join('\n'));
  assert.equal(runtimeExistedAtFinalize, true, 'runtime files are written before finalizing the successor receipt');

  const { files } = plannedRuntime(fixture.folder);
  assert.deepEqual(Object.keys(snapshotTree(fixture.folder)).sort(), files.map(file => file.relativePath).sort());
  for (const file of files) assert.equal(sha256Hex(readFileSync(file.path)), file.digest, file.relativePath);

  const managed = headManaged(fixture.recovery, fixture.config);
  for (const file of files) {
    const entry = runtimeEntry(managed, file.path);
    assert.ok(entry, file.relativePath);
    assert.deepEqual(entry.before, { absent: true });
    assert.deepEqual(entry.after, { digest: file.digest });
  }
  const finalized = result.output.findIndex(line => line.startsWith('Successor receipt finalized at:'));
  const written = result.output.findIndex(line => line.startsWith('Preflight runtime written: ') && line.includes(fixture.folder));
  assert.ok(finalized >= 0 && written > finalized, result.output.join('\n'));
});

test('a locally modified runtime file asks with default No, and declining stops the whole update with no writes or backups', async t => {
  const fixture = v2Install(t, released['v0.2.0']!);
  assert.equal((await update(fixture, { template: 'yes' })).status, 0);
  const edited = join(fixture.folder, 'scripts', 'preflight.ts');
  writeFileSync(edited, 'edited locally\n');
  const before = snapshotTree(fixture.root);

  const result = await update(fixture, { template: 'yes', replace: 'no' });
  assert.equal(result.status, 0, result.errors.join('\n'));
  const question = result.asked.find(item => isReplacementQuestion(item.question));
  assert.ok(question, result.asked.map(item => item.question).join('\n'));
  assert.equal(question.suggested, 'no');
  assert.ok(question.question.includes('with the harness copy? The replaced bytes are not backed up. (Enter/no cancels the whole update)'), question.question);
  assert.ok(result.output.some(line => line.startsWith('  replace only if confirmed (owned, locally modified): ') && line.includes(join('scripts', 'preflight.ts'))), result.output.join('\n'));
  assert.ok(result.output.some(line => line.startsWith('Update cancelled: the locally modified or unowned preflight runtime files were not replaced')), result.output.join('\n'));
  assert.equal(confirmation(result.asked), undefined, 'the final confirmation is not reached');
  assert.deepEqual(snapshotTree(fixture.root), before, 'no config, receipt, backup, or runtime file changed');
  assert.equal(readFileSync(edited, 'utf8'), 'edited locally\n');
});

test('accepting the replacement of a locally modified owned runtime file writes it and records the new digest', async t => {
  const fixture = v2Install(t, released['v0.2.0']!);
  assert.equal((await update(fixture, { template: 'yes' })).status, 0);
  const edited = join(fixture.folder, 'scripts', 'preflight.ts');
  writeFileSync(edited, 'edited locally\n');

  const result = await update(fixture, { template: 'yes', replace: 'yes' });
  assert.equal(result.status, 0, result.errors.join('\n'));
  const planned = plannedRuntime(fixture.folder).files.find(file => file.relativePath === 'scripts/preflight.ts')!;
  assert.equal(sha256Hex(readFileSync(edited)), planned.digest);
  const entry = runtimeEntry(headManaged(fixture.recovery, fixture.config), edited);
  assert.ok(entry);
  assert.deepEqual(entry.before, { absent: true }, 'the earliest before-state of an owned file is kept');
  assert.deepEqual(entry.after, { digest: planned.digest });
});

test('an unowned file in the runtime folder is a replacement candidate: declining aborts, accepting records its prior digest', async t => {
  const fixture = v2Install(t, released['v0.2.0']!);
  const foreign = join(fixture.folder, 'scripts', 'preflight.ts');
  const foreignText = 'not from this install\n';
  mkdirSync(join(fixture.folder, 'scripts'), { recursive: true });
  writeFileSync(foreign, foreignText);
  const before = snapshotTree(fixture.root);

  const declined = await update(fixture, { template: 'yes', replace: 'no' });
  assert.equal(declined.status, 0, declined.errors.join('\n'));
  assert.ok(declined.output.some(line => line.startsWith('Update cancelled: the locally modified or unowned preflight runtime files')), declined.output.join('\n'));
  assert.deepEqual(snapshotTree(fixture.root), before);

  const accepted = await update(fixture, { template: 'yes', replace: 'yes' });
  assert.equal(accepted.status, 0, accepted.errors.join('\n'));
  const planned = plannedRuntime(fixture.folder).files.find(file => file.relativePath === 'scripts/preflight.ts')!;
  assert.equal(sha256Hex(readFileSync(foreign)), planned.digest);
  const entry = runtimeEntry(headManaged(fixture.recovery, fixture.config), foreign);
  assert.ok(entry);
  assert.deepEqual(entry.before, { digest: sha256Hex(Buffer.from(foreignText, 'utf8')) }, 'the prior content is recorded by digest only');
  assert.deepEqual(entry.after, { digest: planned.digest });
});

test('Enter takes the defaults: a modified file stops at the replacement question (No), and a clean update stops at the final confirmation (cancel)', async t => {
  const modified = v2Install(t, released['v0.2.0']!);
  assert.equal((await update(modified, { template: 'yes' })).status, 0);
  writeFileSync(join(modified.folder, 'scripts', 'preflight.ts'), 'edited locally\n');
  const before = snapshotTree(modified.root);
  const enterModified = await update(modified, { enter: true });
  assert.equal(enterModified.status, 0, enterModified.errors.join('\n'));
  assert.equal(enterModified.asked.find(item => isReplacementQuestion(item.question))?.suggested, 'no');
  assert.ok(enterModified.output.some(line => line.startsWith('Update cancelled: the locally modified or unowned preflight runtime files')), enterModified.output.join('\n'));
  assert.deepEqual(snapshotTree(modified.root), before);

  const clean = v2Install(t, released['v0.2.0']!);
  const cleanBefore = snapshotTree(clean.root);
  const enterClean = await update(clean, { enter: true });
  assert.equal(enterClean.status, 0, enterClean.errors.join('\n'));
  assert.equal(confirmation(enterClean.asked)?.suggested, 'cancel');
  assert.ok(enterClean.output.includes('Update cancelled. No files or receipts were modified.'), enterClean.output.join('\n'));
  assert.equal(existsSync(clean.folder), false, 'no runtime folder is created');
  assert.deepEqual(snapshotTree(clean.root), cleanBefore);
});

test('cancelling the final confirmation after a runtime preview writes nothing to the runtime folder or the receipt chain', async t => {
  const fixture = v2Install(t, released['v0.2.0']!);
  const before = snapshotTree(fixture.root);
  const result = await update(fixture, { template: 'yes', confirm: 'cancel' });
  assert.equal(result.status, 0, result.errors.join('\n'));
  assert.ok(result.output.some(line => line.startsWith('  write (new): ')), result.output.join('\n'));
  assert.ok(result.output.includes('Update cancelled. No files or receipts were modified.'));
  assert.equal(existsSync(fixture.folder), false);
  assert.deepEqual(snapshotTree(fixture.root), before);
});

test('a second update is a no-op for the runtime: every file is kept and no runtime bytes or entries change', async t => {
  const fixture = v2Install(t, released['v0.2.0']!);
  assert.equal((await update(fixture, { template: 'yes' })).status, 0);
  const folderBefore = snapshotTree(fixture.folder);
  const managedBefore = headManaged(fixture.recovery, fixture.config).filter(entry => entry.kind === 'preflight-runtime');

  const result = await update(fixture, { template: 'yes' });
  assert.equal(result.status, 0, result.errors.join('\n'));
  const kept = result.output.filter(line => line.startsWith('  keep (owned, unchanged): ')).length;
  assert.equal(kept, plannedRuntime(fixture.folder).files.length, result.output.join('\n'));
  assert.ok(result.output.includes(`Preflight runtime unchanged: ${fixture.folder}`), result.output.join('\n'));
  assert.deepEqual(snapshotTree(fixture.folder), folderBefore);
  assert.deepEqual(headManaged(fixture.recovery, fixture.config).filter(entry => entry.kind === 'preflight-runtime'), managedBefore);
});

test('an outdated owned runtime file is replaced without a prompt, and its receipt after-state is updated', async t => {
  const fixture = v2Install(t, released['v0.2.0']!, { runtime: { stamp: { version: '0.0.1-old', commit: 'a'.repeat(40) } } });
  const runtimeJson = join(fixture.folder, 'runtime.json');
  const oldManifest = readFileSync(runtimeJson);
  const folderBefore = snapshotTree(fixture.folder);

  const result = await update(fixture, { template: 'yes' });
  assert.equal(result.status, 0, result.errors.join('\n'));
  assert.equal(result.asked.some(item => isReplacementQuestion(item.question)), false, 'an owned outdated file needs no prompt');
  assert.ok(result.output.some(line => line.startsWith('  replace (owned, unmodified, outdated): ') && line.endsWith('runtime.json')), result.output.join('\n'));

  const { plan, files } = plannedRuntime(fixture.folder);
  assert.notDeepEqual(readFileSync(runtimeJson), oldManifest);
  assert.equal(readFileSync(runtimeJson, 'utf8'), plan.runtimeJson);
  const folderAfter = snapshotTree(fixture.folder);
  for (const [path, content] of Object.entries(folderBefore)) {
    if (path === 'runtime.json') continue;
    assert.equal(folderAfter[path], content, `${path} is unchanged`);
  }
  const entry = runtimeEntry(headManaged(fixture.recovery, fixture.config), runtimeJson);
  assert.ok(entry);
  assert.deepEqual(entry.after, { digest: files.find(file => file.relativePath === 'runtime.json')!.digest });
  assert.deepEqual(entry.before, { absent: true }, 'the first baseline is kept');
});

test('a global update deploys the global runtime folder, not the project folder', async t => {
  const fixture = v2Install(t, released['v0.2.0']!, { scope: 'global' });
  const result = await update(fixture, { template: 'yes' });
  assert.equal(result.status, 0, result.errors.join('\n'));
  assert.ok(fixture.folder.endsWith('opencode-global'), fixture.folder);
  assert.ok(existsSync(join(fixture.folder, 'runtime.json')), fixture.folder);
  assert.ok(result.output.some(line => line.startsWith('Preflight runtime written: ') && line.includes(fixture.folder)), result.output.join('\n'));
});

test('invalid answers to the runtime replacement prompt stop the whole update with exit 0 and zero writes', async t => {
  for (const invalid of ['maybe', 'sure', '1']) {
    const fixture = v2Install(t, released['v0.2.0']!);
    assert.equal((await update(fixture, { template: 'yes' })).status, 0);
    writeFileSync(join(fixture.folder, 'scripts', 'preflight.ts'), 'edited locally\n');
    const before = snapshotTree(fixture.root);
    const result = await update(fixture, { template: 'yes', replace: invalid });
    assert.equal(result.status, 0, invalid);
    assert.equal(confirmation(result.asked), undefined, invalid);
    assert.ok(result.output.some(line => line.startsWith('Update cancelled: the locally modified or unowned preflight runtime files were not replaced')), invalid);
    assert.deepEqual(snapshotTree(fixture.root), before, invalid);
  }
});

test('a write failure on an owned, outdated runtime file keeps the prior receipt digest so rerun sees it as outdated and completes without prompting (ADR-014 D5)', async t => {
  const fixture = v2Install(t, released['v0.2.0']!, { runtime: { stamp: { version: '0.0.1-old', commit: 'a'.repeat(40) } } });
  const runtimeJson = join(fixture.folder, 'runtime.json');
  const oldDigest = sha256Hex(readFileSync(runtimeJson));
  // Bring opencode.json up to date first while keeping runtime outdated, OR keep config unchanged by running a clean update with outdated runtime after config is already updated:
  // First align config only? Easiest: install a clean update first, then backdate runtime.json + its receipt digest to simulate an owned outdated runtime with no config change.
  assert.equal((await update(fixture, { template: 'yes' })).status, 0);
  const oldPlan = planPreflightRuntime(repoRoot, { version: '0.0.1-old', commit: 'a'.repeat(40) });
  const oldDeployment = planPreflightRuntimeDeployment(oldPlan, repoRoot, fixture.folder, headManaged(fixture.recovery, fixture.config), { mode: 'update' });
  applyPreflightRuntimeDeployment(oldDeployment, { replaceCandidates: true });
  const chain = discoverReceiptChain(fixture.recovery, fixture.config, 'opencode');
  const configText = readFileSync(fixture.config, 'utf8');
  const head = chain.head!.receipt as V2Receipt;
  const backdatedManaged = structuredClone(head.managedFiles ?? []);
  for (const ev of oldDeployment.evidence) {
    const entry = backdatedManaged.find(item => resolve(item.path) === resolve(ev.path));
    if (entry) entry.after = ev.after;
  }
  const backdatedPending = writePendingSuccessor(chain, createSuccessorReceipt(chain, configText, configText, {}, undefined, { host: 'opencode', managedFiles: backdatedManaged }));
  finalizeSuccessor(backdatedPending, configText);
  const beforeDigest = sha256Hex(readFileSync(runtimeJson));
  assert.equal(beforeDigest, sha256Hex(Buffer.from(oldPlan.runtimeJson, 'utf8')));

  // Simulate a failure before modifying any file on disk: clean rollback keeps oldDigest in receipt.
  const failed = await update(fixture, {
    expectRejection: true,
    applyPreflightRuntime: () => { throw new Error('simulated disk error before write'); },
  });
  assert.ok(failed.rejection instanceof Error);
  assert.equal(failed.output.some(line => line.startsWith('Successor receipt finalized at:')), false, 'receipt must not be finalized on runtime failure');
  const receiptAfterFailure = runtimeEntry(headManaged(fixture.recovery, fixture.config), runtimeJson);
  assert.deepEqual(receiptAfterFailure?.after, { digest: beforeDigest }, 'prior finalized receipt keeps old digest');

  // Rerun sees owned, outdated runtime.json (never locally modified) and completes without asking to replace!
  const rerun = await update(fixture, {});
  assert.equal(rerun.status, 0, rerun.errors.join('\n'));
  assert.equal(rerun.asked.some(item => isReplacementQuestion(item.question)), false, 'rerun must not ask about replacing an owned outdated file');
  assert.ok(rerun.output.some(line => line.startsWith('  replace (owned, unmodified, outdated): ') && line.endsWith('runtime.json')), rerun.output.join('\n'));
  assert.equal(readFileSync(runtimeJson, 'utf8'), plannedRuntime(fixture.folder).plan.runtimeJson);
});

test('a partial runtime write failure before finalization retains pending recovery evidence without finalizing the successor receipt', async t => {
  const fixture = v2Install(t, released['v0.2.0']!);
  const failed = await update(fixture, {
    template: 'yes',
    expectRejection: true,
    applyPreflightRuntime: deployment => {
      mkdirSync(join(deployment.folder), { recursive: true });
      writeFileSync(join(deployment.folder, 'runtime.json'), 'partial\n');
      throw new Error('simulated mid-write I/O error');
    },
  });
  assert.ok(failed.rejection instanceof Error);
  assert.equal(failed.output.some(line => line.startsWith('Successor receipt finalized at:')), false, 'partial write must not finalize receipt');
  assert.ok(failed.errors.some(line => line.includes('pending recovery evidence retained at')), failed.errors.join('\n'));
  assert.ok(readdirSync(fixture.recovery).some(file => file.endsWith('.json') && JSON.parse(readFileSync(join(fixture.recovery, file), 'utf8')).status === 'pending'));
});

test('deps.save throwing after runtime write in update-cli-flow retains pending recovery evidence and reports exact recovery steps (R3-01)', async t => {
  const fixture = v2Install(t, released['v0.2.0']!);
  const errors: string[] = [];
  await assert.rejects(
    runUpdateFlow({ scope: 'project', project: fixture.directory, checkRemote: false }, {
      ask: async question => {
        if (/^Update (?:lead|operator|reviewer|qa|external) system prompt/.test(question)) return 'yes';
        if (question.startsWith('Choose new models')) return 'no';
        if (question.startsWith('Type update')) return 'update';
        return 'no';
      },
      output: () => {},
      error: text => errors.push(text),
      home: fixture.root,
      recoveryDirectory: fixture.recovery,
      runCommand: (_cmd, args) => args[0] === 'rev-parse' ? '1111222233334444' : '',
      verify: async () => ({ ok: true, checks: [] } as never),
      printReport: () => {},
      save: () => { throw new Error('simulated save failure after runtime'); },
    }),
    /simulated save failure after runtime/
  );
  assert.ok(errors.some(line => line.includes('pending recovery evidence retained at') && line.includes(fixture.folder) && line.includes(fixture.recovery)), errors.join('\n'));
  assert.ok(readdirSync(fixture.recovery).some(file => file.endsWith('.json') && JSON.parse(readFileSync(join(fixture.recovery, file), 'utf8')).status === 'pending'));
});
