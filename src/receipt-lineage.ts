import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { assertSafeFilesystemPath, configurationField, createReceipt, modifyJsonc, planLegacyUninstall, readReceiptDocument, validateLegacyReceipt, type AnyReceipt, type FieldChange, type InstallationReceipt } from './installation-receipt.ts';
import { nativeRoles, type NativeReconciliationOptions, type NativeRole } from './native-installer.ts';
import { reconcilePermissions, type AttributedRule, type PermissionRule, type ReconciliationResult } from './permission-reconciliation.ts';

import { isSupportedHost, type HostId } from './host-registry.ts';
import { planInstructionBlockRestore } from './instruction-block-restore.ts';
import { validateClaudeMcpSelection, type ClaudeMcpSelection } from './claude-mcp.ts';
import { planClaudeSettingsRestore, validateClaudeSettingsOwnership, type ClaudeSettingsOwnership } from './claude-settings-ownership.ts';
import { isInstallModuleSelection, validateInstallModuleSelection, type InstallModuleSelection } from './install-modules.ts';

/**
 * Lineage receipt versions. Version 3 is version 2 plus the optional `claudeMcp` selection, written only for
 * Claude Code (#279, ADR-013). Every reader that accepts version 2 accepts version 3 through these helpers.
 * Decision (#279 F2): a version 3 receipt whose host is not `claude-code` is rejected, and `claudeMcp` is rejected
 * for any host other than `claude-code`, because createSuccessorReceipt writes version 3 only for Claude Code.
 */
export type LineageReceiptVersion = 2 | 3;
export const isLineageReceiptVersion = (version: unknown): version is LineageReceiptVersion => version === 2 || version === 3;
/** Narrows an in-memory receipt to a lineage receipt (version 2 or 3). */
export const isLineageReceipt = (receipt: AnyReceipt | undefined): receipt is V2Receipt => receipt !== undefined && isLineageReceiptVersion(receipt.version);

export type HarnessVersionStamp = { version: string; commit: string; dirty?: boolean };
/** `legacyMigration` records a consented refresh of `opaque.after` in this receipt only (#160). */
export type LegacyMigrationEvidence = { from: unknown; replaced: PermissionRule[] };
export type PermissionEvidence = { path: string[]; order: PermissionRule[]; owned: AttributedRule[]; opaque?: FieldChange; legacyMigration?: LegacyMigrationEvidence };
export type ManagedFileEvidence = {
  path: string;
  kind: 'config' | 'instructions' | 'rules' | 'skills' | 'settings' | 'commands' | 'preflight-runtime';
  before: { absent: true } | { digest?: string; content?: string; contentBase64?: string };
  after: { absent: true } | { digest?: string; content?: string; contentBase64?: string };
};
/**
 * The installation profile a receipt records (#281, ADR-0021 D2). Written only for `solo` (8-role receipts stay byte-identical);
 * a receipt without the field is 8-role. `5-role` is never recorded.
 */
export type ReceiptProfile = 'solo' | '8-role';
/** The profile in force for a receipt: solo only when recorded as solo, otherwise 8-role. */
export const profileOfReceipt = (receipt: AnyReceipt | undefined): ReceiptProfile =>
  isLineageReceipt(receipt) && receipt.profile === 'solo' ? 'solo' : '8-role';
/**
 * A receipt whose uninstall restored settings.json (#295, ADR-016), so the installation it describes is no longer in place.
 * It keeps its predecessor's profile in the record, but it is not an installed profile (F1): a reinstall may choose either
 * profile, and it starts its ownership from the current files.
 */
export const isRestoredReceipt = (receipt: AnyReceipt | undefined): boolean =>
  isLineageReceipt(receipt) && receipt.claudeSettingsRestored === true;

export type V2Receipt = Omit<InstallationReceipt, 'version' | 'status'> & {
  /** Version 2/3 optional installation profile (#281, ADR-0021 D2). Written only when solo. Claude Code only for solo. */
  profile?: ReceiptProfile | undefined;
  version: LineageReceiptVersion; id: string; status: 'pending' | 'complete';
  host?: HostId | undefined;
  predecessor: { file: string; identity: string; digest: string } | null;
  permissions: PermissionEvidence[];
  managedFiles?: ManagedFileEvidence[] | undefined;
  harnessVersion?: HarnessVersionStamp | undefined;
  /** Selected installation modules (BH-080 / #282). Omitted on legacy receipts, which default to `standard`. */
  modules?: InstallModuleSelection | undefined;
  /** Version 3 only: the Claude Code MCP selection recorded by the installer (doctor and update read it first). */
  claudeMcp?: ClaudeMcpSelection | undefined;
  /** Version 3 Claude Code only (#295, ADR-016): the settings.json entries the harness owns, recorded per entry. */
  claudeSettings?: ClaudeSettingsOwnership | undefined;
  /**
   * Version 3 Claude Code only (#295, ADR-016): an uninstall restored settings.json and recorded that. Later uninstalls leave
   * settings.json alone, and the next install starts settings ownership from the current file. Never inherited by a successor.
   */
  claudeSettingsRestored?: true | undefined;
};
type Entry = { file: string; text: string; identity: string; digest: string; receipt: AnyReceipt };
export type ReceiptSnapshot = { directory: string; target: string; host?: HostId | undefined; fingerprint: string; entries: Entry[]; head?: Entry | undefined };
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const hashBytes = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const bytesForEvidence = (state: { content?: string; contentBase64?: string }): Buffer | undefined => state.contentBase64 !== undefined ? Buffer.from(state.contentBase64, 'base64') : state.content !== undefined ? Buffer.from(state.content, 'utf8') : undefined;
const canonicalTarget = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
const key = (path: string[]) => path.join('.');
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const unwrap = (v: unknown) => (v as {absent?: boolean}).absent ? undefined : (v as {value?: unknown}).value;
const evidence = (v: unknown) => v === undefined ? { absent: true } : { value: v };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const validRule = (v: unknown): v is PermissionRule => record(v) && Object.keys(v).length === 3 && typeof v.action === 'string' && typeof v.resource === 'string' && ['allow', 'ask', 'deny'].includes(String(v.effect));
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const validated = new WeakMap<object, { snapshot: ReceiptSnapshot; serialized: string }>();

