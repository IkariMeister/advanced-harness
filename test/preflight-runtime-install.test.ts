import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { makeTempRoot } from './temp-directory.ts';
import { runInstallerFlow } from '../src/installer-flow.ts';
import { loadNativeDefinitions, parseConfiguration } from '../src/native-installer.ts';
import { applyPreflightRuntimeDeployment, planPreflightRuntimeDeployment, planPreflightRuntimeUninstall, preflightRuntimeFolder, preflightRuntimeStatus, prepareOpenCodePreflightRuntime, preparePreflightRuntime, resolveOpenCodePreflightCommand, resolvePreflightCommand, type PreflightRuntimeScope } from '../src/preflight-runtime-install.ts';
import { PREFLIGHT_RUNTIME_DOC, planPreflightRuntime, sha256Hex } from '../src/preflight-runtime.ts';
import { canonicalManagedPath } from '../src/installation-receipt.ts';
import { discoverReceiptChain, validateV2Receipt, type ManagedFileEvidence, type V2Receipt } from '../src/receipt-lineage.ts';
import type { HostId } from '../src/host-registry.ts';
import { projectId } from '../src/shared-locations.ts';

const repoRoot = resolve(import.meta.dirname, '..');
const agentsDirectory = join(repoRoot, 'agents');
const stamp = { version: '9.9.9-test', commit: '0123456789abcdef0123456789abcdef01234567' };
const commit = 'c'.repeat(40);
const runCommand = (_executable: string, args: readonly string[]) => args[0] === 'rev-parse' ? commit : '';
/** jsonc-parser 3.3.1 files planned from the checkout's node_modules (the entry's require() closure plus package.json). */
const JSONC_PARSER_RUNTIME_FILES = [
  'node_modules/jsonc-parser/lib/umd/impl/edit.js',
  'node_modules/jsonc-parser/lib/umd/impl/format.js',
  'node_modules/jsonc-parser/lib/umd/impl/parser.js',
  'node_modules/jsonc-parser/lib/umd/impl/scanner.js',
  'node_modules/jsonc-parser/lib/umd/impl/string-intern.js',
  'node_modules/jsonc-parser/lib/umd/main.js',
  'node_modules/jsonc-parser/package.json',
];

/** Relative file paths under a directory, sorted. Missing directories have no files. */
function listFiles(root: string, relative = ''): string[] {
  const directory = join(root, relative);
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const next = relative ? `${relative}/${entry.name}` : entry.name;
    return entry.isDirectory() ? listFiles(root, next) : [next];
  }).sort();
}

function answers(question: string): string {
  if (question.startsWith('Query the live OpenCode')) return 'no';
  if (question.startsWith('Type install')) return 'install';
  if (/^(lead|operator|external|researcher|planner|implementer|reviewer|qa): model/.test(question)) return 'local/model#low';
  if (/^(lead|operator|external|researcher|planner|implementer|reviewer|qa): reasoning/.test(question)) return '-';
  return question.startsWith('Install workflow slash commands') || question.startsWith('Make Lead') || question.startsWith('Also set') || question.startsWith('Replace') ? 'no' : '';
}

const verified = async () => ({ ok: true, checks: [] } as never);

test('the runtime folder is computed from host, scope, project ID, and home with forward slashes on every OS', () => {
  assert.equal(preflightRuntimeFolder({ host: 'opencode', scope: 'global', home: '/example/home' }), '/example/home/.advanced-harness/preflight/opencode-global');
  assert.equal(
    preflightRuntimeFolder({ host: 'opencode', scope: 'project', projectId: 'harness-0a1b2c3d', home: '/example/home' }),
    '/example/home/.advanced-harness/preflight/opencode-project-harness-0a1b2c3d'
  );
  assert.equal(preflightRuntimeFolder({ host: 'opencode', scope: 'global', home: 'C:\\example\\home\\' }), 'C:/example/home/.advanced-harness/preflight/opencode-global');
  assert.equal(preflightRuntimeFolder({ host: 'opencode', scope: 'global', home: 'C:/example/home' }), 'C:/example/home/.advanced-harness/preflight/opencode-global');
  const windows = preflightRuntimeFolder({ host: 'opencode', scope: 'project', projectId: 'p-1', home: 'C:\\example\\home' });
  assert.ok(!windows.includes('\\'), windows);
  assert.equal(preflightRuntimeFolder({ host: 'opencode', scope: 'project', projectId: 'p-1', home: 'C:\\example\\home' }), windows, 'deterministic');
  for (const home of ['relative/home', '']) {
    assert.throws(() => preflightRuntimeFolder({ host: 'opencode', scope: 'global', home }), /absolute path/, JSON.stringify(home));
  }
  assert.throws(() => preflightRuntimeFolder({ host: 'opencode', scope: 'project', projectId: 'bad id', home: '/example/home' }), /project ID/);
  assert.throws(() => preflightRuntimeFolder({ host: 'Open Code' as never, scope: 'global', home: '/example/home' }), /host/);
});

