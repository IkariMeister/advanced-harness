import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { makeTempRoot } from './temp-directory.ts';
import { runInstallerFlow } from '../src/installer-flow.ts';
import { saveInstallation } from '../src/native-installer.ts';
import { applyPreflightRuntimeUninstall, diagnoseOpenCodePreflightRuntime, diagnosePreflightRuntime, formatPreflightRuntimeReport, planPreflightRuntimeUninstall, preflightRuntimeFolder } from '../src/preflight-runtime-install.ts';
import { discoverReceiptChain, readReceiptForRestore, type ManagedFileEvidence, type V2Receipt } from '../src/receipt-lineage.ts';
import { runUninstallFlow } from '../src/uninstall-cli-flow.ts';
import { projectId } from '../src/shared-locations.ts';

const commit = 'c'.repeat(40);
const runCommand = (_executable: string, args: readonly string[]) => args[0] === 'rev-parse' ? commit : '';
const verified = async () => ({ ok: true, checks: [] } as never);

type Fixture = { root: string; project: string; recovery: string; config: string; folder: string };

/** Relative file paths under a directory (forward slashes), sorted. Missing directories have no files. */
function listFiles(root: string, relative = ''): string[] {
  const directory = join(root, relative);
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const next = relative ? `${relative}/${entry.name}` : entry.name;
    return entry.isDirectory() ? listFiles(root, next) : [next];
  }).sort();
}

/** Every file under a root with its exact bytes, for before/after comparisons. */
function snapshot(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const relative of listFiles(root)) files[relative] = readFileSync(join(root, relative)).toString('base64');
  return files;
}

function answers(question: string): string {
  if (question.startsWith('Query the live OpenCode')) return 'no';
  if (question.startsWith('Type install')) return 'install';
  if (/^(lead|operator|external|researcher|planner|implementer|reviewer|qa): model/.test(question)) return 'local/model#low';
  if (/^(lead|operator|external|researcher|planner|implementer|reviewer|qa): reasoning/.test(question)) return '-';
  return question.startsWith('Install workflow slash commands') || question.startsWith('Make Lead') || question.startsWith('Also set') || question.startsWith('Replace') ? 'no' : '';
}

/** A project-scope OpenCode install with its receipt in a private recovery directory, plus its runtime folder. */
async function installProject(t: TestContext, prefix: string): Promise<Fixture> {
  const root = makeTempRoot(prefix);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  mkdirSync(project);
  const recovery = join(root, 'recovery');
  const code = await runInstallerFlow({ scope: 'project', project }, {
    ask: async question => answers(question), output: () => {}, error: () => {}, home: root,
    recoveryDirectory: recovery, verify: verified, printReport: () => {}, runCommand,
  });
  assert.equal(code, 0);
  return {
    root,
    project,
    recovery,
    config: join(project, 'opencode.jsonc'),
    folder: preflightRuntimeFolder({ host: 'opencode', scope: 'project', projectId: projectId(project), home: root }),
  };
}

/** Runs the receipt-backed uninstall flow the way the uninstall script does, with a scripted confirmation answer. */
async function uninstall(fixture: Fixture, answer = 'uninstall') {
  const current = readFileSync(fixture.config, 'utf8');
  const chain = discoverReceiptChain(fixture.recovery, fixture.config, 'opencode');
  const receipt = readReceiptForRestore(join(chain.directory, chain.head!.file), fixture.config) as V2Receipt;
  const output: string[] = [];
  const errors: string[] = [];
  let saves = 0;
  const status = await runUninstallFlow({
    receipt,
    current,
    confirm: async () => answer,
    output: line => output.push(line),
    error: line => errors.push(line),
    save: updated => { saves++; saveInstallation(fixture.config, current, updated, fixture.recovery); },
    backupParent: fixture.recovery,
    host: 'opencode',
  });
  return { status, output, errors, saves };
}

