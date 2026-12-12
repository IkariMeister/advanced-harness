import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, sep } from 'node:path';
import { assertSafeFilesystemPath, canonicalManagedPath } from './installation-receipt.ts';
import { checkPreflightCommand, installedPreflightCommand } from './role-definitions.ts';
import { PREFLIGHT_RUNTIME_MANIFEST_PATH, PREFLIGHT_RUNTIME_PACKAGE_JSON_PATH, planPreflightRuntime, sha256Hex, type PreflightRuntimePlan } from './preflight-runtime.ts';
import { projectId } from './shared-locations.ts';
import type { HostId } from './host-registry.ts';
import { discoverReceiptChain, isLineageReceipt, type HarnessVersionStamp, type ManagedFileEvidence } from './receipt-lineage.ts';

/**
 * Installed preflight runtime writes (ADR-014). The planner in preflight-runtime.ts only reads the checkout; this
 * module computes the per-install folder and writes the planned files into it after the install is confirmed.
 */

/** Install scope used in the runtime folder name (ADR-014 D2). */
export type PreflightRuntimeScope = 'project' | 'global';

const absolutePosixPath = /^(?:\/|[A-Za-z]:\/)/;
const hostToken = /^[a-z][a-z0-9-]*$/;
const projectIdToken = /^[A-Za-z0-9_-]+$/;

/**
 * Per-install runtime folder outside any repository (ADR-014 D2):
 * `<home>/.advanced-harness/preflight/<host>-<scope>[-<project ID>]`.
 * Pure string computation. The home directory is an input so tests can use a temporary home, and the result uses
 * forward slashes with the same layout on macOS, Linux, and Windows. Backslashes in `home` are converted.
 */
export function preflightRuntimeFolder(input: { host: HostId; scope: PreflightRuntimeScope; projectId?: string; home: string }): string {
  if (!hostToken.test(input.host)) throw new Error(`Invalid preflight runtime host: ${String(input.host)}`);
  if (input.scope !== 'project' && input.scope !== 'global') throw new Error(`Invalid preflight runtime scope: ${String(input.scope)}`);
  if (input.projectId !== undefined && !projectIdToken.test(input.projectId)) throw new Error('Invalid preflight runtime project ID.');
  if (!input.home) throw new Error('Preflight runtime home must be an absolute path.');
  const home = input.home.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!absolutePosixPath.test(`${home}/`)) throw new Error('Preflight runtime home must be an absolute path.');
  const suffix = input.projectId === undefined ? '' : `-${input.projectId}`;
  return `${home}/.advanced-harness/preflight/${input.host}-${input.scope}${suffix}`;
}

/** A host's installed preflight runtime: folder, installed command, and planner output. Nothing is written. */
export type PreflightRuntime = {
  /** Forward-slash runtime folder, e.g. `<home>/.advanced-harness/preflight/<host>-project-<project ID>`. */
  folder: string;
  /** Installed Operator command: `node "<folder>/scripts/preflight.ts"`. */
  command: string;
  /** Planner output for the checkout. Nothing has been written when this is returned. */
  plan: PreflightRuntimePlan;
};

export type OpenCodePreflightRuntime = PreflightRuntime;

/**
 * Computes the runtime folder, the installed command, and the planner output for a host without writing anything.
 * A forbidden folder path or an unsafe command throws here. The caller passes `command` to the role loader, which
 * performs the placeholder substitution check, so a failure at any of these steps happens before the first write.
 * Host `opencode` delegates to `prepareOpenCodePreflightRuntime`.
 */
export function preparePreflightRuntime(input: { host: HostId; home: string; scope: PreflightRuntimeScope; project?: string; harnessRoot: string; stamp: HarnessVersionStamp }): PreflightRuntime {
  if (input.host === 'opencode') return prepareOpenCodePreflightRuntime(input);
  // ADR-014 D3 (#265 H6): a non-OpenCode runtime is stamped with the harness version. A missing stamp stops before any write.
  const stamp = input.stamp as Partial<HarnessVersionStamp> | undefined;
  if (!stamp || typeof stamp.version !== 'string' || !stamp.version.trim() || typeof stamp.commit !== 'string' || !stamp.commit.trim()) {
    throw new Error(`Preflight runtime for ${String(input.host)} requires a harness version stamp (version and commit). The stamp is missing; nothing was written.`);
  }
  const { folder, command } = resolvePreflightCommand(input);
  const plan = planPreflightRuntime(input.harnessRoot, input.stamp);
  return { folder, command, plan };
}