test('the runtime folder follows ADR-014 D2 for claude-code, codex, antigravity, and opencode in each scope', () => {
  const home = '/example/home';
  const base = `${home}/.advanced-harness/preflight`;
  const cases: { host: HostId; scope: PreflightRuntimeScope; projectId?: string; folder: string }[] = [
    { host: 'claude-code', scope: 'project', projectId: 'harness-0a1b2c3d', folder: 'claude-code-project-harness-0a1b2c3d' },
    { host: 'claude-code', scope: 'global', folder: 'claude-code-global' },
    { host: 'codex', scope: 'global', folder: 'codex-global' },
    { host: 'antigravity', scope: 'project', projectId: 'harness-0a1b2c3d', folder: 'antigravity-project-harness-0a1b2c3d' },
    { host: 'antigravity', scope: 'global', folder: 'antigravity-global' },
    { host: 'opencode', scope: 'project', projectId: 'harness-0a1b2c3d', folder: 'opencode-project-harness-0a1b2c3d' },
    { host: 'opencode', scope: 'global', folder: 'opencode-global' },
  ];
  for (const item of cases) {
    const folder = preflightRuntimeFolder({ host: item.host, scope: item.scope, ...(item.projectId ? { projectId: item.projectId } : {}), home });
    assert.equal(folder, `${base}/${item.folder}`, `${item.host} ${item.scope}`);
  }
});

test('the uninstall folder pattern accepts the ADR-014 D2 folder of every host and scope and rejects other names', () => {
  const home = '/example/home';
  const names = [
    'claude-code-project-harness-0a1b2c3d', 'claude-code-global', 'codex-global',
    'antigravity-project-harness-0a1b2c3d', 'antigravity-global', 'opencode-project-harness-0a1b2c3d', 'opencode-global',
  ];
  const runtimeEntry = (folder: string): ManagedFileEvidence => ({
    path: `${folder}/runtime.json`, kind: 'preflight-runtime', before: { absent: true }, after: { digest: 'a'.repeat(64) },
  });
  for (const name of names) {
    const folder = `${home}/.advanced-harness/preflight/${name}`;
    assert.deepEqual(planPreflightRuntimeUninstall([runtimeEntry(folder)]).folders, [folder], name);
  }
  for (const name of ['Codex-global', 'codex-local', 'codex', 'opencode-project-']) {
    const folder = `${home}/.advanced-harness/preflight/${name}`;
    assert.deepEqual(planPreflightRuntimeUninstall([runtimeEntry(folder)]).folders, [], name);
  }
});

test('resolvePreflightCommand gives each host its folder and the installed command, and requires a project for project scope', () => {
  const home = '/example/home';
  const project = '/example/project';
  for (const host of ['claude-code', 'codex', 'antigravity', 'opencode'] as const) {
    for (const scope of ['global', 'project'] as const) {
      const folder = `${home}/.advanced-harness/preflight/${host}-${scope}${scope === 'project' ? `-${projectId(project)}` : ''}`;
      const resolved = resolvePreflightCommand({ host, home, scope, ...(scope === 'project' ? { project } : {}) });
      assert.deepEqual(resolved, { folder, command: `node "${folder}/scripts/preflight.ts"` }, `${host} ${scope}`);
    }
  }
  assert.throws(() => resolvePreflightCommand({ host: 'codex', home, scope: 'project' }), /requires a project directory/);
  assert.throws(() => resolvePreflightCommand({ host: 'claude-code', home: 'relative/home', scope: 'global' }), /absolute path/);
});

test('host opencode output of the host-aware functions is unchanged from the OpenCode functions', () => {
  const home = '/example/home';
  for (const scope of ['global', 'project'] as const) {
    const project = scope === 'project' ? '/example/project' : undefined;
    const input = { home, scope, ...(project ? { project } : {}) };
    const legacy = resolveOpenCodePreflightCommand(input);
    assert.deepEqual(resolvePreflightCommand({ host: 'opencode', ...input }), legacy, scope);
    assert.equal(legacy.folder, `${home}/.advanced-harness/preflight/opencode-${scope}${project ? `-${projectId(project)}` : ''}`, scope);
    assert.equal(legacy.command, `node "${legacy.folder}/scripts/preflight.ts"`, scope);
  }
  const prepared = preparePreflightRuntime({ host: 'opencode', home, scope: 'global', harnessRoot: repoRoot, stamp });
  assert.deepEqual(prepared, prepareOpenCodePreflightRuntime({ home, scope: 'global', harnessRoot: repoRoot, stamp }));
});

test('the OpenCode global folder and installed command match literal values for fixed homes, independent of the shared folder code', () => {
  const posix = resolveOpenCodePreflightCommand({ home: '/example/home', scope: 'global' });
  assert.equal(posix.folder, '/example/home/.advanced-harness/preflight/opencode-global');
  assert.equal(posix.command, 'node "/example/home/.advanced-harness/preflight/opencode-global/scripts/preflight.ts"');
  assert.deepEqual(resolvePreflightCommand({ host: 'opencode', home: '/example/home', scope: 'global' }), posix);

  const windows = resolveOpenCodePreflightCommand({ home: 'C:/example/home', scope: 'global' });
  assert.equal(windows.folder, 'C:/example/home/.advanced-harness/preflight/opencode-global');
  assert.equal(windows.command, 'node "C:/example/home/.advanced-harness/preflight/opencode-global/scripts/preflight.ts"');
  assert.equal(preflightRuntimeFolder({ host: 'opencode', scope: 'global', home: 'C:/example/home' }), windows.folder);
});

