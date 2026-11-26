import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import type { HarnessVersionStamp } from './receipt-lineage.ts';

/**
 * Pure planner for the installed preflight runtime (ADR-012). It reads the harness checkout and returns the
 * files, the generated package.json text, and the runtime.json manifest. It never writes; copying is a separate step.
 */
export const PREFLIGHT_RUNTIME_ENTRY = 'scripts/preflight.ts';
export const PREFLIGHT_RUNTIME_DOC = 'docs/preflight.md';
export const PREFLIGHT_RUNTIME_PACKAGE_JSON_PATH = 'package.json';
export const PREFLIGHT_RUNTIME_PACKAGE_JSON = '{"private":true,"type":"module"}';
export const PREFLIGHT_RUNTIME_MANIFEST_PATH = 'runtime.json';
const PREFLIGHT_DIRECTORY = 'src/preflight';
const RUNTIME_DEPENDENCY = 'jsonc-parser';
const RUNTIME_DEPENDENCY_DIRECTORY = `node_modules/${RUNTIME_DEPENDENCY}`;
const REQUIRE_EDGE = /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;

export type RuntimeFile = { relativePath: string; digest: string; bytes: number };
export type RuntimeManifest = {
  schema: 1;
  stamp: HarnessVersionStamp;
  dependencies: Record<string, string>;
  files: RuntimeFile[];
};
export type PreflightRuntimePlan = {
  /** Every runtime file except runtime.json itself, sorted by relativePath. Digests cover package.json's generated text. */
  files: RuntimeFile[];
  /** Generated package.json text. */
  packageJson: string;
  /** Manifest object for runtime.json; `files` is the same list as `files` above. */
  manifest: RuntimeManifest;
  /** Serialized runtime.json text for `manifest`. */
  runtimeJson: string;
};
export type RuntimeClosure = { files: string[]; bareImports: string[] };