/** The OpenCode form of `preparePreflightRuntime`. Same inputs, outputs, and throws. */
export function prepareOpenCodePreflightRuntime(input: { home: string; scope: PreflightRuntimeScope; project?: string; harnessRoot: string; stamp: HarnessVersionStamp }): OpenCodePreflightRuntime {
  const { folder, command } = resolveOpenCodePreflightCommand(input);
  const plan = planPreflightRuntime(input.harnessRoot, input.stamp);
  return { folder, command, plan };
}

/** The runtime folder for a host and scope. Throws when a project-scope folder has no project directory. Pure. */
function runtimeFolderFor(host: HostId, input: { home: string; scope: PreflightRuntimeScope; project?: string }): string {
  if (input.scope === 'project' && input.project === undefined) throw new Error('Project-scope preflight runtime requires a project directory.');
  return preflightRuntimeFolder({
    host,
    scope: input.scope,
    ...(input.scope === 'project' && input.project !== undefined ? { projectId: projectId(input.project) } : {}),
    home: input.home,
  });
}

/**
 * The runtime folder and installed Operator command for a host and scope. Pure: reads and writes nothing and does not
 * read the checkout. Host `opencode` delegates to `resolveOpenCodePreflightCommand`.
 */
export function resolvePreflightCommand(input: { host: HostId; home: string; scope: PreflightRuntimeScope; project?: string }): { folder: string; command: string } {
  if (input.host === 'opencode') return resolveOpenCodePreflightCommand(input);
  const folder = runtimeFolderFor(input.host, input);
  const command = installedPreflightCommand(folder);
  checkPreflightCommand(command);
  return { folder, command };
}

/**
 * The OpenCode runtime folder and installed Operator command for a scope. Pure: reads and writes nothing and does not
 * read the checkout. Install, update, and deploy-prompts all use it, so the command in the prompt text and in the
 * permission patterns is the one the install wrote (ADR-014 D2, D7).
 */
export function resolveOpenCodePreflightCommand(input: { home: string; scope: PreflightRuntimeScope; project?: string }): { folder: string; command: string } {
  const folder = runtimeFolderFor('opencode', input);
  const command = installedPreflightCommand(folder);
  checkPreflightCommand(command);
  return { folder, command };
}

export type PreflightRuntimeFileDeployment = {
  relativePath: string;
  /** Absolute native path of the target file. */
  path: string;
  /** Digest of the planned bytes (the same digest the planner reports; package.json and runtime.json included). */
  digest: string;
  content: Buffer;
  /**
   * new: absent on disk. identical: owned and unchanged. outdated: owned, unmodified, and replaced by this deployment.
   * modified (update mode only): owned by this install, but the on-disk bytes differ from the recorded digest.
   * foreign (update mode only): on disk and not owned by this install (no active receipt digest).
   * modified and foreign are replacement candidates: they are written only when the caller passes `replaceCandidates`.
   */
  status: 'new' | 'identical' | 'outdated' | 'modified' | 'foreign';
  /** Digest of the on-disk file observed at planning time (every status except new). */
  currentDigest?: string;
};

export type PreflightRuntimeDeployment = {
  folder: string;
  files: PreflightRuntimeFileDeployment[];
  /** Digest-only managed entries, one per runtime file. No content is stored. */
  evidence: ManagedFileEvidence[];
  hasWrites: boolean;
};

/**
 * install (default): a locally modified or foreign file throws before any write (ADR-014 D5 install rule).
 * update: such a file is reported as a replacement candidate (`modified` or `foreign`) and nothing throws.
 */
export type PreflightRuntimePlanOptions = { mode?: 'install' | 'update'; platform?: NodeJS.Platform };

const replacementCandidate = (file: PreflightRuntimeFileDeployment): boolean => file.status === 'modified' || file.status === 'foreign';

export interface ConfirmPreflightRuntimeInput {
  runtime: PreflightRuntime;
  deployment: PreflightRuntimeDeployment;
  mode: 'install' | 'update';
  ask: (question: string, defaultValue?: string) => Promise<string>;
  output: (message: string) => void;
}

export interface ConfirmPreflightRuntimeResult {
  proceed: boolean;
  replaceCandidates: boolean;
  hasWrites: boolean;
}