export function validateV2Receipt(value: unknown, target: string, allowPending = false): V2Receipt {
  if (!record(value) || Object.keys(value).some(k => !['version', 'id', 'target', 'complete', 'status', 'provenance', 'changes', 'createdContainers', 'predecessor', 'permissions', 'harnessVersion', 'host', 'managedFiles', 'modules', 'claudeMcp', 'claudeSettings', 'claudeSettingsRestored', 'profile'].includes(k))) throw new Error('Unsupported lineage receipt fields.');
  const { id, predecessor, permissions, harnessVersion, host, managedFiles, modules, claudeMcp, claudeSettings, claudeSettingsRestored, profile, ...base } = value;
  validateLegacyReceipt({ ...base, version: 1, ...(managedFiles ? { managedFiles } : {}) }, target, allowPending);
  if (!isLineageReceiptVersion(value.version) || value.provenance !== 'installer' || !['pending', 'complete'].includes(String(value.status)) || typeof id !== 'string' || !uuid.test(id) || !Array.isArray(permissions)) throw new Error('Invalid v2/v3 receipt identity/status.');
  if (modules !== undefined) {
    if (!isInstallModuleSelection(modules)) throw new Error('Invalid modules selection in lineage receipt.');
    const depCheck = validateInstallModuleSelection(modules);
    if (!depCheck.ok) throw new Error(`Invalid modules selection in lineage receipt: ${depCheck.errors.join(' ')}`);
  }
  if (profile !== undefined) {
    // Only solo and 8-role are readable (5-role is never recorded); solo is the Claude Code pilot only (ADR-0021 D1, D2).
    if (profile !== 'solo' && profile !== '8-role') throw new Error('Invalid profile in lineage receipt: only solo and 8-role are recorded (5-role is not available).');
    if (profile === 'solo' && host !== 'claude-code') throw new Error('Profile solo is valid only for Claude Code receipts (host claude-code).');
  }
  if (value.version === 3 && host !== 'claude-code') throw new Error('Receipt version 3 is valid only for Claude Code receipts (host claude-code).');
  if (claudeMcp !== undefined) {
    if (value.version !== 3) throw new Error('claudeMcp is valid only in receipt version 3.');
    if (host !== 'claude-code') throw new Error('claudeMcp is valid only for Claude Code receipts (host claude-code).');
    validateClaudeMcpSelection(claudeMcp);
  }
  if (claudeSettings !== undefined) {
    if (value.version !== 3) throw new Error('claudeSettings is valid only in receipt version 3.');
    if (host !== 'claude-code') throw new Error('claudeSettings is valid only for Claude Code receipts (host claude-code).');
  }
  if (host !== undefined && !isSupportedHost(host)) throw new Error(`Invalid receipt host: ${String(host)}`);
  if (managedFiles !== undefined) {
    if (!Array.isArray(managedFiles)) throw new Error('Invalid managedFiles array in lineage receipt.');
    for (const f of managedFiles) {
      if (!record(f) || typeof f.path !== 'string' || !['config', 'instructions', 'rules', 'skills', 'settings', 'commands', 'preflight-runtime'].includes(String(f.kind)) || !record(f.before) || !record(f.after)) {
        throw new Error('Invalid managedFiles evidence item.');
      }
      for (const state of [f.before, f.after]) {
        if (Object.keys(state).length === 1 && state.absent === true) continue;
        if (Object.keys(state).some(k => !['content', 'contentBase64', 'digest'].includes(k)) ||
            state.content !== undefined && typeof state.content !== 'string' ||
            state.contentBase64 !== undefined && (typeof state.contentBase64 !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(state.contentBase64) || Buffer.from(state.contentBase64, 'base64').toString('base64') !== state.contentBase64) ||
            state.content !== undefined && state.contentBase64 !== undefined ||
            state.digest !== undefined && (typeof state.digest !== 'string' || !/^[a-f0-9]{64}$/.test(state.digest)) ||
            state.content === undefined && state.contentBase64 === undefined && state.digest === undefined ||
            state.content !== undefined && state.digest !== undefined && hash(state.content) !== state.digest ||
            state.contentBase64 !== undefined && state.digest !== undefined && hashBytes(Buffer.from(state.contentBase64, 'base64')) !== state.digest) {
          throw new Error('Invalid or contradictory managedFiles content/digest evidence.');
        }
      }
    }
  }
  if (harnessVersion !== undefined) {
    if (!record(harnessVersion) || typeof harnessVersion.version !== 'string' || !harnessVersion.version || typeof harnessVersion.commit !== 'string' || !harnessVersion.commit || Object.keys(harnessVersion).some(k => !['version', 'commit', 'dirty'].includes(k))) throw new Error('Invalid harness version stamp.');
    if (harnessVersion.dirty !== undefined && typeof harnessVersion.dirty !== 'boolean') throw new Error('Invalid harness version stamp.');
  }
  if (predecessor !== null && (!record(predecessor) || Object.keys(predecessor).sort().join() !== 'digest,file,identity' || typeof predecessor.file !== 'string' || basename(predecessor.file) !== predecessor.file || /[/\\]/.test(predecessor.file) || !/^native-(install|adoption)-.+\.json$/.test(predecessor.file) || typeof predecessor.identity !== 'string' || typeof predecessor.digest !== 'string' || !/^[a-f0-9]{64}$/.test(predecessor.digest))) throw new Error('Invalid predecessor reference.');
  const receipt = value as unknown as V2Receipt;
  const paths = new Set<string>();
  for (const p of receipt.permissions) {
    if (!record(p) || Object.keys(p).some(k => !['path', 'order', 'owned', 'opaque', 'legacyMigration'].includes(k)) || !Array.isArray(p.path) || p.path.length !== 3 || p.path[0] !== 'agents' || !nativeRoles.includes(p.path[1] as NativeRole) || p.path[2] !== 'permissions' || paths.has(key(p.path)) || !Array.isArray(p.order) || !p.order.every(validRule) || !Array.isArray(p.owned)) throw new Error('Invalid permission provenance.');
    paths.add(key(p.path));
    for (const owned of p.owned) if (!record(owned) || Object.keys(owned).sort().join() !== 'rule,sources' || !validRule(owned.rule) || !Array.isArray(owned.sources) || owned.sources.some(s => typeof s !== 'string' || !s.trim()) || new Set(owned.sources).size !== owned.sources.length) throw new Error('Invalid permission source evidence.');
    const check = reconcilePermissions({ existing: p.order, prior: p.owned, desired: [] });
    if (check.preview.conflicts.length) throw new Error('Ambiguous permission provenance order.');
    const change = receipt.changes.find(c => key(c.path) === key(p.path));
    if (!change || !equal(unwrap(change.after), p.order)) throw new Error('Permission order differs from latest field evidence.');
    const original = unwrap(change.before);
    if (Array.isArray(original) && p.owned.some(o => original.some(r => equal(r, o.rule)))) throw new Error('Receipt cannot own an original preexisting permission rule.');
    if (p.opaque) {
      validateLegacyReceipt({ version: 1, target, complete: true, provenance: 'installer', changes: [p.opaque], createdContainers: [] }, target);
      if (!equal(p.opaque.path, p.path) || !equal(p.opaque.before, change.before)) throw new Error('Invalid opaque legacy permission baseline.');
    }
    if (p.legacyMigration !== undefined) {
      const m = p.legacyMigration as unknown;
      const from = record(m) ? m.from : undefined;
      const fromRules = record(from) ? unwrap(from) : undefined;
      const baseline = p.opaque ? unwrap(p.opaque.before) : undefined;
      const remainder = p.order.filter(r => !p.owned.some(o => equal(o.rule, r)));
      // Replaced rules must come from the recorded legacy state and never from the pre-install baseline.
      if (!p.opaque || !record(m) || Object.keys(m).sort().join() !== 'from,replaced' || !record(from) || Object.keys(from).length !== 1 || !(from.absent === true || 'value' in from)
        || !Array.isArray(m.replaced) || !m.replaced.every(validRule)
        || m.replaced.some(r => !Array.isArray(fromRules) || !fromRules.some(old => equal(old, r)) || Array.isArray(baseline) && baseline.some(old => equal(old, r)))
        || !equal(unwrap(p.opaque.after), remainder)) throw new Error('Invalid legacy permission migration evidence.');
    }
  }
  if (receipt.changes.some(c => c.path.at(-1) === 'permissions' && !paths.has(key(c.path)))) throw new Error('Missing v2 permission evidence.');
  if (receipt.claudeSettings !== undefined) {
    const settingsFiles = (receipt.managedFiles ?? []).filter(f => f.kind === 'config');
    if (settingsFiles.length !== 1 || basename(settingsFiles[0]!.path) !== 'settings.json') throw new Error('claudeSettings requires exactly one settings.json managed file.');
    validateClaudeSettingsOwnership(receipt.claudeSettings, settingsFiles[0]!.before, settingsFiles[0]!.after);
  }
  if (claudeSettingsRestored !== undefined) {
    if (claudeSettingsRestored !== true || receipt.version !== 3 || host !== 'claude-code') throw new Error('claudeSettingsRestored is valid only as true on a version 3 Claude Code receipt.');
    const settingsFiles = (receipt.managedFiles ?? []).filter(f => f.kind === 'config');
    if (settingsFiles.length !== 1 || basename(settingsFiles[0]!.path) !== 'settings.json') throw new Error('claudeSettingsRestored requires exactly one settings.json managed file.');
  }
  return receipt;
}

