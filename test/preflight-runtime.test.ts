import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { PREFLIGHT_RUNTIME_DOC, planPreflightRuntime } from '../src/preflight-runtime.ts';
import { runCli, unsupportedNodeMessage } from '../scripts/preflight.ts';
import { makeTempRoot } from './temp-directory.ts';

const repoRoot = resolve(import.meta.dirname, '..');
const stamp = { version: '9.9.9-test', commit: '0123456789abcdef0123456789abcdef01234567' };

function skipUnlessNode24(t: test.TestContext): boolean {
  if (Number(process.versions.node.split('.')[0]) === 24) return false;
  const reason = `requires Node.js 24; running ${process.versions.node}`;
  t.diagnostic(reason);
  t.skip(reason);
  return true;
}

function copyInstalledRuntime(runtime: string): string {
  const plan = planPreflightRuntime(repoRoot, stamp);
  for (const file of plan.files) {
    const target = join(runtime, ...file.relativePath.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    if (file.relativePath === 'package.json') writeFileSync(target, plan.packageJson);
    else copyFileSync(join(repoRoot, ...file.relativePath.split('/')), target);
  }
  writeFileSync(join(runtime, 'runtime.json'), plan.runtimeJson);
  return join(runtime, 'scripts', 'preflight.ts');
}
/** jsonc-parser 3.3.1 files that its `main` entry (lib/umd/main.js) loads through require(), plus package.json. */
const JSONC_PARSER_PLANNED_FILES = [
  'node_modules/jsonc-parser/lib/umd/impl/edit.js',
  'node_modules/jsonc-parser/lib/umd/impl/format.js',
  'node_modules/jsonc-parser/lib/umd/impl/parser.js',
  'node_modules/jsonc-parser/lib/umd/impl/scanner.js',
  'node_modules/jsonc-parser/lib/umd/impl/string-intern.js',
  'node_modules/jsonc-parser/lib/umd/main.js',
  'node_modules/jsonc-parser/package.json',
];

/** Independent tracer for the test: runtime import edges only (`import type` is erased), relative edges followed. */
function traceClosure(root: string, entry = 'scripts/preflight.ts'): { files: string[]; bare: Set<string> } {
  const files = new Set<string>();
  const bare = new Set<string>();
  const visit = (relativePath: string): void => {
    if (files.has(relativePath)) return;
    files.add(relativePath);
    const text = readFileSync(join(root, relativePath), 'utf8');
    const specifiers: string[] = [];
    for (const match of text.matchAll(/^\s*(import|export)\s+([^;]*?)\bfrom\s*['"]([^'"]+)['"]/gm)) {
      if (/^type\s/.test(match[2]!.trimStart())) continue;
      specifiers.push(match[3]!);
    }
    for (const match of text.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) specifiers.push(match[1]!);
    for (const specifier of specifiers) {
      if (!specifier.startsWith('.')) {
        bare.add(specifier);
        continue;
      }
      visit(relative(root, resolve(root, dirname(relativePath), specifier)).split('\\').join('/'));
    }
  };
  visit(entry);
  return { files: [...files].sort(), bare };
}

function listUnder(root: string, directory: string): string[] {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? listUnder(root, `${directory}/${entry.name}`) : [`${directory}/${entry.name}`]);
}

test('the static import closure of scripts/preflight.ts equals the planner file list', () => {
  const plan = planPreflightRuntime(repoRoot, stamp);
  const closure = traceClosure(repoRoot);
  assert.ok(closure.files.includes('scripts/preflight.ts'));
  const expected = [...new Set([...closure.files, PREFLIGHT_RUNTIME_DOC, ...listUnder(repoRoot, 'src/preflight'), 'package.json', ...JSONC_PARSER_PLANNED_FILES])].sort();
  assert.deepEqual(plan.files.map(file => file.relativePath), expected);
});