/**
 * Prints the shared preflight runtime preview and, on update with replacement candidates (`modified` or `foreign`),
 * asks once with default No (ADR-014 D5, #265 H2). Any answer other than y/yes cancels the whole update with no writes.
 */
export async function confirmPreflightRuntimeUpdate(input: ConfirmPreflightRuntimeInput): Promise<ConfirmPreflightRuntimeResult> {
  const { runtime, deployment, mode, ask, output } = input;
  output(`\nPreflight runtime: ${runtime.folder}`);
  output(`  Operator command: ${runtime.command}`);
  for (const file of deployment.files) output(`  ${formatPreflightRuntimeFileLine(file)}`);
  const candidates = deployment.files.filter(replacementCandidate);
  const replaceCandidates = candidates.length > 0;
  if (mode === 'update' && replaceCandidates) {
    let answer: string;
    try {
      answer = await ask(
        `Replace ${candidates.length} locally modified or unowned preflight runtime file(s) in ${runtime.folder} with the harness copy? The replaced bytes are not backed up. (Enter/no cancels the whole update)`,
        'no'
      );
    } catch {
      throw new Error('Preflight runtime update cancelled because an interactive prompt was rejected or closed; no changes made.');
    }
    if (!/^(y|yes)$/i.test(answer.trim())) {
      output('Update cancelled: the locally modified or unowned preflight runtime files were not replaced, so the update was stopped before any change. No files, backups, or receipts were modified.');
      return { proceed: false, replaceCandidates: false, hasWrites: deployment.hasWrites };
    }
  }
  return { proceed: true, replaceCandidates, hasWrites: deployment.hasWrites };
}

/**
 * True when every file the deployment planned to write is still in its exact pre-write state on disk.
 * Used on write failure to distinguish an untouched runtime folder from a partial write.
 */
export function preflightRuntimeFilesUnchanged(deployment: PreflightRuntimeDeployment): boolean {
  for (const file of deployment.files) {
    if (file.status === 'identical') continue;
    const exists = existsSync(file.path);
    if (file.status === 'new') {
      if (exists) return false;
      continue;
    }
    if (!exists || sha256Hex(readFileSync(file.path)) !== file.currentDigest) return false;
  }
  return true;
}

/**
 * True when no runtime write started or every file the deployment planned to write is still in its pre-write state.
 * Shared across install and update flows to distinguish an untouched runtime folder from a partial write.
 */
export function isPreflightRuntimeUnchanged(deployment: PreflightRuntimeDeployment | undefined, writeStarted: boolean): boolean {
  return !writeStarted || !deployment || preflightRuntimeFilesUnchanged(deployment);
}

/**
 * Shared partial-failure recovery message across install and update flows (R4-02).
 * Names both the runtime folder and pending receipt path with concrete recovery steps.
 */
export function formatPartialRuntimeRecoveryMessage(targetLabel: string, runtimeFolder: string, receiptPath: string): string {
  return `${targetLabel} writes may have partially succeeded; pending recovery evidence retained at ${receiptPath}. To recover: inspect ${runtimeFolder} (only unowned or modified files block a rerun), resolve the pending receipt at ${receiptPath} (see docs/installation.md), then rerun.`;
}

/** One preview line for a planned preflight runtime file (ADR-014 D5, #265 H1). Pure formatting, shared by every host. */
export function formatPreflightRuntimeFileLine(file: PreflightRuntimeFileDeployment): string {
  switch (file.status) {
    case 'new': return `write (new): ${file.path}`;
    case 'outdated': return `replace (owned, unmodified, outdated): ${file.path}`;
    case 'identical': return `keep (owned, unchanged): ${file.path}`;
    case 'modified': return `replace only if confirmed (owned, locally modified): ${file.path}`;
    case 'foreign': return `replace only if confirmed (not owned by this install): ${file.path}`;
  }
}

/** The planned runtime files plus runtime.json, with the bytes that will be written. Re-checks the planner digests. */
function runtimeSources(plan: PreflightRuntimePlan, harnessRoot: string): { relativePath: string; digest: string; content: Buffer }[] {
  const sources = plan.files.map(file => {
    const content = file.relativePath === PREFLIGHT_RUNTIME_PACKAGE_JSON_PATH
      ? Buffer.from(plan.packageJson, 'utf8')
      : readFileSync(join(harnessRoot, ...file.relativePath.split('/')));
    if (content.length !== file.bytes || sha256Hex(content) !== file.digest) throw new Error(`Preflight runtime source changed after planning: ${file.relativePath}`);
    return { relativePath: file.relativePath, digest: file.digest, content };
  });
  const manifest = Buffer.from(plan.runtimeJson, 'utf8');
  sources.push({ relativePath: PREFLIGHT_RUNTIME_MANIFEST_PATH, digest: sha256Hex(manifest), content: manifest });
  return sources;
}