function inventory(directory: string, target: string, host?: HostId, ignore?: string): { entries: Entry[]; fingerprint: string } {
  assertSafeFilesystemPath(directory, 'directory');
  const entries: Entry[] = [], signatures: unknown[] = [];
  if (!existsSync(directory)) return { entries, fingerprint: hash('[]') };
  for (const file of readdirSync(directory).sort()) {
    if (!/^native-(?:install|adoption)-.*\.json$/.test(file) || file === ignore) continue;
    const path = assertSafeFilesystemPath(join(directory, file), 'file');
    const stat = lstatSync(path), text = readFileSync(path, 'utf8');
    // Include even other targets in optimistic evidence; never store their contents in a receipt.
    signatures.push([file, stat.dev, stat.ino, hash(text)]);
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { throw new Error(`Malformed recovery receipt: ${file}`); }
    if (!record(raw) || typeof raw.target !== 'string') throw new Error(`Invalid recovery receipt: ${file}`);
    if (canonicalTarget(raw.target) !== canonicalTarget(target)) continue;
    const receiptHost: HostId = (isLineageReceiptVersion(raw.version) && raw.host && isSupportedHost(raw.host)) ? (raw.host as HostId) : 'opencode';
    if (host && receiptHost !== host) continue;
    const receipt = readReceiptDocument(path, target, true);
    entries.push({ file, text, receipt, digest: hash(text), identity: isLineageReceipt(receipt) ? receipt.id : `v1:${file}` });
  }
  return { entries, fingerprint: hash(JSON.stringify(signatures)) };
}

export function discoverReceiptChain(directory: string, target: string, host?: HostId): ReceiptSnapshot {
  directory = resolve(directory); target = resolve(target);
  const { entries, fingerprint } = inventory(directory, target, host);
  const byFile = new Map(entries.map(e => [e.file, e]));
  if (new Set(entries.map(e => e.identity)).size !== entries.length) throw new Error('Duplicate receipt identity.');
  const children = new Map<string, string>();
  for (const entry of entries) {
    if (!entry.receipt.complete || ('status' in entry.receipt && entry.receipt.status === 'pending')) throw new Error(`Pending recovery receipt ${entry.file}; resolve before writing or restoring.`);
    if (!isLineageReceipt(entry.receipt) || !entry.receipt.predecessor) continue;
    const ref = entry.receipt.predecessor, parent = byFile.get(ref.file);
    if (!parent || parent.identity !== ref.identity || parent.digest !== ref.digest) throw new Error('Missing or altered receipt predecessor.');
    if (children.has(parent.file)) throw new Error('Forked receipt lineage.');
    // Version regression (3 -> 2) would silently drop claudeMcp evidence and is refused rather than read as a v2 successor.
    if (isLineageReceipt(parent.receipt) && parent.receipt.version === 3 && entry.receipt.version === 2) throw new Error('Receipt version regressed from 3 to 2; no write permitted.');
    if (isLineageReceipt(parent.receipt) && parent.receipt.claudeMcp !== undefined && entry.receipt.claudeMcp === undefined) throw new Error('Successor lost claudeMcp evidence.');
    // The profile is inherited unchanged; switching is a migration that is not supported yet (ADR-0021 D7). A restored parent
    // is no installed profile (F1), so a reinstall may pick either profile after an uninstall.
    if (!isRestoredReceipt(parent.receipt) && profileOfReceipt(parent.receipt) !== profileOfReceipt(entry.receipt)) throw new Error('Successor changed the installation profile; profile switching is not supported.');
    // Settings ownership (#295): the field may not be dropped, its agent baseline is fixed, and created-key evidence only grows.
    const priorSettings = isLineageReceipt(parent.receipt) ? parent.receipt.claudeSettings : undefined;
    if (priorSettings) {
      const nextSettings = entry.receipt.claudeSettings;
      if (!nextSettings) throw new Error('Successor lost claudeSettings evidence.');
      // A restored parent ended its ownership, so a reinstall starts a new agent baseline and new created-key evidence (#295, ADR-016).
      const restoredParent = isLineageReceipt(parent.receipt) && parent.receipt.claudeSettingsRestored === true;
      if (!restoredParent && !equal(nextSettings.agentBefore, priorSettings.agentBefore)) throw new Error('Successor changed the settings agent baseline.');
      if (!restoredParent && priorSettings.createdKeys.some(k => !nextSettings.createdKeys.includes(k))) throw new Error('Successor dropped settings created-key evidence.');
    }
    children.set(parent.file, entry.file);
    for (const old of parent.receipt.changes) {
      const next = entry.receipt.changes.find(c => key(c.path) === key(old.path));
      if (!next || !equal(next.before, old.before)) throw new Error('Successor lost its original managed baseline.');
    }
    for (const container of parent.receipt.createdContainers) if (!entry.receipt.createdContainers.some(p => equal(p, container))) throw new Error('Successor lost created-container evidence.');
    for (const old of parent.receipt.changes.filter(c => c.path.at(-1) === 'permissions')) {
      const next = entry.receipt.permissions.find(p => equal(p.path, old.path))!;
      const opaque = parent.receipt.version === 1 ? old : parent.receipt.permissions.find(p => equal(p.path, old.path))?.opaque;
      if (next.legacyMigration) {
        // A consented migration may refresh only the recorded legacy state, never its baseline.
        if (!opaque || !next.opaque || !equal(next.opaque.path, opaque.path) || !equal(next.opaque.before, opaque.before) || !equal(next.legacyMigration.from, opaque.after)) throw new Error('Successor changed opaque legacy evidence without matching migration evidence.');
      } else if (!equal(next.opaque, opaque)) throw new Error('Successor changed opaque legacy evidence.');
    }
  }
  for (const entry of entries) {
    const seen = new Set<string>(); let cursor: string | undefined = entry.file;
    while (cursor) { if (seen.has(cursor)) throw new Error('Cyclic receipt lineage.'); seen.add(cursor); cursor = children.get(cursor); }
  }
  const heads = entries.filter(e => !children.has(e.file));
  if (heads.length > 1) throw new Error('Multiple unrelated receipt heads; explicit recovery is required.');
  return { directory, target, host, fingerprint, entries, ...(heads[0] ? { head: heads[0] } : {}) };
}