test('uninstall removes the receipt-owned unmodified runtime files and then the emptied runtime folder', async t => {
  const fixture = await installProject(t, 'preflight-uninstall-clean-');
  const installed = listFiles(fixture.folder);
  assert.ok(installed.includes('runtime.json'));
  assert.ok(installed.includes('scripts/preflight.ts'));

  const result = await uninstall(fixture);
  assert.equal(result.status, 0, result.errors.join('\n'));
  assert.deepEqual(result.errors, []);
  assert.equal(result.output.filter(line => line.startsWith('Preflight runtime file removed: ')).length, installed.length);
  assert.equal(existsSync(fixture.folder), false, 'the runtime folder is removed once it is empty');
  assert.ok(result.output.includes(`Removed empty preflight runtime folder: ${resolve(fixture.folder)}`));
  assert.ok(!result.output.some(line => line.startsWith('Kept preflight runtime file')));
});

test('uninstall keeps a locally modified runtime file and an unowned file in place, reports each one, and removes the other owned files', async t => {
  const fixture = await installProject(t, 'preflight-uninstall-kept-');
  const edited = join(fixture.folder, 'scripts', 'preflight.ts');
  const unowned = join(fixture.folder, 'notes.txt');
  writeFileSync(edited, 'edited locally\n');
  writeFileSync(unowned, 'kept by the user\n');

  const result = await uninstall(fixture);
  assert.equal(result.status, 0, result.errors.join('\n'));
  assert.deepEqual(result.errors, [], 'a modified runtime file does not block the uninstall');
  assert.equal(readFileSync(edited, 'utf8'), 'edited locally\n');
  assert.equal(readFileSync(unowned, 'utf8'), 'kept by the user\n');
  assert.ok(result.output.includes(`Kept preflight runtime file (locally modified): ${resolve(edited)}`), result.output.join('\n'));
  assert.ok(result.output.includes(`Kept preflight runtime file (not receipt-owned): ${resolve(unowned)}`), result.output.join('\n'));
  assert.equal(existsSync(join(fixture.folder, 'runtime.json')), false, 'unmodified owned files are still removed');
  assert.equal(existsSync(fixture.folder), true, 'a folder that still holds kept files is not removed');
  assert.ok(!result.output.some(line => line.startsWith('Removed empty preflight runtime folder')));
});

test('a cancelled uninstall writes and removes nothing, including runtime files and receipt backups', async t => {
  const fixture = await installProject(t, 'preflight-uninstall-cancel-');
  writeFileSync(join(fixture.folder, 'scripts', 'preflight.ts'), 'edited locally\n');
  const before = snapshot(fixture.root);

  const result = await uninstall(fixture, 'cancel');
  assert.equal(result.status, 0);
  assert.equal(result.saves, 0, 'the configuration is not saved');
  assert.ok(result.output.includes('Cancelled; no configuration writes made.'), result.output.join('\n'));
  assert.deepEqual(result.errors, []);
  assert.ok(!result.output.some(line => line.startsWith('Preflight runtime file removed')));
  assert.deepEqual(snapshot(fixture.root), before, 'no file, folder, receipt, or backup changed');
});

test('diagnosePreflightRuntime with host opencode reports what diagnoseOpenCodePreflightRuntime reports, and other hosts use their own folder', async t => {
  const fixture = await installProject(t, 'preflight-diagnose-host-');
  const input = { home: fixture.root, scope: 'project' as const, project: fixture.project, receiptTarget: fixture.config, backupParent: fixture.recovery };
  const generic = diagnosePreflightRuntime({ host: 'opencode', ...input });
  assert.deepEqual(generic, diagnoseOpenCodePreflightRuntime(input));
  assert.equal(generic.folder, fixture.folder);
  assert.equal(generic.receiptReadable, true);
  const codex = diagnosePreflightRuntime({ host: 'codex', ...input });
  assert.equal(codex.folder, preflightRuntimeFolder({ host: 'codex', scope: 'project', projectId: projectId(fixture.project), home: fixture.root }));
  assert.equal(codex.status, 'missing', 'no codex runtime is deployed, so nothing is found in its folder');
  assert.deepEqual(codex.drift, []);
});