/**
 * Plans the runtime writes for an install or an update. Reads only. A file that exists on disk is replaced only when the
 * install already owns it (prior receipt evidence) and its digest is unchanged. Otherwise install mode throws before any
 * write; update mode reports the file as a replacement candidate (`modified` or `foreign`) for an explicit answer.
 */
export function planPreflightRuntimeDeployment(plan: PreflightRuntimePlan, harnessRoot: string, folder: string, priorManagedFiles: readonly ManagedFileEvidence[] = [], options: PreflightRuntimePlanOptions = {}): PreflightRuntimeDeployment {
  const safeFolder = assertSafeFilesystemPath(folder, 'directory');
  const updating = options.mode === 'update';
  const platform = options.platform ?? process.platform;
  const owned = new Map<string, ManagedFileEvidence>();
  for (const entry of priorManagedFiles) if (entry.kind === 'preflight-runtime') owned.set(canonicalManagedPath(entry.path, platform), entry);
  const files = runtimeSources(plan, harnessRoot).map((source): PreflightRuntimeFileDeployment => {
    const path = assertSafeFilesystemPath(join(safeFolder, ...source.relativePath.split('/')), 'file');
    const base = { relativePath: source.relativePath, path, digest: source.digest, content: source.content };
    if (!existsSync(path)) return { ...base, status: 'new' };
    const prior = owned.get(canonicalManagedPath(path, platform));
    const priorDigest = prior && !('absent' in prior.after) ? prior.after.digest : undefined;
    const currentDigest = sha256Hex(readFileSync(path));
    if (priorDigest === undefined || currentDigest !== priorDigest) {
      if (!updating) {
        throw new Error(`Preflight runtime file is locally modified or not owned by this install; nothing was written: ${path}. Move or delete it by hand, then rerun install.`);
      }
      return { ...base, status: priorDigest === undefined ? 'foreign' : 'modified', currentDigest };
    }
    return { ...base, status: source.digest === priorDigest ? 'identical' : 'outdated', currentDigest };
  });
  const evidence: ManagedFileEvidence[] = files.map((file): ManagedFileEvidence => {
    const prior = owned.get(canonicalManagedPath(file.path, platform));
    let before: ManagedFileEvidence['before'];
    if (file.status === 'new') before = { absent: true };
    else if (file.status === 'foreign' && (prior === undefined || 'absent' in prior.before)) {
      // A foreign file had content before this install touched it: record its digest as the before-state (digest only).
      before = file.currentDigest === undefined ? { absent: true } : { digest: file.currentDigest };
    } else before = prior === undefined ? { absent: true } : structuredClone(prior.before);
    return { path: file.path, kind: 'preflight-runtime', before, after: { digest: file.digest } };
  });
  return { folder: safeFolder, files, evidence, hasWrites: files.some(file => file.status !== 'identical') };
}

/**
 * Re-checks the planned state immediately before writing. A new file must still be absent; an owned file must still
 * have the digest observed at planning time. A replacement candidate (`modified` or `foreign`) is refused unless the
 * caller has explicitly approved its replacement. Throws without writing anything.
 */
export function preflightPreflightRuntimeDeployment(deployment: PreflightRuntimeDeployment, options: { replaceCandidates?: boolean } = {}): void {
  assertSafeFilesystemPath(deployment.folder, 'directory');
  for (const file of deployment.files) {
    assertSafeFilesystemPath(file.path, 'file');
    if (replacementCandidate(file) && options.replaceCandidates !== true) {
      throw new Error(`Preflight runtime replacement was not confirmed; nothing was written: ${file.path}`);
    }
    const exists = existsSync(file.path);
    if (file.status === 'new') {
      if (exists) throw new Error(`Preflight runtime file was created concurrently before deployment: ${file.path}`);
      continue;
    }
    if (!exists || sha256Hex(readFileSync(file.path)) !== file.currentDigest) {
      throw new Error(`Preflight runtime file changed concurrently before deployment: ${file.path}`);
    }
  }
}