export function revalidateReceiptSnapshot(snapshot: ReceiptSnapshot, ignore?: string): void {
  if (inventory(snapshot.directory, snapshot.target, snapshot.host, ignore).fingerprint !== snapshot.fingerprint) throw new Error('Receipt evidence changed during review; no write permitted.');
}

export function readReceiptForRestore(path: string, target: string, allowPending = false): AnyReceipt {
  const receipt = readReceiptDocument(path, target, allowPending);
  if (allowPending && !receipt.complete) return receipt;
  const host: HostId = (isLineageReceipt(receipt) && receipt.host && isSupportedHost(receipt.host)) ? receipt.host : 'opencode';
  // Unlinked v1 files retain backward-compatible standalone reading.
  const hasV2 = readdirSync(dirname(resolve(path))).some(file => /^native-install-.*\.json$/.test(file) && file !== basename(path) && (() => {
    const raw = JSON.parse(readFileSync(assertSafeFilesystemPath(join(dirname(resolve(path)), file), 'file'), 'utf8')) as { version?: unknown; target?: unknown; host?: unknown };
    return isLineageReceiptVersion(raw.version) && typeof raw.target === 'string' && canonicalTarget(raw.target) === canonicalTarget(target) && ((raw.host && isSupportedHost(raw.host)) ? raw.host : 'opencode') === host;
  })());
  if (receipt.version === 1 && !hasV2) return receipt;
  const snapshot = discoverReceiptChain(dirname(resolve(path)), target, host);
  if (snapshot.head?.file !== basename(path)) throw new Error('Superseded receipt cannot be restored independently; select the active head.');
  validated.set(receipt, { snapshot, serialized: JSON.stringify(receipt) });
  return receipt;
}

/**
 * The active head's file name when a receipt copy is superseded according to the recovery directory, otherwise undefined
 * (#295 Minor 2, ADR-016). A copy is superseded when its id is a chain entry there and is not the active head, for example
 * the receipt an earlier uninstall already marked, or a receipt an update or reinstall replaced. A copy with no record in
 * that directory (a moved machine or custom location) and the active head itself are not superseded. Discovery errors are thrown.
 */
export function supersededReceiptCopyHead(receipt: V2Receipt, recoveryDirectory: string, host: HostId): string | undefined {
  const snapshot = discoverReceiptChain(recoveryDirectory, receipt.target, host);
  if (snapshot.head?.identity === receipt.id || !snapshot.entries.some(entry => entry.identity === receipt.id)) return undefined;
  return snapshot.head?.file;
}

export function revalidateRestoreReceipt(receipt: AnyReceipt): void {
  const saved = validated.get(receipt);
  if (isLineageReceipt(receipt) && !saved) throw new Error('Read the active v2/v3 receipt through validated discovery before restoring.');
  if (saved) {
    if (JSON.stringify(receipt) !== saved.serialized) throw new Error('In-memory receipt evidence changed.');
    revalidateReceiptSnapshot(saved.snapshot);
  }
}

export function receiptReconciliationOptions(snapshot: ReceiptSnapshot): NativeReconciliationOptions {
  const result: NativeReconciliationOptions = { managedFields: {}, permissions: {} };
  const receipt = snapshot.head?.receipt;
  if (!receipt) return result;
  for (const change of receipt.changes) if (change.path.length === 3 && ['description', 'mode', 'system'].includes(change.path[2]!)) {
    const role = change.path[1] as NativeRole, field = change.path[2] as 'description' | 'mode' | 'system';
    const value = unwrap(change.after);
    if (typeof value === 'string') (result.managedFields![role] ??= {})[field] = value;
  }
  if (isLineageReceipt(receipt)) for (const p of receipt.permissions) result.permissions![p.path[1] as NativeRole] = { prior: p.owned, previousOrder: p.order };
  return result;
}