// Runtime (non-type) import edges. `import type` is erased and therefore not an edge.
const FROM_IMPORT = /^[ \t]*(?:import|export)\s+(type\s+)?([^;'"()=]*?)\bfrom\s*['"]([^'"]+)['"]/gm;
const SIDE_EFFECT_IMPORT = /^[ \t]*import\s+['"]([^'"]+)['"]/gm;

/** Module specifiers that the runtime evaluates. Type-only statements are excluded. */
export function runtimeSpecifiers(text: string): string[] {
  const specifiers: string[] = [];
  for (const match of text.matchAll(FROM_IMPORT)) {
    if (!match[1]) specifiers.push(match[3]!);
  }
  for (const match of text.matchAll(SIDE_EFFECT_IMPORT)) specifiers.push(match[1]!);
  return specifiers;
}

const toPosix = (path: string): string => path.split(sep).join('/');

/** Static import closure of the runtime entry point. Relative edges are followed; bare specifiers are reported. */
export function traceRuntimeClosure(harnessRoot: string, entry = PREFLIGHT_RUNTIME_ENTRY): RuntimeClosure {
  const root = resolve(harnessRoot);
  const files = new Set<string>();
  const bareImports = new Set<string>();
  const visit = (relativePath: string): void => {
    if (files.has(relativePath)) return;
    files.add(relativePath);
    const text = readFileSync(join(root, relativePath), 'utf8');
    for (const specifier of runtimeSpecifiers(text)) {
      if (!specifier.startsWith('.')) {
        bareImports.add(specifier);
        continue;
      }
      const target = toPosix(relative(root, resolve(root, dirname(relativePath), specifier)));
      if (!existsSync(join(root, target))) throw new Error(`Unresolved preflight runtime import '${specifier}' in ${relativePath}.`);
      visit(target);
    }
  };
  visit(entry);
  return { files: [...files].sort(compare), bareImports: [...bareImports].sort(compare) };
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function listFiles(root: string, relativeDirectory: string): string[] {
  const listed: string[] = [];
  for (const entry of readdirSync(join(root, relativeDirectory), { withFileTypes: true })) {
    const relativePath = `${relativeDirectory}/${entry.name}`;
    if (entry.isDirectory()) listed.push(...listFiles(root, relativePath));
    else if (entry.isFile()) listed.push(relativePath);
  }
  return listed;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const isFile = (path: string): boolean => existsSync(path) && statSync(path).isFile();

/** Resolves a relative module specifier inside a package to a package-relative posix path. */
function resolvePackageModule(packageDirectory: string, fromDirectory: string, specifier: string): string {
  const base = posix.join(fromDirectory, specifier);
  if (base === '..' || base.startsWith('../') || posix.isAbsolute(base)) throw new Error(`${RUNTIME_DEPENDENCY} module '${specifier}' resolves outside the package.`);
  for (const candidate of [base, `${base}.js`, `${base}/index.js`]) {
    if (isFile(join(packageDirectory, ...candidate.split('/')))) return candidate;
  }
  throw new Error(`Unresolved ${RUNTIME_DEPENDENCY} module '${specifier}'; the package does not contain it.`);
}

/** Package-relative files that the `main` entry loads through relative require() calls, sorted and deterministic. */
function installedRuntimeModuleFiles(packageDirectory: string, main: string): string[] {
  const visited = new Set<string>();
  const visit = (file: string): void => {
    if (visited.has(file)) return;
    visited.add(file);
    const text = readFileSync(join(packageDirectory, ...file.split('/')), 'utf8');
    for (const match of text.matchAll(REQUIRE_EDGE)) {
      const specifier = match[1]!;
      if (!specifier.startsWith('.')) throw new Error(`${RUNTIME_DEPENDENCY} file ${file} requires non-relative module '${specifier}'; the preflight runtime cannot include it.`);
      visit(resolvePackageModule(packageDirectory, posix.dirname(file), specifier));
    }
  };
  visit(resolvePackageModule(packageDirectory, '', main));
  return [...visited].sort(compare);
}

type InstalledRuntimeDependency = {
  /** The version pinned by this checkout's installed package. */
  version: string;
  /** Checkout-relative paths (under node_modules/jsonc-parser/): package.json plus the files the main entry loads. */
  files: string[];
};

/**
 * Reads the installed jsonc-parser package from the checkout. Throws when it is missing, so the planner fails before
 * any write. Only the `main` entry is supported; an `exports` map is refused rather than partially planned.
 */
function installedRuntimeDependency(root: string): InstalledRuntimeDependency {
  const packageDirectory = join(root, ...RUNTIME_DEPENDENCY_DIRECTORY.split('/'));
  const path = join(packageDirectory, 'package.json');
  if (!isFile(path)) throw new Error(`${RUNTIME_DEPENDENCY} is not installed in this checkout; run npm install before planning the preflight runtime.`);
  const pkg = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown; main?: unknown; exports?: unknown };
  if (typeof pkg.version !== 'string' || !pkg.version) throw new Error(`${path} has no version.`);
  if (pkg.exports !== undefined) throw new Error(`${RUNTIME_DEPENDENCY} declares an exports map; the preflight runtime planner supports only the main entry.`);
  const main = typeof pkg.main === 'string' && pkg.main ? pkg.main : 'index.js';
  const files = [
    `${RUNTIME_DEPENDENCY_DIRECTORY}/package.json`,
    ...installedRuntimeModuleFiles(packageDirectory, main).map(file => `${RUNTIME_DEPENDENCY_DIRECTORY}/${file}`),
  ];
  return { version: pkg.version, files };
}

/** Plans the preflight runtime files and manifest for a checkout. Pure with respect to the filesystem: no writes. */
export function planPreflightRuntime(harnessRoot: string, stamp: HarnessVersionStamp): PreflightRuntimePlan {
  const root = resolve(harnessRoot);
  const closure = traceRuntimeClosure(root);
  const dependency = installedRuntimeDependency(root);
  const sourcePaths = new Set<string>([...closure.files, PREFLIGHT_RUNTIME_DOC, ...listFiles(root, PREFLIGHT_DIRECTORY), ...dependency.files]);
  const packageJsonBytes = Buffer.from(PREFLIGHT_RUNTIME_PACKAGE_JSON, 'utf8');
  const files: RuntimeFile[] = [
    { relativePath: PREFLIGHT_RUNTIME_PACKAGE_JSON_PATH, digest: sha256Hex(packageJsonBytes), bytes: packageJsonBytes.length },
    ...[...sourcePaths].map(relativePath => {
      const bytes = readFileSync(join(root, relativePath));
      return { relativePath, digest: sha256Hex(bytes), bytes: bytes.length };
    }),
  ].sort((a, b) => compare(a.relativePath, b.relativePath));
  const manifest: RuntimeManifest = {
    schema: 1,
    stamp: { version: stamp.version, commit: stamp.commit, ...(stamp.dirty ? { dirty: true } : {}) },
    dependencies: { [RUNTIME_DEPENDENCY]: dependency.version },
    files,
  };
  return {
    files,
    packageJson: PREFLIGHT_RUNTIME_PACKAGE_JSON,
    manifest,
    runtimeJson: `${JSON.stringify(manifest, null, 2)}\n`,
  };
}