/**
 * Replaces an owned file without truncating it in place: the bytes go to a new temporary file in the same directory,
 * which is then renamed over the target. A failure leaves the previous file in place and removes the temporary file.
 */
function replaceFileAtomically(path: string, content: Buffer): void {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* the temporary file may not exist */ }
    throw error;
  }
}

/**
 * Writes the planned runtime files. Identical files are skipped. Runs the pre-write check first; replacement candidates
 * are written only with `replaceCandidates` (the caller's explicit confirmation).
 */
export function applyPreflightRuntimeDeployment(deployment: PreflightRuntimeDeployment, options: { replaceCandidates?: boolean } = {}): { writtenPaths: string[] } {
  preflightPreflightRuntimeDeployment(deployment, options);
  const writtenPaths: string[] = [];
  for (const file of deployment.files) {
    if (file.status === 'identical') continue;
    try {
      assertSafeFilesystemPath(dirname(file.path), 'directory');
      mkdirSync(dirname(file.path), { recursive: true, mode: 0o700 });
      if (file.status === 'new') writeFileSync(file.path, file.content, { flag: 'wx', mode: 0o600 });
      else replaceFileAtomically(file.path, file.content);
      writtenPaths.push(file.path);
    } catch (error) {
      throw new Error(`Preflight runtime deployment partially completed; written: ${writtenPaths.join(', ') || '(none)'}. Cause: ${String(error)}`);
    }
  }
  return { writtenPaths };
}

/**
 * `missing`: the folder has no runtime manifest. `unmatched`: the receipt has no preflight-runtime entry for the manifest,
 * or an owned runtime file under the folder is absent or differs from its recorded digest. `present`: every owned runtime
 * file under the folder matches. Reads only. Doctor reports it; update plans its runtime writes with
 * `planPreflightRuntimeDeployment` and writes them only after preview and confirmation (ADR-014 D5, #265 H1).
 */
export type PreflightRuntimeStatus = 'present' | 'missing' | 'unmatched';

export function preflightRuntimeStatus(folder: string, priorManagedFiles: readonly ManagedFileEvidence[], platform: NodeJS.Platform = process.platform): PreflightRuntimeStatus {
  const manifest = join(folder, ...PREFLIGHT_RUNTIME_MANIFEST_PATH.split('/'));
  if (!existsSync(manifest)) return 'missing';
  const root = `${canonicalManagedPath(folder, platform)}${sep}`;
  const owned = priorManagedFiles.filter(entry => entry.kind === 'preflight-runtime' && canonicalManagedPath(entry.path, platform).startsWith(root));
  const manifestPath = canonicalManagedPath(manifest, platform);
  if (!owned.some(entry => canonicalManagedPath(entry.path, platform) === manifestPath)) return 'unmatched';
  for (const entry of owned) {
    if ('absent' in entry.after) return 'unmatched';
    try {
      if (!existsSync(entry.path) || sha256Hex(readFileSync(entry.path)) !== entry.after.digest) return 'unmatched';
    } catch {
      return 'unmatched';
    }
  }
  return 'present';
}

/** Why a runtime file stays in place during uninstall. Every kept file is reported. */
export type PreflightRuntimeKeepReason =
  | 'locally modified'
  | 'not receipt-owned'
  | 'not active ownership'
  | 'prior content recorded'
  | 'no recorded digest'
  | 'not a regular file'
  | 'unsafe path'
  | 'unreadable'
  | 'not under the runtime folder layout'
  | 'changed before removal';

export type PreflightRuntimeKeep = { path: string; reason: PreflightRuntimeKeepReason };

export type PreflightRuntimeUninstallPlan = {
  /** Receipt-owned files whose bytes still match the recorded digest. Only these are removed. */
  remove: { path: string; digest: string }[];
  /** Files left in place, each with its reason. Includes files in a runtime folder that the receipt does not own. */
  kept: PreflightRuntimeKeep[];
  /** Installed runtime folders (ADR-014 D2) that are removed only when empty after the owned files are removed. */
  folders: string[];
  /** Planned-action lines shown before confirmation. Reads only. */
  actions: string[];
};

const installedRuntimeFolderName = /^[a-z][a-z0-9-]*-(?:global|project(?:-[A-Za-z0-9_-]+)?)$/;