export function createSuccessorReceipt(snapshot: ReceiptSnapshot, before: string | undefined, after: string, plans: Partial<Record<NativeRole, ReconciliationResult>>, harnessVersion?: HarnessVersionStamp, extra?: { host?: HostId; managedFiles?: ManagedFileEvidence[]; modules?: InstallModuleSelection; legacyMigrations?: Partial<Record<NativeRole, PermissionRule[]>>; claudeMcp?: ClaudeMcpSelection; claudeSettings?: ClaudeSettingsOwnership; claudeSettingsRestored?: true; profile?: ReceiptProfile }): V2Receipt {
  revalidateReceiptSnapshot(snapshot);
  const delta = createReceipt(snapshot.target, before, after), parent = snapshot.head;
  const stamp = harnessVersion ?? (parent && isLineageReceipt(parent.receipt) ? parent.receipt.harnessVersion : undefined);
  // Claude Code receipts are written as version 3; every other host keeps writing version 2.
  const host: HostId = extra?.host ?? snapshot.host ?? (parent && isLineageReceipt(parent.receipt) ? parent.receipt.host : undefined) ?? 'opencode';
  const version: LineageReceiptVersion = host === 'claude-code' ? 3 : 2;
  if (extra?.claudeMcp !== undefined && version !== 3) throw new Error('claudeMcp is recorded only for Claude Code receipts.');
  const claudeMcp = version === 3 ? (extra?.claudeMcp ?? (parent && isLineageReceipt(parent.receipt) ? parent.receipt.claudeMcp : undefined)) : undefined;
  if (extra?.claudeSettings !== undefined && version !== 3) throw new Error('claudeSettings is recorded only for Claude Code receipts.');
  const claudeSettings = version === 3 ? (extra?.claudeSettings ?? (parent && isLineageReceipt(parent.receipt) ? parent.receipt.claudeSettings : undefined)) : undefined;
  if (extra?.claudeSettingsRestored !== undefined && version !== 3) throw new Error('claudeSettingsRestored is recorded only for Claude Code receipts.');
  // The restored marker is recorded only on the successor that records it and is never inherited (#295, ADR-016).
  const claudeSettingsRestored: true | undefined = version === 3 && extra?.claudeSettingsRestored === true ? true : undefined;
  const changes = structuredClone(parent?.receipt.changes ?? []);
  for (const change of delta.changes) {
    const old = changes.find(c => equal(c.path, change.path));
    if (old) old.after = change.after; else changes.push(change);
  }
  // Migration evidence belongs to the receipt that performed it, so it is never inherited.
  const permissions: PermissionEvidence[] = parent && isLineageReceipt(parent.receipt) ? structuredClone(parent.receipt.permissions).map(({ legacyMigration: _, ...p }) => p) : [];
  for (const change of changes.filter(c => c.path.at(-1) === 'permissions')) {
    const role = change.path[1] as NativeRole;
    const plan = plans[role];
    if (!plan && delta.changes.some(c => equal(c.path, change.path))) throw new Error('Permission changes require planner provenance.');
    let state = permissions.find(p => equal(p.path, change.path));
    if (!state) {
      const legacy = parent?.receipt.version === 1 ? parent.receipt.changes.find(c => equal(c.path, change.path)) : undefined;
      state = { path: change.path, order: (unwrap(change.after) ?? []) as PermissionRule[], owned: [], ...(legacy ? { opaque: structuredClone(legacy) } : {}) };
      permissions.push(state);
    }
    if (plan) {
      if (plan.preview.conflicts.length || !equal(configurationField(after, change.path), plan.rules)) throw new Error('Cannot persist conflicting or mismatched permission plan.');
      // Verify ownership against the actual pre-update list, not just a caller's matching rule.
      const current = (configurationField(before ?? '{}', change.path) ?? []) as PermissionRule[];
      for (const p of plan.provenance) if (!state.owned.some(old => equal(old.rule, p.rule)) && current.some(r => equal(r, p.rule))) throw new Error('Cannot claim ownership of a preexisting permission rule.');
      state.owned = structuredClone(plan.provenance); state.order = structuredClone(plan.rules);
      change.after = evidence(plan.rules);
    } else if (!equal(state.order, unwrap(change.after))) throw new Error('Permission changes require planner provenance.');
  }
  for (const [role, replaced] of Object.entries(extra?.legacyMigrations ?? {})) {
    const state = permissions.find(p => equal(p.path, ['agents', role, 'permissions']));
    if (!state?.opaque || !plans[role as NativeRole]) throw new Error('Legacy permission migration requires opaque legacy evidence and planner provenance.');
    state.legacyMigration = { from: structuredClone(state.opaque.after), replaced: structuredClone(replaced ?? []) };
    state.opaque.after = evidence(state.order.filter(r => !state.owned.some(o => equal(o.rule, r))));
  }
  const containers = [...(parent?.receipt.createdContainers ?? [])];
  for (const path of delta.createdContainers) if (!containers.some(p => equal(p, path))) containers.push(path);
  const managedFiles = extra?.managedFiles ?? (parent && isLineageReceipt(parent.receipt) ? parent.receipt.managedFiles : undefined);
  const modules = extra?.modules ?? (parent && isLineageReceipt(parent.receipt) ? parent.receipt.modules : undefined);
  // The profile is inherited by successors and never switched here (ADR-0021 D2, D7). Only solo is written. A restored parent
  // has no installed profile (F1): its successor takes the profile the caller chose, and nothing is inherited from it.
  const parentProfile = parent && !isRestoredReceipt(parent.receipt) ? profileOfReceipt(parent.receipt) : undefined;
  const profile: ReceiptProfile = extra?.profile ?? parentProfile ?? '8-role';
  if (parentProfile !== undefined && profile !== parentProfile) throw new Error('Profile switching is not supported; uninstall, then install with the new profile.');
  if (profile === 'solo' && host !== 'claude-code') throw new Error('Profile solo is recorded only for Claude Code receipts.');
  const receipt: V2Receipt = { version, id: randomUUID(), target: snapshot.target, complete: true, status: 'complete', provenance: 'installer', host, predecessor: parent ? { file: parent.file, identity: parent.identity, digest: parent.digest } : null, changes, createdContainers: containers, permissions, ...(managedFiles ? { managedFiles: structuredClone(managedFiles) } : {}), ...(modules ? { modules: structuredClone(modules) } : {}), ...(stamp ? { harnessVersion: structuredClone(stamp) } : {}), ...(claudeMcp ? { claudeMcp: structuredClone(claudeMcp) } : {}), ...(claudeSettings ? { claudeSettings: structuredClone(claudeSettings) } : {}), ...(claudeSettingsRestored ? { claudeSettingsRestored } : {}), ...(profile === 'solo' ? { profile } : {}) };
  return validateV2Receipt(receipt, snapshot.target);
}