test('preparePreflightRuntime for a host without a runtime deployment computes folder, command, and plan and writes nothing', () => {
  const home = makeTempRoot('preflight-prepare-host-home-');
  try {
    const prepared = preparePreflightRuntime({ host: 'claude-code', home, scope: 'global', harnessRoot: repoRoot, stamp });
    assert.ok(prepared.folder.endsWith('/.advanced-harness/preflight/claude-code-global'), prepared.folder);
    assert.equal(prepared.command, `node "${prepared.folder}/scripts/preflight.ts"`);
    assert.deepEqual(prepared.plan, prepareOpenCodePreflightRuntime({ home, scope: 'global', harnessRoot: repoRoot, stamp }).plan);
    assert.equal(existsSync(prepared.folder), false, 'nothing is written');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('prepare computes the project folder from the project ID and the installed command without writing', t => {
  const home = makeTempRoot('preflight-prepare-home-');
  const project = makeTempRoot('preflight-prepare-project-');
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(project, { recursive: true, force: true }); });
  const prepared = prepareOpenCodePreflightRuntime({ home, scope: 'project', project, harnessRoot: repoRoot, stamp });
  const folder = preflightRuntimeFolder({ host: 'opencode', scope: 'project', projectId: projectId(project), home });
  assert.equal(prepared.folder, folder);
  assert.equal(prepared.command, `node "${folder}/scripts/preflight.ts"`);
  assert.deepEqual(listFiles(home), []);
  assert.throws(() => prepareOpenCodePreflightRuntime({ home, scope: 'project', harnessRoot: repoRoot, stamp }), /requires a project directory/);
});

test('the planned runtime files are written with the planner digests and no other files', t => {
  const home = makeTempRoot('preflight-write-home-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const folder = preflightRuntimeFolder({ host: 'opencode', scope: 'global', home });
  const plan = planPreflightRuntime(repoRoot, stamp);
  const deployment = planPreflightRuntimeDeployment(plan, repoRoot, folder);
  assert.equal(deployment.hasWrites, true);
  assert.ok(deployment.files.every(file => file.status === 'new'));
  applyPreflightRuntimeDeployment(deployment);
  assert.deepEqual(listFiles(folder), [...plan.files.map(file => file.relativePath), 'runtime.json'].sort());
  for (const file of plan.files) {
    assert.equal(sha256Hex(readFileSync(join(folder, ...file.relativePath.split('/')))), file.digest, file.relativePath);
  }
  assert.equal(readFileSync(join(folder, 'package.json'), 'utf8'), plan.packageJson);
  assert.equal(readFileSync(join(folder, 'runtime.json'), 'utf8'), plan.runtimeJson);
  assert.ok(existsSync(join(folder, PREFLIGHT_RUNTIME_DOC)));
  assert.ok(existsSync(join(folder, 'node_modules', 'jsonc-parser', 'package.json')));
  for (const relativePath of JSONC_PARSER_RUNTIME_FILES) {
    const planned = plan.files.find(file => file.relativePath === relativePath);
    assert.ok(planned, relativePath);
    assert.equal(sha256Hex(readFileSync(join(folder, ...relativePath.split('/')))), planned.digest, relativePath);
  }
});

test('the written runtime folder resolves jsonc-parser from its own node_modules through the package main entry', t => {
  const home = makeTempRoot('preflight-resolve-home-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const folder = preflightRuntimeFolder({ host: 'opencode', scope: 'global', home });
  const plan = planPreflightRuntime(repoRoot, stamp);
  applyPreflightRuntimeDeployment(planPreflightRuntimeDeployment(plan, repoRoot, folder));
  const packageDirectory = join(folder, 'node_modules', 'jsonc-parser');
  const pkg = JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8')) as { version: string; main: string; exports?: unknown };
  assert.equal(plan.manifest.dependencies['jsonc-parser'], pkg.version);
  assert.equal(pkg.exports, undefined);
  const main = resolve(packageDirectory, pkg.main);
  assert.equal(relative(packageDirectory, main).split(sep)[0], 'lib');
  assert.ok(existsSync(main), main);
  const mainRelative = relative(folder, main).split(sep).join('/');
  const planned = plan.files.find(file => file.relativePath === mainRelative);
  assert.ok(planned, mainRelative);
  assert.equal(sha256Hex(readFileSync(main)), planned.digest);
  const requires = [...readFileSync(main, 'utf8').matchAll(/\brequire\(\s*['"](\.[^'"]+)['"]\s*\)/g)].map(match => match[1]!);
  assert.ok(requires.length > 0);
  for (const specifier of requires) {
    const target = resolve(dirname(main), `${specifier}.js`);
    assert.ok(existsSync(target), `${specifier} -> ${target}`);
    assert.ok(plan.files.some(file => file.relativePath === relative(folder, target).split(sep).join('/')), specifier);
  }
});

test('re-planning unchanged files writes nothing; a new stamp replaces only owned unmodified files and keeps the first baseline', t => {
  const home = makeTempRoot('preflight-replace-home-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const folder = preflightRuntimeFolder({ host: 'opencode', scope: 'global', home });
  const plan = planPreflightRuntime(repoRoot, stamp);
  const first = planPreflightRuntimeDeployment(plan, repoRoot, folder);
  applyPreflightRuntimeDeployment(first);
  const unchanged = planPreflightRuntimeDeployment(plan, repoRoot, folder, first.evidence);
  assert.equal(unchanged.hasWrites, false);
  assert.ok(unchanged.files.every(file => file.status === 'identical'));

  const newer = planPreflightRuntime(repoRoot, { ...stamp, commit: 'f'.repeat(40) });
  const replaced = planPreflightRuntimeDeployment(newer, repoRoot, folder, first.evidence);
  assert.deepEqual(replaced.files.filter(file => file.status !== 'identical').map(file => file.relativePath), ['runtime.json']);
  const manifest = replaced.evidence.find(entry => entry.path.endsWith('runtime.json'));
  assert.deepEqual(manifest?.before, { absent: true }, 'the first baseline is kept');
  applyPreflightRuntimeDeployment(replaced);
  assert.equal(readFileSync(join(folder, 'runtime.json'), 'utf8'), newer.runtimeJson);
  // An outdated file is replaced by rename: no temporary file is left in the folder, and the mode stays 0o600.
  assert.deepEqual(listFiles(folder), [...newer.files.map(file => file.relativePath), 'runtime.json'].sort(), 'no temporary files are left behind');
  if (process.platform !== 'win32') assert.equal(statSync(join(folder, 'runtime.json')).mode & 0o777, 0o600);
});

test('preflightRuntimeStatus reports a missing, unmatched, or present runtime folder without writing anything', t => {
  const home = makeTempRoot('preflight-status-home-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const folder = preflightRuntimeFolder({ host: 'opencode', scope: 'global', home });
  const plan = planPreflightRuntime(repoRoot, stamp);
  assert.equal(preflightRuntimeStatus(folder, []), 'missing');
  const deployment = planPreflightRuntimeDeployment(plan, repoRoot, folder);
  applyPreflightRuntimeDeployment(deployment);
  assert.equal(preflightRuntimeStatus(folder, []), 'unmatched', 'files on disk with no receipt entries are not owned');
  assert.equal(preflightRuntimeStatus(folder, deployment.evidence), 'present');
  writeFileSync(join(folder, 'scripts', 'preflight.ts'), 'edited locally\n');
  assert.equal(preflightRuntimeStatus(folder, deployment.evidence), 'unmatched', 'a modified owned file does not match its digest');
  assert.equal(readFileSync(join(folder, 'scripts', 'preflight.ts'), 'utf8'), 'edited locally\n');
});

test('an existing runtime file that is not an unmodified owned copy is refused and nothing is changed', t => {
  const home = makeTempRoot('preflight-refuse-home-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const folder = preflightRuntimeFolder({ host: 'opencode', scope: 'global', home });
  const plan = planPreflightRuntime(repoRoot, stamp);
  const first = planPreflightRuntimeDeployment(plan, repoRoot, folder);
  applyPreflightRuntimeDeployment(first);
  writeFileSync(join(folder, 'scripts', 'preflight.ts'), 'edited locally\n');
  assert.throws(() => planPreflightRuntimeDeployment(plan, repoRoot, folder, first.evidence), /locally modified or not owned/);
  assert.throws(() => planPreflightRuntimeDeployment(plan, repoRoot, folder, []), /locally modified or not owned/);
  assert.equal(readFileSync(join(folder, 'scripts', 'preflight.ts'), 'utf8'), 'edited locally\n');
});

test('runtime receipt entries are preflight-runtime with an absent before-state and a digest-only after-state', () => {
  const folder = preflightRuntimeFolder({ host: 'opencode', scope: 'global', home: '/example/home' });
  const plan = planPreflightRuntime(repoRoot, stamp);
  const deployment = planPreflightRuntimeDeployment(plan, repoRoot, folder);
  assert.equal(deployment.evidence.length, plan.files.length + 1, 'every planned file plus runtime.json');
  for (const entry of deployment.evidence) {
    assert.equal(entry.kind, 'preflight-runtime');
    assert.deepEqual(entry.before, { absent: true });
    assert.deepEqual(Object.keys(entry.after), ['digest']);
    assert.match((entry.after as { digest: string }).digest, /^[a-f0-9]{64}$/);
  }
  // Match the root package.json by its exact path: node_modules/jsonc-parser/package.json also ends with package.json.
  const packageEntry = deployment.evidence.find(entry => entry.path === resolve(join(folder, 'package.json')));
  assert.ok(packageEntry, 'root package.json has a receipt entry');
  assert.equal((packageEntry?.after as { digest: string }).digest, sha256Hex(Buffer.from('{"private":true,"type":"module"}')));
  const serialized = JSON.stringify(deployment.evidence);
  assert.ok(!serialized.includes('"content"') && !serialized.includes('contentBase64'), 'no content is stored');
});

test('update mode reports a locally modified or unowned runtime file as a replacement candidate and writes it only when confirmed (#265 U3.2)', t => {
  const home = makeTempRoot('preflight-update-candidate-home-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const folder = preflightRuntimeFolder({ host: 'opencode', scope: 'global', home });
  const plan = planPreflightRuntime(repoRoot, stamp);
  const first = planPreflightRuntimeDeployment(plan, repoRoot, folder);
  applyPreflightRuntimeDeployment(first);
  const script = join(folder, 'scripts', 'preflight.ts');
  writeFileSync(script, 'edited locally\n');

  const update = planPreflightRuntimeDeployment(plan, repoRoot, folder, first.evidence, { mode: 'update' });
  assert.equal(update.files.find(file => file.relativePath === 'scripts/preflight.ts')?.status, 'modified');
  // Every other planned file, runtime.json included, is owned and unchanged.
  assert.equal(update.files.filter(file => file.status === 'identical').length, plan.files.length, 'the other owned files are unchanged');
  assert.equal(update.hasWrites, true);
  assert.equal(readFileSync(script, 'utf8'), 'edited locally\n', 'planning writes nothing');
  assert.throws(() => applyPreflightRuntimeDeployment(update), /replacement was not confirmed; nothing was written/);
  assert.equal(readFileSync(script, 'utf8'), 'edited locally\n', 'an unconfirmed replacement writes nothing');
  applyPreflightRuntimeDeployment(update, { replaceCandidates: true });
  assert.equal(sha256Hex(readFileSync(script)), plan.files.find(file => file.relativePath === 'scripts/preflight.ts')!.digest);

  // A runtime.json that is not in the receipt is foreign: no digest is active, so it is a candidate with its prior digest recorded.
  const withoutManifest = first.evidence.filter(entry => !entry.path.endsWith('runtime.json'));
  const foreign = planPreflightRuntimeDeployment(plan, repoRoot, folder, withoutManifest, { mode: 'update' });
  const manifest = foreign.files.find(file => file.relativePath === 'runtime.json');
  assert.equal(manifest?.status, 'foreign');
  assert.deepEqual(foreign.evidence.find(entry => entry.path === manifest?.path)?.before, { digest: manifest?.currentDigest });
  assert.throws(() => applyPreflightRuntimeDeployment(foreign), /replacement was not confirmed/);
});

test('install mode still refuses a foreign or locally modified runtime file, with nothing written (#265 U3.2)', t => {
  const home = makeTempRoot('preflight-install-refuse-home-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const folder = preflightRuntimeFolder({ host: 'opencode', scope: 'global', home });
  const plan = planPreflightRuntime(repoRoot, stamp);
  const first = planPreflightRuntimeDeployment(plan, repoRoot, folder);
  applyPreflightRuntimeDeployment(first);
  const withoutManifest = first.evidence.filter(entry => !entry.path.endsWith('runtime.json'));
  const before = listFiles(home);
  assert.throws(() => planPreflightRuntimeDeployment(plan, repoRoot, folder, withoutManifest), /locally modified or not owned/);
  assert.throws(() => planPreflightRuntimeDeployment(plan, repoRoot, folder, withoutManifest, { mode: 'install' }), /locally modified or not owned/);
  assert.deepEqual(listFiles(home), before);
});

test('a non-OpenCode runtime without a harness version stamp stops before any write (ADR-014 D3, #265 H6)', t => {
  const home = makeTempRoot('preflight-stamp-home-');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const missing of [undefined, { version: '', commit: 'c'.repeat(40) }, { version: '1.0.0', commit: ' ' }]) {
    assert.throws(() => preparePreflightRuntime({ host: 'codex', home, scope: 'global', harnessRoot: repoRoot, stamp: missing as never }), /requires a harness version stamp/);
  }
  assert.deepEqual(listFiles(home), []);
  assert.equal(existsSync(join(home, '.advanced-harness')), false);
});

test('validateV2Receipt accepts the preflight-runtime kind and still rejects unknown kinds', () => {
  const folder = preflightRuntimeFolder({ host: 'opencode', scope: 'global', home: '/example/home' });
  const evidence = planPreflightRuntimeDeployment(planPreflightRuntime(repoRoot, stamp), repoRoot, folder).evidence;
  const target = resolve('example', 'opencode.jsonc');
  const receipt = {
    version: 2, id: '0f8fad5b-d9cb-469f-a165-000000000001', target, complete: true, status: 'complete', provenance: 'installer',
    changes: [], createdContainers: [], predecessor: null, permissions: [], managedFiles: evidence,
  };
  assert.doesNotThrow(() => validateV2Receipt(receipt, target));
  assert.throws(() => validateV2Receipt({ ...receipt, managedFiles: [{ ...evidence[0], kind: 'unknown' }] }, target), /Invalid managedFiles evidence item/);
});

test('an unfilled operator placeholder stops the OpenCode install before any file is written', async t => {
  const root = makeTempRoot('preflight-unfilled-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  mkdirSync(project);
  const agents = join(root, 'agents');
  cpSync(agentsDirectory, agents, { recursive: true });
  const lead = join(agents, 'lead.md');
  writeFileSync(lead, readFileSync(lead, 'utf8').replace(/description: .+/, 'description: "Run {{harness-preflight}} first"'));
  const before = listFiles(root);
  await assert.rejects(runInstallerFlow({ scope: 'project', project }, {
    ask: async question => answers(question), output: () => {}, error: () => {}, home: root,
    recoveryDirectory: join(root, 'recovery'), agentsDirectory: agents, verify: verified, printReport: () => {}, runCommand,
  }), /Unfilled preflight placeholder/);
  assert.deepEqual(listFiles(root), before);
  assert.equal(existsSync(join(root, '.advanced-harness')), false);
});

test('a forbidden character in the install home stops the OpenCode install before any file is written', async t => {
  const root = makeTempRoot('preflight-forbidden-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  mkdirSync(project);
  const home = join(root, 'home$dir');
  mkdirSync(home);
  const before = listFiles(root);
  await assert.rejects(runInstallerFlow({ scope: 'project', project }, {
    ask: async question => answers(question), output: () => {}, error: () => {}, home,
    recoveryDirectory: join(root, 'recovery'), verify: verified, printReport: () => {}, runCommand,
  }), /Unsafe preflight path/);
  assert.deepEqual(listFiles(root), before);
  assert.equal(existsSync(join(home, '.advanced-harness')), false);
});

test('the OpenCode install loads Operator with the installed command and the saved permissions use that path', async t => {
  const root = makeTempRoot('preflight-compile-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  mkdirSync(project);
  const received: (string | undefined)[] = [];
  const code = await runInstallerFlow({ scope: 'project', project }, {
    ask: async question => answers(question), output: () => {}, error: () => {}, home: root,
    recoveryDirectory: join(root, 'recovery'), verify: verified, printReport: () => {}, runCommand,
    loadDefinitions: (directory: string, preflightCommand?: string) => {
      received.push(preflightCommand);
      return loadNativeDefinitions(directory, preflightCommand);
    },
  });
  assert.equal(code, 0);
  const folder = preflightRuntimeFolder({ host: 'opencode', scope: 'project', projectId: projectId(project), home: root });
  const command = `node "${folder}/scripts/preflight.ts"`;
  assert.deepEqual(received, [command]);
  const config = parseConfiguration(readFileSync(join(project, 'opencode.jsonc'), 'utf8'), 'opencode.jsonc');
  const permissions = (config.agents as Record<string, { permissions: { action: string; resource: string; effect: string }[] }>).operator!.permissions;
  assert.ok(permissions.some(rule => rule.action === 'shell' && rule.resource === `${command} *` && rule.effect === 'allow'));
  assert.ok(!permissions.some(rule => rule.resource.includes('npm run harness:preflight')));
});

test('an OpenCode install writes the runtime folder and records digest-only preflight-runtime receipt entries; a repeat install writes nothing', async t => {
  const root = makeTempRoot('preflight-e2e-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  mkdirSync(project);
  const recovery = join(root, 'recovery');
  const install = async (output: string[]) => runInstallerFlow({ scope: 'project', project }, {
    ask: async question => answers(question), output: text => output.push(text), error: text => output.push(text), home: root,
    recoveryDirectory: recovery, verify: verified, printReport: () => {}, runCommand,
  });
  assert.equal(await install([]), 0);

  const config = join(project, 'opencode.jsonc');
  const receipt = discoverReceiptChain(recovery, config, 'opencode').head!.receipt as V2Receipt;
  const folder = preflightRuntimeFolder({ host: 'opencode', scope: 'project', projectId: projectId(project), home: root });
  const plan = planPreflightRuntime(repoRoot, receipt.harnessVersion!);
  const managed = (receipt.managedFiles ?? []).filter(entry => entry.kind === 'preflight-runtime');
  const expectedPaths = [...plan.files.map(file => file.relativePath), 'runtime.json'].map(relative => resolve(join(folder, ...relative.split('/')))).sort();
  assert.deepEqual(managed.map(entry => entry.path).sort(), expectedPaths);
  for (const entry of managed) {
    assert.deepEqual(entry.before, { absent: true });
    assert.deepEqual(Object.keys(entry.after), ['digest']);
  }
  for (const file of plan.files) {
    const entry = managed.find(item => item.path === resolve(join(folder, ...file.relativePath.split('/'))));
    assert.equal((entry?.after as { digest: string } | undefined)?.digest, file.digest, file.relativePath);
  }
  assert.deepEqual(listFiles(folder), [...plan.files.map(file => file.relativePath), 'runtime.json'].sort());

  const output: string[] = [];
  assert.equal(await install(output), 0);
  const expectedCount = plan.files.length + 1;
  assert.ok(output.some(line => line.includes(`(0 new, 0 replaced, ${expectedCount} unchanged)`)), output.join('\n'));
});

test('an owned npm preflight rule from before ADR-014 is replaced without a prompt and shown in the preview (D7)', async t => {
  const root = makeTempRoot('preflight-d7-replace-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  mkdirSync(project);
  const recovery = join(root, 'recovery');
  const base = { home: root, recoveryDirectory: recovery, verify: verified, printReport: () => {}, runCommand };
  // The previous install wrote the npm form: the loader ignores the installed command, as the default loader did.
  assert.equal(await runInstallerFlow({ scope: 'project', project }, {
    ...base, ask: async question => answers(question), output: () => {}, error: () => {}, loadDefinitions: (directory: string) => loadNativeDefinitions(directory),
  }), 0);
  const output: string[] = [];
  assert.equal(await runInstallerFlow({ scope: 'project', project }, {
    ...base,
    ask: async question => {
      if (question.startsWith('Remove obsolete owned')) throw new Error(`Unexpected prompt: ${question}`);
      return answers(question);
    },
    output: text => output.push(text), error: text => output.push(text),
  }), 0, output.join('\n'));
  const folder = preflightRuntimeFolder({ host: 'opencode', scope: 'project', projectId: projectId(project), home: root });
  const command = `node "${folder}/scripts/preflight.ts"`;
  const config = parseConfiguration(readFileSync(join(project, 'opencode.jsonc'), 'utf8'), 'opencode.jsonc');
  const permissions = (config.agents as Record<string, { permissions: { action: string; resource: string; effect: string }[] }>).operator!.permissions;
  assert.ok(!permissions.some(rule => rule.resource.startsWith('npm run harness:preflight')), 'the exact previous npm rules are removed');
  assert.ok(permissions.some(rule => rule.action === 'shell' && rule.resource === `${command} *` && rule.effect === 'allow'));
  assert.ok(output.some(line => line.startsWith('Replaced previous npm preflight permission for operator (ADR-014 D7)')), output.join('\n'));
});

test('after: { absent: true } is not active ownership across plan, install, update, and status (F-04)', t => {
  const root = makeTempRoot('preflight-absent-after-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = preflightRuntimeFolder({ host: 'opencode', scope: 'global', home: root });
  const plan = planPreflightRuntime(repoRoot, stamp);
  const manifestPath = resolve(join(folder, 'runtime.json'));
  const scriptPath = resolve(join(folder, 'scripts', 'preflight.ts'));
  mkdirSync(dirname(scriptPath), { recursive: true });
  writeFileSync(manifestPath, plan.runtimeJson);
  writeFileSync(scriptPath, 'left on disk\n');

  const priorWithAbsentScript: ManagedFileEvidence[] = [
    { path: manifestPath, kind: 'preflight-runtime', before: { absent: true }, after: { digest: sha256Hex(Buffer.from(plan.runtimeJson, 'utf8')) } },
    { path: scriptPath, kind: 'preflight-runtime', before: { digest: 'b'.repeat(64) }, after: { absent: true } },
  ];

  assert.throws(
    () => planPreflightRuntimeDeployment(plan, repoRoot, folder, priorWithAbsentScript, { mode: 'install' }),
    /not owned by this install/
  );
  const updated = planPreflightRuntimeDeployment(plan, repoRoot, folder, priorWithAbsentScript, { mode: 'update' });
  const scriptEntry = updated.files.find(file => file.relativePath === 'scripts/preflight.ts')!;
  assert.equal(scriptEntry.status, 'foreign', 'an absent after-state is treated as foreign, not modified owned');
  assert.equal(preflightRuntimeStatus(folder, priorWithAbsentScript), 'unmatched');
});

test('a zero-byte file is distinct from an absent file in deployment planning and status (F-04)', t => {
  const root = makeTempRoot('preflight-zero-byte-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = preflightRuntimeFolder({ host: 'opencode', scope: 'global', home: root });
  const plan = planPreflightRuntime(repoRoot, stamp);
  const initial = planPreflightRuntimeDeployment(plan, repoRoot, folder, [], { mode: 'install' });
  applyPreflightRuntimeDeployment(initial);

  const scriptPath = resolve(join(folder, 'scripts', 'preflight.ts'));
  const emptyDigest = sha256Hex(Buffer.alloc(0));
  const priorZeroByte: ManagedFileEvidence[] = initial.evidence.map(entry =>
    resolve(entry.path) === scriptPath ? { ...entry, before: { digest: emptyDigest } } : entry
  );
  // Zero-byte file on disk vs { absent: true } after-state is not treated as missing.
  writeFileSync(scriptPath, '');
  assert.equal(preflightRuntimeStatus(folder, initial.evidence), 'unmatched');
  const updateZero = planPreflightRuntimeDeployment(plan, repoRoot, folder, priorZeroByte, { mode: 'update' });
  const zeroScript = updateZero.files.find(file => file.relativePath === 'scripts/preflight.ts')!;
  assert.equal(zeroScript.status, 'modified');
  assert.equal(zeroScript.currentDigest, emptyDigest);

  // Absent file after deletion is planned as `new` (and { absent: true } before-state is distinct from { digest: emptyDigest }).
  rmSync(scriptPath);
  const updateMissing = planPreflightRuntimeDeployment(plan, repoRoot, folder, priorZeroByte, { mode: 'update' });
  const missingScript = updateMissing.files.find(file => file.relativePath === 'scripts/preflight.ts')!;
  assert.equal(missingScript.status, 'new');
  const evidence = updateMissing.evidence.find(item => resolve(item.path) === scriptPath)!;
  assert.deepEqual(evidence.before, { absent: true });
});

function isCaseInsensitiveFs(directory: string): boolean {
  writeFileSync(join(directory, '.case-probe.txt'), '');
  return existsSync(join(directory, '.CASE-PROBE.TXT'));
}

test('platform-aware canonical path identity treats differently cased runtime entries as owned on win32 and distinct on linux (F-04, R2-01)', t => {
  const root = makeTempRoot('preflight-case-id-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = preflightRuntimeFolder({ host: 'opencode', scope: 'global', home: root });
  const plan = planPreflightRuntime(repoRoot, stamp);
  const initial = planPreflightRuntimeDeployment(plan, repoRoot, folder, [], { mode: 'install' });
  applyPreflightRuntimeDeployment(initial);

  assert.equal(canonicalManagedPath('/home/Ada/Runtime.JSON', 'win32'), canonicalManagedPath('/home/ada/runtime.json', 'win32'));
  assert.notEqual(canonicalManagedPath('/home/Ada/Runtime.json', 'linux'), canonicalManagedPath('/home/ada/runtime.json', 'linux'));

  const alternateCaseManaged: ManagedFileEvidence[] = initial.evidence.map(entry =>
    entry.path.endsWith('preflight.ts')
      ? { ...entry, path: entry.path.replace(/preflight\.ts$/, 'Preflight.TS') }
      : entry.path.endsWith('runtime.json')
        ? { ...entry, path: entry.path.replace(/runtime\.json$/, 'Runtime.JSON') }
        : entry
  );

  // planPreflightRuntimeDeployment checks planned lowercase paths on disk and matches receipt keys by platform canonical identity,
  // so this win32 vs linux assertion runs identically on Linux CI as well as macOS and Windows.
  const winUpdate = planPreflightRuntimeDeployment(plan, repoRoot, folder, alternateCaseManaged, { mode: 'update', platform: 'win32' });
  assert.equal(winUpdate.files.find(file => file.relativePath === 'scripts/preflight.ts')?.status, 'identical');
  const linuxUpdate = planPreflightRuntimeDeployment(plan, repoRoot, folder, alternateCaseManaged, { mode: 'update', platform: 'linux' });
  assert.equal(linuxUpdate.files.find(file => file.relativePath === 'scripts/preflight.ts')?.status, 'foreign');

  assert.equal(preflightRuntimeStatus(folder, alternateCaseManaged, 'linux'), 'unmatched');
  if (isCaseInsensitiveFs(root)) {
    // preflightRuntimeStatus calls existsSync/readFileSync on entry.path directly, so mismatched disk vs receipt casing
    // can only resolve when the host filesystem itself is case-insensitive.
    assert.equal(preflightRuntimeStatus(folder, alternateCaseManaged, 'win32'), 'present');
  }
});

test('OpenCode install runtime failure paths and post-runtime save failure retain/recover pending receipts cleanly (R3-01, R3-02)', async t => {
  // 1. Clean before-write failure in installer-flow rolls back pending receipt.
  const preRoot = makeTempRoot('preflight-install-prefail-');
  t.after(() => rmSync(preRoot, { recursive: true, force: true }));
  const preProject = join(preRoot, 'project');
  const preRecovery = join(preRoot, 'recovery');
  mkdirSync(preProject);
  await assert.rejects(
    runInstallerFlow({ scope: 'project', project: preProject }, {
      ask: async question => answers(question),
      output: () => {},
      error: () => {},
      home: preRoot,
      recoveryDirectory: preRecovery,
      verify: verified,
      printReport: () => {},
      runCommand,
      applyPreflightRuntime: () => { throw new Error('simulated pre-write runtime failure'); },
    }),
    /simulated pre-write runtime failure/
  );
  assert.equal(readdirSync(preRecovery).some(file => file.endsWith('.json') && JSON.parse(readFileSync(join(preRecovery, file), 'utf8')).status === 'pending'), false);

  // 2. Partial runtime write failure retains pending recovery evidence and names recovery steps.
  const partRoot = makeTempRoot('preflight-install-partfail-');
  t.after(() => rmSync(partRoot, { recursive: true, force: true }));
  const partProject = join(partRoot, 'project');
  const partRecovery = join(partRoot, 'recovery');
  mkdirSync(partProject);
  const partErrors: string[] = [];
  await assert.rejects(
    runInstallerFlow({ scope: 'project', project: partProject }, {
      ask: async question => answers(question),
      output: () => {},
      error: msg => partErrors.push(msg),
      home: partRoot,
      recoveryDirectory: partRecovery,
      verify: verified,
      printReport: () => {},
      runCommand,
      applyPreflightRuntime: deployment => {
        mkdirSync(deployment.folder, { recursive: true });
        writeFileSync(join(deployment.folder, 'runtime.json'), 'partial\n');
        throw new Error('simulated partial runtime failure');
      },
    }),
    /simulated partial runtime failure/
  );
  const partFolder = preflightRuntimeFolder({ host: 'opencode', scope: 'project', projectId: projectId(partProject), home: partRoot });
  assert.ok(partErrors.some(line => line.includes('pending recovery evidence retained at') && line.includes(partFolder) && line.includes(partRecovery)), partErrors.join('\n'));
  assert.ok(readdirSync(partRecovery).some(file => file.endsWith('.json') && JSON.parse(readFileSync(join(partRecovery, file), 'utf8')).status === 'pending'));

  // 3. deps.save throwing after runtime write retains pending recovery evidence and reports exact recovery steps (R3-01).
  const saveRoot = makeTempRoot('preflight-install-savefail-');
  t.after(() => rmSync(saveRoot, { recursive: true, force: true }));
  const saveProject = join(saveRoot, 'project');
  const saveRecovery = join(saveRoot, 'recovery');
  mkdirSync(saveProject);
  const saveErrors: string[] = [];
  await assert.rejects(
    runInstallerFlow({ scope: 'project', project: saveProject }, {
      ask: async question => answers(question),
      output: () => {},
      error: msg => saveErrors.push(msg),
      home: saveRoot,
      recoveryDirectory: saveRecovery,
      verify: verified,
      printReport: () => {},
      runCommand,
      save: () => { throw new Error('simulated save failure after runtime'); },
    }),
    /simulated save failure after runtime/
  );
  const saveFolder = preflightRuntimeFolder({ host: 'opencode', scope: 'project', projectId: projectId(saveProject), home: saveRoot });
  assert.ok(saveErrors.some(line => line.includes('pending recovery evidence retained at') && line.includes(saveFolder) && line.includes(saveRecovery)), saveErrors.join('\n'));
  assert.ok(readdirSync(saveRecovery).some(file => file.endsWith('.json') && JSON.parse(readFileSync(join(saveRecovery, file), 'utf8')).status === 'pending'));
});