/** `<home>/.advanced-harness/preflight/<host>-<scope>[-<project ID>]`. Only such folders are ever removed. */
function isInstalledRuntimeFolder(folder: string): boolean {
  const parts = folder.replace(/\\/g, '/').split('/');
  return parts.length >= 3 && parts.at(-3) === '.advanced-harness' && parts.at(-2) === 'preflight' && installedRuntimeFolderName.test(parts.at(-1) ?? '');
}

/** Folders whose receipt-owned runtime.json identifies them as an installed runtime folder. */
function runtimeFoldersOf(owned: readonly ManagedFileEvidence[], platform: NodeJS.Platform = process.platform): string[] {
  const unique = new Map<string, string>();
  for (const entry of owned) {
    if (basename(entry.path) !== PREFLIGHT_RUNTIME_MANIFEST_PATH) continue;
    const folder = dirname(entry.path);
    const key = canonicalManagedPath(folder, platform);
    if (!unique.has(key)) unique.set(key, folder);
  }
  return [...unique.values()].sort();
}

/** Every regular file under a directory. Symbolic links are reported as files and never followed. */
function listRuntimeTree(directory: string): string[] {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? listRuntimeTree(path) : [path];
  });
}

/** Whether a path lies strictly inside a folder (never the folder itself). Compares canonical paths. */
function isStrictlyInside(path: string, folder: string, platform: NodeJS.Platform = process.platform): boolean {
  return canonicalManagedPath(path, platform).startsWith(`${canonicalManagedPath(folder, platform)}${sep}`);
}

/**
 * Re-checks a path immediately before it is removed: the leaf must be the expected kind, and every ancestor from its
 * parent up to the runtime folder (and the folder itself) must be a real directory, not a symbolic link or junction.
 * Returns false instead of throwing, so the caller can keep the item.
 */
function runtimeRemovalPathIsSafe(path: string, leaf: 'file' | 'directory', folder: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    assertSafeFilesystemPath(path, leaf);
    for (let dir = dirname(path); isStrictlyInside(dir, folder, platform); dir = dirname(dir)) assertSafeFilesystemPath(dir, 'directory');
    assertSafeFilesystemPath(folder, 'directory');
    return true;
  } catch {
    return false;
  }
}

/**
 * Plans the preflight runtime part of uninstall. Reads only. A receipt-owned file is removed only when its bytes match
 * the recorded digest, its prior state was absent, it is a regular file, and it lies strictly inside an installed runtime
 * folder. Any other file in an installed runtime folder, including a locally modified owned file, is kept and reported
 * with its reason. A symlink or directory at an owned path is kept with reason `unsafe path` and never followed.
 */
export function planPreflightRuntimeUninstall(managedFiles: readonly ManagedFileEvidence[], platform: NodeJS.Platform = process.platform): PreflightRuntimeUninstallPlan {
  const owned = managedFiles.filter(entry => entry.kind === 'preflight-runtime');
  const derived = runtimeFoldersOf(owned, platform);
  const folders = derived.filter(isInstalledRuntimeFolder);
  const remove: { path: string; digest: string }[] = [];
  const kept: PreflightRuntimeKeep[] = [];
  const decided = new Set<string>();
  const keep = (path: string, reason: PreflightRuntimeKeepReason): void => {
    kept.push({ path, reason });
    decided.add(canonicalManagedPath(path, platform));
  };
  for (const entry of owned) {
    let present: Stats | undefined;
    try {
      present = lstatSync(entry.path, { throwIfNoEntry: false }) ?? undefined;
      assertSafeFilesystemPath(entry.path, 'file');
    } catch {
      if (present) keep(entry.path, 'unsafe path');
      else decided.add(canonicalManagedPath(entry.path, platform));
      continue;
    }
    if ('absent' in entry.after) {
      if (present) keep(entry.path, 'not active ownership');
      continue;
    }
    if (!present) continue;
    if (!folders.some(folder => isStrictlyInside(entry.path, folder, platform))) { keep(entry.path, 'not under the runtime folder layout'); continue; }
    if (!present.isFile() || present.isSymbolicLink()) { keep(entry.path, 'not a regular file'); continue; }
    if (!('absent' in entry.before)) { keep(entry.path, 'prior content recorded'); continue; }
    if (entry.after.digest === undefined) { keep(entry.path, 'no recorded digest'); continue; }
    let current: string;
    try { current = sha256Hex(readFileSync(entry.path)); }
    catch { keep(entry.path, 'unreadable'); continue; }
    if (current !== entry.after.digest) { keep(entry.path, 'locally modified'); continue; }
    remove.push({ path: entry.path, digest: entry.after.digest });
  }
  const removable = new Set(remove.map(file => canonicalManagedPath(file.path, platform)));
  for (const folder of derived) {
    for (const path of listRuntimeTree(folder)) {
      const id = canonicalManagedPath(path, platform);
      if (decided.has(id) || removable.has(id)) continue;
      keep(path, 'not receipt-owned');
    }
  }
  const actions = [
    ...remove.map(file => `Remove preflight runtime file (receipt-owned, unmodified): ${file.path}`),
    ...kept.map(file => `Keep preflight runtime file (${file.reason}): ${file.path}`),
    ...folders.map(folder => `Remove preflight runtime folder only if empty afterwards: ${folder}`),
  ];
  return { remove, kept, folders, actions };
}