export type PendingSuccessor = { path: string; receipt: V2Receipt; snapshot: ReceiptSnapshot; text: string; fileIdentity: string };
export function writePendingSuccessor(snapshot: ReceiptSnapshot, receipt: V2Receipt): PendingSuccessor {
  revalidateReceiptSnapshot(snapshot);
  validateV2Receipt(receipt, snapshot.target);
  const expected = snapshot.head ? { file: snapshot.head.file, identity: snapshot.head.identity, digest: snapshot.head.digest } : null;
  if (!equal(receipt.predecessor, expected)) throw new Error('Successor does not extend the reviewed active head.');
  assertSafeFilesystemPath(snapshot.directory, 'directory');
  mkdirSync(snapshot.directory, { recursive: true, mode: 0o700 });
  const path = assertSafeFilesystemPath(join(snapshot.directory, `native-install-${receipt.id}.json`), 'file');
  const text = JSON.stringify({ ...receipt, status: 'pending', complete: false }, null, 2) + '\n';
  writeFileSync(path, text, { flag: 'wx', mode: 0o600 });
  const stat = lstatSync(path);
  return { path, receipt: structuredClone(receipt), snapshot, text, fileIdentity: `${stat.dev}:${stat.ino}` };
}

/** Called immediately before saving config and again before finalizing evidence. */
export function revalidatePendingSuccessor(pending: PendingSuccessor): void {
  assertSafeFilesystemPath(pending.path, 'file');
  const stat = lstatSync(pending.path);
  if (`${stat.dev}:${stat.ino}` !== pending.fileIdentity || pending.text !== JSON.stringify({ ...pending.receipt, status: 'pending', complete: false }, null, 2) + '\n') throw new Error('Pending receipt identity/evidence changed.');
  if (readFileSync(pending.path, 'utf8') !== pending.text) throw new Error('Pending receipt changed; retain it for recovery.');
  revalidateReceiptSnapshot(pending.snapshot, basename(pending.path));
}

/** The target's text, or undefined when it is absent (a restore may remove a file the install created). */
const configurationText = (target: string): string | undefined => existsSync(target) ? readFileSync(target, 'utf8') : undefined;