test('the doctor reports missing, present, and unmatched runtime state with drift, and writes nothing', async t => {
  const fixture = await installProject(t, 'preflight-doctor-');
  const bareHome = makeTempRoot('preflight-doctor-bare-home-');
  t.after(() => rmSync(bareHome, { recursive: true, force: true }));
  const diagnose = (backupParent = fixture.recovery, home = fixture.root) => diagnoseOpenCodePreflightRuntime({
    home, scope: 'project', project: fixture.project, receiptTarget: fixture.config, backupParent,
  });

  const missingBefore = snapshot(bareHome);
  const missing = diagnose(fixture.recovery, bareHome);
  assert.equal(missing.status, 'missing');
  assert.deepEqual(missing.drift, []);
  assert.deepEqual(snapshot(bareHome), missingBefore, 'a missing runtime is reported without creating anything');

  const presentBefore = snapshot(fixture.root);
  const present = diagnose();
  assert.equal(present.status, 'present');
  assert.deepEqual(present.drift, []);
  assert.equal(present.receiptReadable, true);
  assert.deepEqual(snapshot(fixture.root), presentBefore, 'a present runtime is read without writes');

  const absent = resolve(join(fixture.folder, 'node_modules', 'jsonc-parser', 'package.json'));
  const changed = resolve(join(fixture.folder, 'scripts', 'preflight.ts'));
  rmSync(absent);
  writeFileSync(changed, 'edited locally\n');
  const driftBefore = snapshot(fixture.root);
  const unmatched = diagnose();
  assert.equal(unmatched.status, 'unmatched');
  assert.ok(unmatched.drift.some(item => item.path === absent && item.reason === 'absent'), JSON.stringify(unmatched.drift));
  assert.ok(unmatched.drift.some(item => item.path === changed && item.reason === 'changed'), JSON.stringify(unmatched.drift));
  assert.equal(unmatched.drift.length, 2, 'only the two drifted owned files are listed');
  const lines = formatPreflightRuntimeReport(unmatched, 'project');
  assert.ok(lines.includes('  Status: unmatched'));
  assert.ok(lines.some(line => line.includes('receipt-owned file is missing') && line.endsWith(absent)));
  assert.ok(lines.some(line => line.includes('differs from its recorded digest') && line.endsWith(changed)));
  assert.deepEqual(snapshot(fixture.root), driftBefore, 'an unmatched runtime is reported without repair or writes');

  const emptyReceipts = join(fixture.root, 'no-receipts');
  mkdirSync(emptyReceipts);
  const unowned = diagnose(emptyReceipts);
  assert.equal(unowned.status, 'unmatched', 'files on disk with no receipt entries are not owned');
  assert.deepEqual(unowned.drift.map(item => item.reason), ['not recorded']);
  assert.equal(unowned.drift[0]!.path, resolve(join(fixture.folder, 'runtime.json')));
});

test('uninstall keeps a symbolic link at an owned runtime path, reports it as unsafe, never follows it, and still completes', async t => {
  const fixture = await installProject(t, 'preflight-uninstall-symlink-');
  const linked = join(fixture.folder, 'scripts', 'preflight.ts');
  const outside = join(fixture.root, 'outside.txt');
  writeFileSync(outside, 'outside the runtime\n');
  rmSync(linked);
  try { symlinkSync(outside, linked); } catch { t.skip('symbolic links are unavailable on this machine'); return; }

  const result = await uninstall(fixture);
  assert.equal(result.status, 0, result.errors.join('\n'));
  assert.deepEqual(result.errors, [], 'a symbolic link at a runtime path does not block the uninstall');
  assert.ok(result.output.includes(`Kept preflight runtime file (unsafe path): ${resolve(linked)}`), result.output.join('\n'));
  assert.equal(lstatSync(linked).isSymbolicLink(), true, 'the symbolic link is left in place');
  assert.equal(readFileSync(outside, 'utf8'), 'outside the runtime\n', 'the link target is never followed or removed');
  assert.equal(existsSync(join(fixture.folder, 'runtime.json')), false, 'other owned files are still removed');
  assert.equal(existsSync(fixture.folder), true, 'a folder that still holds the kept link is not removed');
});