function removeEmptyDirectory(directory: string): boolean {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || stat.isSymbolicLink() || readdirSync(directory).length) return false;
  rmdirSync(directory);
  return true;
}

/**
 * Applies the planned preflight runtime removals. Each owned file is re-checked against its digest immediately before
 * removal; a file that changed since planning is kept and reported, not removed. Directories are removed only when they
 * are empty after removal and lie strictly inside a planned installed runtime folder, which is also removed only when empty.
 */
export function applyPreflightRuntimeUninstall(plan: PreflightRuntimeUninstallPlan, platform: NodeJS.Platform = process.platform): { removed: string[]; kept: PreflightRuntimeKeep[]; removedFolders: string[] } {
  const removed: string[] = [];
  const kept = [...plan.kept];
  for (const file of plan.remove) {
    const folder = plan.folders.find(candidate => isStrictlyInside(file.path, candidate, platform));
    try {
      const present = lstatSync(file.path, { throwIfNoEntry: false });
      if (!present) continue;
      if (!folder) {
        kept.push({ path: file.path, reason: 'not under the runtime folder layout' });
        continue;
      }
      // Re-checked before unlink: a symbolic link or junction in the path, or a different file kind, keeps the item.
      if (!runtimeRemovalPathIsSafe(file.path, 'file', folder, platform) || !present.isFile() || present.isSymbolicLink() || sha256Hex(readFileSync(file.path)) !== file.digest) {
        kept.push({ path: file.path, reason: 'changed before removal' });
        continue;
      }
      unlinkSync(file.path);
      removed.push(file.path);
    } catch (error) {
      throw new Error(`Preflight runtime removal partially completed; removed: ${removed.join(', ') || '(none)'}. Cause: ${String(error)}`);
    }
  }
  const removedFolders: string[] = [];
  for (const folder of plan.folders) {
    const canonicalPrefix = `${canonicalManagedPath(folder, platform)}${sep}`;
    const directories = new Set<string>();
    let removedFromFolder = false;
    for (const path of removed) {
      if (!canonicalManagedPath(path, platform).startsWith(canonicalPrefix)) continue;
      removedFromFolder = true;
      for (let dir = dirname(path); canonicalManagedPath(dir, platform).startsWith(canonicalPrefix); dir = dirname(dir)) directories.add(dir);
    }
    // A runtime folder this uninstall did not empty (for example, one that was already empty) is left in place.
    if (!removedFromFolder) continue;
    for (const dir of [...directories].sort((a, b) => b.length - a.length)) {
      if (runtimeRemovalPathIsSafe(dir, 'directory', folder, platform)) removeEmptyDirectory(dir);
    }
    if (runtimeRemovalPathIsSafe(folder, 'directory', folder, platform) && removeEmptyDirectory(folder)) removedFolders.push(folder);
  }
  return { removed, kept, removedFolders };
}

/** Why a receipt-owned runtime path is not in its recorded state (read-only doctor report). */
export type PreflightRuntimeDriftReason = 'absent' | 'changed' | 'unreadable' | 'not recorded' | 'not active ownership';
export type PreflightRuntimeDrift = { path: string; reason: PreflightRuntimeDriftReason };
export type PreflightRuntimeReport = { folder: string; status: PreflightRuntimeStatus; drift: PreflightRuntimeDrift[]; receiptReadable: boolean };

/**
 * The owned runtime files that explain an `unmatched` status: absent, changed by digest, unreadable, or without an
 * active digest. Also reports runtime.json when the receipt does not own it. Reads only.
 */