export function finalizeSuccessor(pending: PendingSuccessor, expectedConfig: string | undefined): void {
  revalidatePendingSuccessor(pending);
  assertSafeFilesystemPath(pending.receipt.target, 'file');
  if (configurationText(pending.receipt.target) !== expectedConfig) throw new Error('Configuration changed before receipt finalization; pending evidence retained.');
  const temporary = `${pending.path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(pending.receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    revalidatePendingSuccessor(pending);
    if (configurationText(pending.receipt.target) !== expectedConfig) throw new Error('Configuration changed before receipt finalization.');
    renameSync(temporary, pending.path);
  } finally { if (existsSync(temporary)) unlinkSync(temporary); }
}

export function recoverFailedSuccessor(pending: PendingSuccessor, expectedConfig: string | undefined): 'cleared' | 'retained' {
  try {
    revalidatePendingSuccessor(pending);
    assertSafeFilesystemPath(pending.receipt.target, 'file');
    const current = existsSync(pending.receipt.target) ? readFileSync(pending.receipt.target, 'utf8') : undefined;
    if (current !== expectedConfig) return 'retained';
    unlinkSync(pending.path);
    return 'cleared';
  } catch { return 'retained'; }
}

/** Installed content of the restored-marker successor. The marker records no field change, so a fixed valid object is used. */
const RESTORED_MARKER_TEXT = '{}\n';

/** Whether uninstalling this receipt must record the restored marker after settings.json is restored (#295, ADR-016). */
export function claudeSettingsNeedsRestoredMarker(receipt: AnyReceipt): boolean {
  if (!isLineageReceipt(receipt) || receipt.host !== 'claude-code' || receipt.claudeSettingsRestored) return false;
  const settingsFiles = (receipt.managedFiles ?? []).filter(file => file.kind === 'config');
  return settingsFiles.length === 1 && basename(settingsFiles[0]!.path) === 'settings.json';
}

/**
 * Writes the pending successor that will record the restored marker, before any uninstall write (#295, ADR-016). A pending
 * receipt blocks discovery, so an interrupted uninstall is reported instead of being rerun blindly. Undefined when the
 * active head already carries the marker.
 */
export function beginClaudeSettingsRestoredMarker(directory: string, receipt: V2Receipt): PendingSuccessor | undefined {
  const snapshot = discoverReceiptChain(directory, receipt.target, 'claude-code');
  const head = snapshot.head;
  if (!head || !isLineageReceipt(head.receipt) || head.receipt.id !== receipt.id) throw new Error('The active Claude Code receipt changed; no settings.json restore was written.');
  if (head.receipt.claudeSettingsRestored) return undefined;
  return writePendingSuccessor(snapshot, createSuccessorReceipt(snapshot, RESTORED_MARKER_TEXT, RESTORED_MARKER_TEXT, {}, undefined, { host: 'claude-code', claudeSettingsRestored: true }));
}

/** Finalizes the restored marker once settings.json holds its restored text (undefined when the restore removed the file). */
export function finishClaudeSettingsRestoredMarker(pending: PendingSuccessor, restoredText: string | undefined): void {
  finalizeSuccessor(pending, restoredText);
}

/**
 * Abandons a pending restored marker after a failed uninstall. It is cleared only when settings.json still holds its
 * pre-restore text; once settings.json changed, the pending receipt is kept so a rerun cannot strip settings again.
 */
export function abandonClaudeSettingsRestoredMarker(pending: PendingSuccessor, preRestoreText: string | undefined): 'cleared' | 'retained' {
  return recoverFailedSuccessor(pending, preRestoreText);
}

export function planV2Restore(receipt: V2Receipt, text: string): { updated: string; actions: string[]; conflicts: string[] } {
  revalidateRestoreReceipt(receipt);
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  let updated = bom ? text.slice(1) : text;
  const actions: string[] = [], conflicts: string[] = [];
  for (const p of receipt.permissions) {
    const change = receipt.changes.find(c => equal(c.path, p.path))!;
    const current = configurationField(text, p.path);
    if (equal(current, unwrap(change.before))) { actions.push(`${key(p.path)}: already restored`); continue; }
    if (!Array.isArray(current)) { conflicts.push(key(p.path)); continue; }
    const plan = reconcilePermissions({ existing: current as PermissionRule[], prior: p.owned, previousOrder: p.order, desired: [], retiringSources: [...new Set(p.owned.flatMap(o => [...o.sources]))], removeObsolete: p.owned.map(o => o.rule) });
    if (plan.preview.conflicts.length) { conflicts.push(key(p.path)); continue; }
    let restored: unknown = plan.rules;
    if (p.opaque) {
      if (!equal(restored, unwrap(p.opaque.after))) { conflicts.push(`${key(p.path)} (opaque legacy array)`); continue; }
      restored = unwrap(p.opaque.before);
    } else if (!plan.rules.length && unwrap(change.before) === undefined) restored = undefined;
    updated = modifyJsonc(updated, p.path, restored);
    actions.push(`${key(p.path)}: restore attributable rules; preserve user additions`);
  }
  const managedTargets = new Set<string>();
  if (receipt.managedFiles) {
    for (const f of receipt.managedFiles) {
      // Preflight runtime paths are not path-checked here: a symlink or directory there is kept and reported by planPreflightRuntimeUninstall.
      const safePath = f.kind === 'preflight-runtime' ? resolve(f.path) : assertSafeFilesystemPath(f.path, 'file');
      const identity = canonicalTarget(safePath);
      if ([...managedTargets].some(existing => existing === identity || existing.startsWith(identity + (process.platform === 'win32' ? '\\' : '/')) || identity.startsWith(existing + (process.platform === 'win32' ? '\\' : '/')))) conflicts.push(`${f.path} (duplicate or overlapping managed target)`);
      managedTargets.add(identity);
      // Installed preflight runtime files are planned and removed by planPreflightRuntimeUninstall (ADR-014); they never block here.
      if (f.kind === 'preflight-runtime') continue;
      const exists = existsSync(f.path);
      const current = exists ? readFileSync(f.path) : undefined;
      // An earlier uninstall restored settings.json and recorded it (#295, ADR-016): later uninstalls leave it alone.
      if (receipt.claudeSettingsRestored && f.kind === 'config') {
        actions.push(`${f.path}: already restored by an earlier uninstall; left unchanged`);
        continue;
      }
      // Settings with recorded ownership restore per entry (#295): user edits are kept and only owned entries are removed.
      if (receipt.claudeSettings && f.kind === 'config') {
        const settingsRestore = planClaudeSettingsRestore(receipt.claudeSettings, f, current, { restoreAgent: receipt.profile !== 'solo' });
        if (settingsRestore.kind === 'conflict') conflicts.push(`${f.path} (${settingsRestore.reason})`);
        else actions.push(...settingsRestore.actions);
        continue;
      }
      const readState = (state: { absent?: true; content?: string; contentBase64?: string; digest?: string }, label: string): Buffer | undefined | null => {
        if (state.absent) return undefined;
        const content = bytesForEvidence(state);
        if (content !== undefined) return content;
        if (state.digest !== undefined) {
          if (current !== undefined && hashBytes(current) === state.digest) return current;
          conflicts.push(`${f.path} (${label} digest-only evidence; content unavailable or changed)`);
          return null;
        }
        return null;
      };
      const expectedAfter = readState(f.after, 'after');
      const expectedBefore = readState(f.before, 'before');
      if (expectedAfter === null || expectedBefore === null) continue;
      const matches = (expected: Buffer | undefined) => expected === undefined ? current === undefined : current !== undefined && current.equals(expected);
      const block = current !== undefined && !matches(expectedBefore) ? planInstructionBlockRestore(f, current) : undefined;
      if (block?.conflict) {
        conflicts.push(`${f.path} (harness block edited or missing)`);
      } else if (block?.keepsEdits) {
        actions.push(`${f.path}: remove harness block; keep your edits`);
      } else if (block || matches(expectedAfter)) {
        if (expectedBefore === undefined) {
          actions.push(`${f.path}: remove installer-created ${f.kind}`);
        } else {
          actions.push(`${f.path}: restore prior ${f.kind}`);
        }
      } else if (matches(expectedBefore)) {
        actions.push(`${f.path}: already restored`);
      } else {
        conflicts.push(`${f.path} (concurrently modified)`);
      }
    }
  }
  const scalar: InstallationReceipt = { version: 1, target: receipt.target, provenance: 'installer', complete: true, changes: receipt.changes.filter(c => c.path.at(-1) !== 'permissions'), createdContainers: receipt.createdContainers };
  // Host receipts with no scalar fields skip the scalar pass, so an absent or empty target is never parsed as configuration.
  const rest = scalar.changes.length || scalar.createdContainers.length ? planLegacyUninstall(scalar, bom + updated) : { updated: bom + updated, actions: [] as string[], conflicts: [] as string[] };
  conflicts.push(...rest.conflicts); actions.push(...rest.actions);
  return { updated: conflicts.length ? text : rest.updated, actions, conflicts };
}

/** `claudeSettings` marks the per-entry settings.json plan (#295, ADR-016). Claude Code config plans are applied last with or without it (applyManagedFilePlan). */
export type ManagedRestorePlan = { backupDir: string; plans: { path: string; exists: boolean; current: Buffer | undefined; next: Buffer | undefined; keepsEdits?: boolean; keptLabel?: string; claudeSettings?: true }[] };

/** Pre-write backup of one managed file inside a restore's backup directory: `<hash16>-<basename>` (#295 R1 recovery). */
export function managedBackupPath(backupDir: string, path: string): string {
  return join(backupDir, `${hash(canonicalTarget(path)).slice(0, 16)}-${basename(path)}`);
}

/**
 * Directory for the restored marker of a receipt read from receiptPath (#295 R3). It is the recovery directory when that
 * directory's active head is the same receipt, so a copy passed with --receipt does not leave the real chain unmarked;
 * otherwise it is the directory of the receipt itself. Discovery errors in the recovery directory are thrown to the caller.
 */
export function restoredMarkerDirectory(receiptPath: string, receipt: V2Receipt, recoveryDirectory: string): string {
  const own = dirname(resolve(receiptPath));
  const recovery = resolve(recoveryDirectory);
  if (own === recovery) return own;
  const head = discoverReceiptChain(recovery, receipt.target, 'claude-code').head;
  return head !== undefined && isLineageReceipt(head.receipt) && head.receipt.id === receipt.id ? recovery : own;
}

export function prepareManagedFilePlan(receipt: V2Receipt, backupParent: string): ManagedRestorePlan {
  if (!receipt.managedFiles?.length) return { backupDir: '', plans: [] };
  assertSafeFilesystemPath(backupParent, 'directory');
  const backupDir = assertSafeFilesystemPath(join(backupParent, `${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}`), 'directory');
  if (existsSync(backupDir)) throw new Error(`Backup destination already exists: ${backupDir}`);
  const plans: ManagedRestorePlan['plans'] = [];
  const targets = new Set<string>();
  for (const f of receipt.managedFiles) {
    // Preflight runtime paths are not path-checked here: a symlink or directory there is kept and reported by planPreflightRuntimeUninstall.
    const safePath = f.kind === 'preflight-runtime' ? resolve(f.path) : assertSafeFilesystemPath(f.path, 'file');
    const identity = canonicalTarget(safePath);
    if ([...targets].some(existing => existing === identity || existing.startsWith(identity + (process.platform === 'win32' ? '\\' : '/')) || identity.startsWith(existing + (process.platform === 'win32' ? '\\' : '/')))) throw new Error(`Duplicate or overlapping managed restore target: ${f.path}`);
    targets.add(identity);
    if (f.kind === 'preflight-runtime') continue;
    const exists = existsSync(f.path);
    const current = exists ? readFileSync(f.path) : undefined;
    const stateMatches = (state: { absent?: true; content?: string; contentBase64?: string; digest?: string }) => {
      if (state.absent) return current === undefined;
      const content = bytesForEvidence(state);
      if (content) return current?.equals(content) ?? false;
      return state.digest !== undefined && current !== undefined && hashBytes(current) === state.digest;
    };
    const beforeKnown = 'absent' in f.before || bytesForEvidence(f.before) !== undefined;
    const afterKnown = 'absent' in f.after || bytesForEvidence(f.after) !== undefined;
    // A restored marker means settings.json was already restored by an earlier uninstall: it is left alone (#295, ADR-016).
    if (receipt.claudeSettingsRestored && f.kind === 'config') continue;
    if (stateMatches(f.before)) continue;
    if (receipt.claudeSettings && f.kind === 'config') {
      // Same per-entry plan as planV2Restore (#295); a conflict here means the file changed after review.
      const settingsRestore = planClaudeSettingsRestore(receipt.claudeSettings, f, current, { restoreAgent: receipt.profile !== 'solo' });
      if (settingsRestore.kind === 'conflict') throw new Error(`Managed file changed after restore preflight: ${f.path}`);
      if (settingsRestore.kind === 'write') plans.push({ path: f.path, exists, current, next: settingsRestore.next, claudeSettings: true, ...(settingsRestore.keepsEdits ? { keepsEdits: true, keptLabel: 'harness entries removed; other content kept' } : {}) });
      continue;
    }
    const block = current !== undefined ? planInstructionBlockRestore(f, current) : undefined;
    if (block?.conflict) throw new Error(`Managed file changed after restore preflight: ${f.path}`);
    if (block) {
      plans.push({ path: f.path, exists, current, next: block.next, ...(block.keepsEdits ? { keepsEdits: true } : {}) });
      continue;
    }
    if (stateMatches(f.after)) {
      if (!beforeKnown) throw new Error(`Managed restore lacks recoverable prior content for ${f.path}; digest-only prior state cannot authorize reconstruction.`);
      plans.push({ path: f.path, exists, current, next: 'absent' in f.before ? undefined : bytesForEvidence(f.before) });
    } else {
      if (!afterKnown) throw new Error(`Managed restore cannot safely establish digest-only after state for ${f.path}`);
      throw new Error(`Managed file changed after restore preflight: ${f.path}`);
    }
  }
  return { backupDir, plans };
}

/**
 * A managed restore that stopped part way. settingsWriteStarted is true once a write or removal of a Claude Code settings
 * entry (the runs-last plans) began, including a write that then failed; it is false when the failure came before that
 * point, so the uninstall flow knows whether settings.json may have changed (#295 R1, ADR-016).
 */
export class ManagedRestoreError extends Error {
  readonly settingsWriteStarted: boolean;
  constructor(message: string, settingsWriteStarted: boolean) {
    super(message);
    this.name = 'ManagedRestoreError';
    this.settingsWriteStarted = settingsWriteStarted;
  }
}

export function applyManagedFilePlan(receipt: V2Receipt, backupParent: string, prepared = prepareManagedFilePlan(receipt, backupParent), io: { writeBackup?: (path: string, content: Buffer) => void } = {}): { backups: string[]; modified: string[] } {
  const backups: string[] = [];
  const modified: string[] = [];
  if (!receipt.managedFiles?.length) return { backups, modified };
  assertSafeFilesystemPath(backupParent, 'directory');
  assertSafeFilesystemPath(prepared.backupDir, 'directory');
  if (existsSync(prepared.backupDir)) throw new Error(`Backup destination changed after preflight: ${prepared.backupDir}`);
  // Claude Code settings.json plans run last, whether they carry per-entry ownership (claudeSettings) or are a legacy
  // whole-file restore: a failure in any other file then leaves settings.json unstripped, so a rerun does not strip a
  // further copy of a harness rule again (#295, ADR-016). Other hosts keep their order.
  const claudeConfigPaths = new Set(receipt.host === 'claude-code' ? (receipt.managedFiles ?? []).filter(file => file.kind === 'config').map(file => canonicalTarget(file.path)) : []);
  const runsLast = (plan: ManagedRestorePlan['plans'][number]) => plan.claudeSettings === true || claudeConfigPaths.has(canonicalTarget(plan.path));
  const ordered = [...prepared.plans.filter(plan => !runsLast(plan)), ...prepared.plans.filter(plan => runsLast(plan))];
  let settingsWriteStarted = false;
  for (const plan of ordered) {
    try {
      assertSafeFilesystemPath(plan.path, 'file');
      const current = existsSync(plan.path) ? readFileSync(plan.path) : undefined;
      if (current === undefined ? plan.current !== undefined : plan.current === undefined || !current.equals(plan.current)) throw new Error(`Managed file changed after preflight: ${plan.path}`);
      if (plan.current !== undefined) {
        mkdirSync(prepared.backupDir, { recursive: true, mode: 0o700 });
        const backupPath = managedBackupPath(prepared.backupDir, plan.path);
        if (io.writeBackup) io.writeBackup(backupPath, plan.current);
        else writeFileSync(backupPath, plan.current, { flag: 'wx', mode: 0o600 });
        backups.push(backupPath);
      }
      // Marked before the write or removal starts, so a write that fails part way still counts as started.
      if (runsLast(plan)) settingsWriteStarted = true;
      if (plan.next === undefined) { if (plan.exists) unlinkSync(plan.path); modified.push(`${plan.path} (removed)`); }
      else { writeFileSync(plan.path, plan.next); modified.push(`${plan.path} (${plan.keepsEdits ? (plan.keptLabel ?? 'harness block removed; other content kept') : 'restored'})`); }
    } catch (err) {
      throw new ManagedRestoreError(`Managed restore partially completed; completed: ${modified.join(', ') || '(none)'}. Backups: ${backups.join(', ') || '(none)'}. Cause: ${String(err)}`, settingsWriteStarted);
    }
  }
  return { backups, modified };
}