test('uninstall keeps a directory at an owned runtime path, reports it as unsafe, and still completes', async t => {
  const fixture = await installProject(t, 'preflight-uninstall-directory-');
  const replaced = join(fixture.folder, 'scripts', 'preflight.ts');
  rmSync(replaced);
  mkdirSync(replaced);

  const result = await uninstall(fixture);
  assert.equal(result.status, 0, result.errors.join('\n'));
  assert.deepEqual(result.errors, [], 'a directory at a runtime path does not block the uninstall');
  assert.ok(result.output.includes(`Kept preflight runtime file (unsafe path): ${resolve(replaced)}`), result.output.join('\n'));
  assert.equal(lstatSync(replaced).isDirectory(), true, 'the directory is left in place');
  assert.equal(existsSync(join(fixture.folder, 'runtime.json')), false, 'other owned files are still removed');
  assert.equal(existsSync(fixture.folder), true, 'a folder that still holds the kept directory is not removed');
});

test('a runtime file outside the installed runtime folder layout is kept with its reason and not removed', t => {
  const root = makeTempRoot('preflight-uninstall-layout-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, '.advanced-harness', 'preflight', 'opencode-project-layout');
  const manifest = join(folder, 'runtime.json');
  const stray = join(root, 'elsewhere', 'notes.json');
  mkdirSync(folder, { recursive: true });
  mkdirSync(dirname(stray), { recursive: true });
  writeFileSync(manifest, '{"version":1}\n');
  writeFileSync(stray, '{"kept":true}\n');
  const owned = (path: string, text: string): ManagedFileEvidence => ({
    path: resolve(path),
    kind: 'preflight-runtime',
    before: { absent: true },
    after: { digest: createHash('sha256').update(text).digest('hex') },
  });

  const plan = planPreflightRuntimeUninstall([owned(manifest, '{"version":1}\n'), owned(stray, '{"kept":true}\n')]);
  assert.deepEqual(plan.remove.map(file => file.path), [resolve(manifest)]);
  assert.deepEqual(plan.kept, [{ path: resolve(stray), reason: 'not under the runtime folder layout' }]);
  const applied = applyPreflightRuntimeUninstall(plan);
  assert.deepEqual(applied.removed, [resolve(manifest)]);
  assert.equal(readFileSync(stray, 'utf8'), '{"kept":true}\n', 'the stray file is left in place');
});

test('an already-empty runtime folder is kept when this uninstall removed nothing from it', async t => {
  const fixture = await installProject(t, 'preflight-uninstall-empty-');
  rmSync(fixture.folder, { recursive: true, force: true });
  mkdirSync(fixture.folder);

  const result = await uninstall(fixture);
  assert.equal(result.status, 0, result.errors.join('\n'));
  assert.deepEqual(result.errors, []);
  assert.ok(!result.output.some(line => line.startsWith('Preflight runtime file removed: ')), result.output.join('\n'));
  assert.ok(!result.output.some(line => line.startsWith('Removed empty preflight runtime folder')), result.output.join('\n'));
  assert.equal(existsSync(fixture.folder), true, 'an already-empty runtime folder is left in place');
});

test('the doctor with an unreadable install receipt prints the status and no drift list, and writes nothing', async t => {
  const fixture = await installProject(t, 'preflight-doctor-unreadable-');
  for (const file of readdirSync(fixture.recovery)) {
    if (/^native-install-.*\.json$/.test(file)) writeFileSync(join(fixture.recovery, file), 'not a receipt\n');
  }
  const before = snapshot(fixture.root);

  const report = diagnoseOpenCodePreflightRuntime({
    home: fixture.root, scope: 'project', project: fixture.project, receiptTarget: fixture.config, backupParent: fixture.recovery,
  });
  assert.equal(report.receiptReadable, false);
  assert.deepEqual(formatPreflightRuntimeReport(report, 'project'), [
    `Preflight runtime (project): ${report.folder}`,
    `  Status: ${report.status}`,
    '  Install receipt could not be read; runtime ownership is not verified.',
  ]);
  assert.deepEqual(snapshot(fixture.root), before, 'nothing is written');
});

test('uninstall reports prior content recorded, no recorded digest, not active ownership, and changed before removal keep reasons (F-04)', t => {
  const root = makeTempRoot('preflight-uninstall-reasons-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, '.advanced-harness', 'preflight', 'opencode-project-reasons');
  const manifest = resolve(join(folder, 'runtime.json'));
  const priorContent = resolve(join(folder, 'scripts', 'prior.ts'));
  const noDigest = resolve(join(folder, 'scripts', 'nodigest.ts'));
  const inactiveOnDisk = resolve(join(folder, 'scripts', 'retired-present.ts'));
  const inactiveAbsent = resolve(join(folder, 'scripts', 'retired-absent.ts'));
  const changedLater = resolve(join(folder, 'scripts', 'changed-later.ts'));
  mkdirSync(dirname(priorContent), { recursive: true });
  writeFileSync(manifest, '{"v":1}\n');
  writeFileSync(priorContent, 'prior\n');
  writeFileSync(noDigest, 'nodigest\n');
  writeFileSync(inactiveOnDisk, 'foreign-now\n');
  writeFileSync(changedLater, 'before-plan\n');

  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  const managed: ManagedFileEvidence[] = [
    { path: manifest, kind: 'preflight-runtime', before: { absent: true }, after: { digest: digest('{"v":1}\n') } },
    { path: priorContent, kind: 'preflight-runtime', before: { digest: digest('original\n') }, after: { digest: digest('prior\n') } },
    { path: noDigest, kind: 'preflight-runtime', before: { absent: true }, after: {} },
    { path: inactiveOnDisk, kind: 'preflight-runtime', before: { digest: digest('old\n') }, after: { absent: true } },
    { path: inactiveAbsent, kind: 'preflight-runtime', before: { digest: digest('old\n') }, after: { absent: true } },
    { path: changedLater, kind: 'preflight-runtime', before: { absent: true }, after: { digest: digest('before-plan\n') } },
  ];

  const plan = planPreflightRuntimeUninstall(managed);
  assert.deepEqual(plan.remove.map(item => item.path).sort(), [changedLater, manifest].sort());
  assert.deepEqual(plan.kept, [
    { path: priorContent, reason: 'prior content recorded' },
    { path: noDigest, reason: 'no recorded digest' },
    { path: inactiveOnDisk, reason: 'not active ownership' },
  ]);

  // Mutate an owned removable file after planning and before apply: kept cleanly with `changed before removal`.
  writeFileSync(changedLater, 'mutated-after-plan\n');
  const applied = applyPreflightRuntimeUninstall(plan);
  assert.deepEqual(applied.removed, [manifest]);
  assert.equal(applied.kept.some(item => item.path === changedLater && item.reason === 'changed before removal'), true);
  assert.equal(readFileSync(changedLater, 'utf8'), 'mutated-after-plan\n');
  assert.equal(existsSync(manifest), false);
});

function isCaseInsensitiveFs(directory: string): boolean {
  writeFileSync(join(directory, '.case-probe.txt'), '');
  return existsSync(join(directory, '.CASE-PROBE.TXT'));
}

test('uninstall distinguishes zero-byte owned files from absent after-states and uses platform path identity (F-04, R2-01, R2-08)', t => {
  const root = makeTempRoot('preflight-uninstall-empty-and-case-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, '.advanced-harness', 'preflight', 'opencode-global');
  const emptyOwned = resolve(join(folder, 'scripts', 'empty.ts'));
  const absentAfterEmpty = resolve(join(folder, 'scripts', 'was-empty-now-absent.ts'));
  const casedFile = resolve(join(folder, 'scripts', 'casecheck.ts'));
  mkdirSync(dirname(emptyOwned), { recursive: true });
  writeFileSync(join(folder, 'runtime.json'), '{"v":1}\n');
  writeFileSync(emptyOwned, '');
  writeFileSync(absentAfterEmpty, '');
  writeFileSync(casedFile, 'case\n');

  const emptyDigest = createHash('sha256').update(Buffer.alloc(0)).digest('hex');
  const runtimeDigest = createHash('sha256').update('{"v":1}\n').digest('hex');
  const caseDigest = createHash('sha256').update('case\n').digest('hex');
  const managed: ManagedFileEvidence[] = [
    { path: resolve(join(folder, 'runtime.json')), kind: 'preflight-runtime', before: { absent: true }, after: { digest: runtimeDigest } },
    { path: emptyOwned, kind: 'preflight-runtime', before: { absent: true }, after: { digest: emptyDigest } },
    { path: absentAfterEmpty, kind: 'preflight-runtime', before: { digest: emptyDigest }, after: { absent: true } },
    { path: casedFile.replace(/casecheck\.ts$/, 'CaseCheck.TS'), kind: 'preflight-runtime', before: { absent: true }, after: { digest: caseDigest } },
  ];

  // Zero-byte owned vs absent after-state works identically on every OS.
  const neutralPlan = planPreflightRuntimeUninstall(managed);
  assert.equal(neutralPlan.remove.some(item => item.path === emptyOwned), true, 'owned zero-byte file is removed');
  assert.equal(neutralPlan.kept.some(item => item.path === absentAfterEmpty && item.reason === 'not active ownership'), true);

  if (isCaseInsensitiveFs(root)) {
    // Disk-reading win32 check with mismatched on-disk vs receipt casing requires a case-insensitive host filesystem.
    const winPlan = planPreflightRuntimeUninstall(managed, 'win32');
    assert.deepEqual(winPlan.kept, [{ path: absentAfterEmpty, reason: 'not active ownership' }]);
    assert.equal(winPlan.kept.some(item => item.reason === 'not receipt-owned'), false, 'CaseCheck.TS owns casecheck.ts on win32');
    const linuxPlan = planPreflightRuntimeUninstall(managed, 'linux');
    assert.equal(linuxPlan.kept.some(item => item.reason === 'not receipt-owned'), true);
  }
});

test('uninstall runtimeFoldersOf and applyPreflightRuntimeUninstall prefix checks group case-insensitively on win32 on any OS (R2-08)', t => {
  const root = makeTempRoot('preflight-uninstall-win32-folders-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lowerFolder = join(root, '.advanced-harness', 'preflight', 'opencode-global');
  const upperFolder = join(root.toUpperCase(), '.advanced-harness', 'preflight', 'opencode-global');
  const manifestPath = resolve(join(lowerFolder, 'runtime.json'));
  const digest = createHash('sha256').update('{"v":1}\n').digest('hex');

  // Two runtime.json entries whose parent folder differs only in home casing group into one folder on win32, two on linux.
  const groupingEvidence: ManagedFileEvidence[] = [
    { path: join(lowerFolder, 'runtime.json'), kind: 'preflight-runtime', before: { absent: true }, after: { digest } },
    { path: join(upperFolder, 'runtime.json'), kind: 'preflight-runtime', before: { absent: true }, after: { digest } },
  ];
  assert.equal(planPreflightRuntimeUninstall(groupingEvidence, 'win32').folders.length, 1);
  assert.equal(planPreflightRuntimeUninstall(groupingEvidence, 'linux').folders.length, 2);

  // applyPreflightRuntimeUninstall with file.path (real disk case) inside plan.folders[0] (uppercased home) works on win32.
  mkdirSync(lowerFolder, { recursive: true });
  writeFileSync(manifestPath, '{"v":1}\n');
  const syntheticWinPlan = {
    remove: [{ path: manifestPath, digest }],
    kept: [],
    folders: [upperFolder],
    actions: [],
  };
  const winApplied = applyPreflightRuntimeUninstall(syntheticWinPlan, 'win32');
  assert.deepEqual(winApplied.removed, [manifestPath]);
  assert.equal(winApplied.kept.some(item => item.reason === 'not under the runtime folder layout'), false);

  // On linux, differing folder case does not match canonicalManagedPath prefix.
  mkdirSync(lowerFolder, { recursive: true });
  writeFileSync(manifestPath, '{"v":1}\n');
  const linuxApplied = applyPreflightRuntimeUninstall(syntheticWinPlan, 'linux');
  assert.deepEqual(linuxApplied.removed, []);
  assert.deepEqual(linuxApplied.kept, [{ path: manifestPath, reason: 'not under the runtime folder layout' }]);
});