export function preflightRuntimeDrift(folder: string, priorManagedFiles: readonly ManagedFileEvidence[], platform: NodeJS.Platform = process.platform): PreflightRuntimeDrift[] {
  const manifest = join(folder, ...PREFLIGHT_RUNTIME_MANIFEST_PATH.split('/'));
  if (!existsSync(manifest)) return [];
  const root = `${canonicalManagedPath(folder, platform)}${sep}`;
  const owned = priorManagedFiles.filter(entry => entry.kind === 'preflight-runtime' && canonicalManagedPath(entry.path, platform).startsWith(root));
  const drift: PreflightRuntimeDrift[] = [];
  if (!owned.some(entry => canonicalManagedPath(entry.path, platform) === canonicalManagedPath(manifest, platform))) drift.push({ path: manifest, reason: 'not recorded' });
  for (const entry of owned) {
    if ('absent' in entry.after) { drift.push({ path: entry.path, reason: 'not active ownership' }); continue; }
    if (!existsSync(entry.path)) { drift.push({ path: entry.path, reason: 'absent' }); continue; }
    let current: string;
    try { current = sha256Hex(readFileSync(entry.path)); }
    catch { drift.push({ path: entry.path, reason: 'unreadable' }); continue; }
    if (current !== entry.after.digest) drift.push({ path: entry.path, reason: 'changed' });
  }
  return drift;
}

/** Inputs for a read-only preflight runtime diagnosis of one host and scope. */
export type PreflightRuntimeDiagnoseInput = { home: string; scope: PreflightRuntimeScope; project?: string; receiptTarget: string; backupParent: string };

/**
 * Read-only doctor report for the installed preflight runtime of one host and scope. The receipt is read from the
 * active head for the given target and host; an unreadable receipt leaves ownership unverified and writes nothing.
 */
export function diagnosePreflightRuntime(input: PreflightRuntimeDiagnoseInput & { host: HostId }): PreflightRuntimeReport {
  const { folder } = resolvePreflightCommand(input);
  let managed: ManagedFileEvidence[] = [];
  let receiptReadable = true;
  try {
    const head = discoverReceiptChain(input.backupParent, input.receiptTarget, input.host).head;
    if (head && isLineageReceipt(head.receipt)) managed = head.receipt.managedFiles ?? [];
  } catch {
    receiptReadable = false;
  }
  return { folder, status: preflightRuntimeStatus(folder, managed), drift: preflightRuntimeDrift(folder, managed), receiptReadable };
}

/**
 * Read-only doctor report for the installed OpenCode preflight runtime of one scope. Same as `diagnosePreflightRuntime`
 * with host `opencode`.
 */
export function diagnoseOpenCodePreflightRuntime(input: PreflightRuntimeDiagnoseInput): PreflightRuntimeReport {
  return diagnosePreflightRuntime({ ...input, host: 'opencode' });
}

const driftLabel: Record<PreflightRuntimeDriftReason, string> = {
  absent: 'receipt-owned file is missing',
  changed: 'receipt-owned file differs from its recorded digest (drift)',
  unreadable: 'receipt-owned file could not be read',
  'not recorded': 'runtime.json is not recorded in the install receipt',
  'not active ownership': 'receipt does not record an active digest for this file',
};

/** Console lines for the doctor. Pure formatting; the caller prints them. */
export function formatPreflightRuntimeReport(report: PreflightRuntimeReport, scope: PreflightRuntimeScope): string[] {
  const lines = [`Preflight runtime (${scope}): ${report.folder}`, `  Status: ${report.status}`];
  // Without a readable receipt, ownership is unknown: print no drift list and no ownership claims.
  if (!report.receiptReadable) {
    lines.push('  Install receipt could not be read; runtime ownership is not verified.');
    return lines;
  }
  if (report.status === 'missing') lines.push('  No runtime.json in this folder. Reinstall or update the harness to deploy the runtime.');
  if (report.status === 'present') lines.push('  Every receipt-owned runtime file matches its recorded digest.');
  if (report.status === 'unmatched') {
    for (const item of report.drift) lines.push(`  ${driftLabel[item.reason]}: ${item.path}`);
    lines.push('  Resolve by hand, then reinstall or update. Install refuses to overwrite a locally modified runtime file; update asks before replacing one.');
  }
  lines.push('  Doctor is read-only: it wrote nothing. Update replaces owned runtime files that differ, after preview and confirmation.');
  return lines;
}