test('the planner includes the jsonc-parser package files it loads, with planner digests and sizes', () => {
  const plan = planPreflightRuntime(repoRoot, stamp);
  const planned = plan.files.filter(file => file.relativePath.startsWith('node_modules/'));
  assert.deepEqual(planned.map(file => file.relativePath), JSONC_PARSER_PLANNED_FILES);
  for (const file of planned) {
    const bytes = readFileSync(join(repoRoot, ...file.relativePath.split('/')));
    assert.deepEqual(file, { relativePath: file.relativePath, digest: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
  }
});

test('a checkout without node_modules/jsonc-parser fails planning with a clear error', () => {
  const checkout = makeTempRoot('preflight-no-jsonc-');
  try {
    cpSync(repoRoot, checkout, {
      recursive: true,
      filter: source => source !== join(repoRoot, 'node_modules') && source !== join(repoRoot, '.git'),
    });
    assert.throws(() => planPreflightRuntime(checkout, stamp), /jsonc-parser is not installed in this checkout; run npm install/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test('no static import closure file uses a dynamic import() or require() call', () => {
  const closure = traceClosure(repoRoot);
  const offenders = closure.files.filter(file => /\bimport\s*\(|\brequire\s*\(/.test(readFileSync(join(repoRoot, file), 'utf8')));
  assert.deepEqual(offenders, []);
});

test('the static import closure imports only jsonc-parser and Node built-ins, and no installer modules', () => {
  const closure = traceClosure(repoRoot);
  for (const specifier of closure.bare) assert.ok(specifier === 'jsonc-parser' || specifier.startsWith('node:'), specifier);
  assert.ok(closure.bare.has('jsonc-parser'));
  for (const excluded of ['src/project-setup.ts', 'src/native-installer.ts', 'src/receipt-lineage.ts', 'src/installation-receipt.ts', 'src/role-definitions.ts']) {
    assert.ok(!closure.files.includes(excluded), excluded);
  }
});

test('planner digests and sizes are stable for unchanged inputs and match the file bytes', () => {
  const first = planPreflightRuntime(repoRoot, stamp);
  const second = planPreflightRuntime(repoRoot, stamp);
  assert.deepEqual(second, first);
  const entry = first.files.find(file => file.relativePath === 'scripts/preflight.ts');
  const bytes = readFileSync(join(repoRoot, 'scripts', 'preflight.ts'));
  assert.deepEqual(entry, { relativePath: 'scripts/preflight.ts', digest: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
});

test('the runtime manifest records the stamp, file list with digests, the package pin, and the generated package.json', () => {
  const plan = planPreflightRuntime(repoRoot, stamp);
  const installed = JSON.parse(readFileSync(join(repoRoot, 'node_modules', 'jsonc-parser', 'package.json'), 'utf8')) as { version: string };
  assert.deepEqual(plan.manifest.stamp, stamp);
  assert.deepEqual(plan.manifest.dependencies, { 'jsonc-parser': installed.version });
  assert.deepEqual(plan.manifest.files, plan.files);
  assert.deepEqual(JSON.parse(plan.runtimeJson), plan.manifest);
  assert.equal(plan.packageJson, '{"private":true,"type":"module"}');
  assert.ok(plan.files.some(file => file.relativePath === 'src/preflight/gitleaks.toml'));
  assert.ok(plan.files.some(file => file.relativePath === PREFLIGHT_RUNTIME_DOC));
  assert.ok(!plan.files.some(file => file.relativePath === 'runtime.json'));
});

test('a copied runtime answers --version and --help from a folder outside any repository', t => {
  if (skipUnlessNode24(t)) return;
  const runtime = makeTempRoot('preflight-runtime-copy-');
  t.after(() => rmSync(runtime, { recursive: true, force: true }));
  const copiedScript = copyInstalledRuntime(runtime);

  const version = spawnSync(process.execPath, [copiedScript, '--version'], { cwd: runtime, encoding: 'utf8' });
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), `${stamp.version} (${stamp.commit})`);

  const help = spawnSync(process.execPath, [copiedScript, '--help'], { cwd: runtime, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /<preflight command> --version/);
});

test('a copied runtime executes a real --worktree preflight against a standalone linked task worktree with no harness checkout (F-11)', t => {
  if (skipUnlessNode24(t)) return;
  const runtime = makeTempRoot('preflight-runtime-exec-');
  const workspace = makeTempRoot('preflight-exec-repo-');
  t.after(() => {
    rmSync(runtime, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });
  const copiedScript = copyInstalledRuntime(runtime);
  const originBare = join(workspace, 'origin.git');
  const canonical = join(workspace, 'canonical');
  const worktrees = join(workspace, 'worktrees');
  const taskWorktree = join(worktrees, 'task-265');
  mkdirSync(originBare, { recursive: true });
  mkdirSync(join(canonical, 'src'), { recursive: true });
  mkdirSync(join(canonical, 'test'), { recursive: true });
  mkdirSync(join(workspace, 'memory'), { recursive: true });
  writeFileSync(join(workspace, 'memory', 'MEMORY.md'), '# Memory\n');
  mkdirSync(worktrees, { recursive: true });

  const git = (cwd: string, args: string[]) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  git(originBare, ['init', '--bare', '-b', 'main']);
  git(canonical, ['init', '-b', 'main']);
  git(canonical, ['config', 'user.name', 'Test User']);
  git(canonical, ['config', 'user.email', 'test@example.com']);
  git(canonical, ['remote', 'add', 'origin', originBare]);
  writeFileSync(
    join(canonical, 'AGENTS.md'),
    [
      '<!-- advanced-harness:project:start -->',
      '```json',
      JSON.stringify({
        version: 1,
        baseBranch: 'main',
        shell: 'bash',
        checks: {
          build: { status: 'unconfigured' },
          lint: { status: 'unconfigured' },
          unit: { status: 'unconfigured' },
          roborazzi: { status: 'unconfigured' },
          runtime: { status: 'unconfigured' },
          e2e: { status: 'unconfigured' },
        },
        device: { preference: 'ask' },
        worktreeDirectory: worktrees.replace(/\\/g, '/'),
        memoryPath: join(workspace, 'memory', 'MEMORY.md').replace(/\\/g, '/'),
      }),
      '```',
      '<!-- advanced-harness:project:end -->',
      '',
    ].join('\n')
  );
  writeFileSync(join(canonical, 'src', 'app.ts'), 'export const value = 1;\n');
  writeFileSync(join(canonical, 'test', 'app.test.ts'), 'export const tested = 1;\n');
  git(canonical, ['add', '.']);
  git(canonical, ['commit', '-m', 'initial']);
  git(canonical, ['push', '-u', 'origin', 'main']);
  git(canonical, ['remote', 'set-head', 'origin', 'main']);
  git(canonical, ['worktree', 'add', '-b', 'feat/265', taskWorktree, 'main']);
  git(taskWorktree, ['config', 'user.name', 'Test User']);
  git(taskWorktree, ['config', 'user.email', 'test@example.com']);
  writeFileSync(join(taskWorktree, 'src', 'app.ts'), 'export const value = 2;\n');
  writeFileSync(join(taskWorktree, 'test', 'app.test.ts'), 'export const tested = 2;\n');
  git(taskWorktree, ['add', '.']);
  git(taskWorktree, ['commit', '-m', 'task 265 change']);

  const run = spawnSync(
    process.execPath,
    [copiedScript, '--worktree', taskWorktree, '--base', 'main', '--task', '265', '--json'],
    { cwd: runtime, encoding: 'utf8' }
  );
  assert.equal(run.status, 0, `stderr:\n${run.stderr}\nstdout:\n${run.stdout}`);
  const parsed = JSON.parse(run.stdout) as { approved: boolean; blocking: string[]; checks: { id: string; status: string }[] };
  assert.equal(parsed.approved, true, run.stdout);
  assert.deepEqual(parsed.blocking, []);
  assert.ok(parsed.checks.some(check => check.id === 'worktree-boundary' && check.status === 'pass'), run.stdout);
});

test('a copied runtime prints [dirty local changes] for a dirty stamp on --version (R4-04)', t => {
  if (skipUnlessNode24(t)) return;
  const runtime = makeTempRoot('preflight-runtime-dirty-');
  t.after(() => rmSync(runtime, { recursive: true, force: true }));
  const dirtyStamp = { version: stamp.version, commit: stamp.commit, dirty: true };
  const plan = planPreflightRuntime(repoRoot, dirtyStamp);
  for (const file of plan.files) {
    const target = join(runtime, ...file.relativePath.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    if (file.relativePath === 'package.json') writeFileSync(target, plan.packageJson);
    else copyFileSync(join(repoRoot, ...file.relativePath.split('/')), target);
  }
  writeFileSync(join(runtime, 'runtime.json'), plan.runtimeJson);
  const version = spawnSync(process.execPath, [join(runtime, 'scripts', 'preflight.ts'), '--version'], { cwd: runtime, encoding: 'utf8' });
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), `${dirtyStamp.version} (${dirtyStamp.commit}) [dirty local changes]`);
});

test('--version prints the deps-provided stamp and runs no preflight', async () => {
  const output: string[] = [];
  const error: string[] = [];
  const code = await runCli(['--version'], {
    runPreflight: (async () => { throw new Error('preflight must not run for --version'); }) as never,
    output: message => output.push(message),
    error: message => error.push(message),
    version: () => 'stamp-line',
  });
  assert.equal(code, 0);
  assert.deepEqual(output, ['stamp-line']);
  assert.deepEqual(error, []);
});

test('the Node.js major version check requires 24 and names the running version otherwise', () => {
  assert.equal(unsupportedNodeMessage('24.2.0'), undefined);
  assert.match(unsupportedNodeMessage('22.11.0') ?? '', /Unsupported Node\.js 22\.11\.0: preflight requires Node\.js 24/);
  assert.match(unsupportedNodeMessage('25.0.0') ?? '', /Unsupported Node\.js 25\.0\.0/);
});
