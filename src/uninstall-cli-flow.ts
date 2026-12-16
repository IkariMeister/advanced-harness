import { existsSync, lstatSync, readFileSync, readdirSync, rmdirSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, join, sep } from 'node:path';
import type { AnyReceipt } from './installation-receipt.ts';
import { planUninstall } from './installation-receipt.ts';
import {
  abandonClaudeSettingsRestoredMarker,
  applyManagedFilePlan,
  beginClaudeSettingsRestoredMarker,
  claudeSettingsNeedsRestoredMarker,
  finishClaudeSettingsRestoredMarker,
  isLineageReceipt,
  ManagedRestoreError,
  managedBackupPath,
  planV2Restore,
  prepareManagedFilePlan,
  restoredMarkerDirectory,
  supersededReceiptCopyHead,
  type ManagedFileEvidence,
  type PendingSuccessor,
} from './receipt-lineage.ts';
import type { HostId } from './host-registry.ts';
import { finishGitExclude, previewGitExclude, type GitExcludeOwner } from './git-exclude.ts';
import { applyPreflightRuntimeUninstall, planPreflightRuntimeUninstall } from './preflight-runtime-install.ts';
import { finishCanonicalHook, previewCanonicalHookRemoval, type CanonicalHookOwner } from './canonical-git-hook.ts';

export async function runUninstallFlow(input: {
  receipt: AnyReceipt;
  current: string;
  confirm: (message: string) => Promise<string>;
  output: (message: string) => void;
  error: (message: string) => void;
  save: (updated: string) => void;
  backupParent?: string;
  /**
   * Path of the receipt being restored. Its restored marker goes to the recovery directory when that directory's active head
   * is this receipt, otherwise beside this receipt; without a path it goes to backupParent (#295 R3, ADR-016).
   */
  receiptPath?: string | undefined;
  host?: HostId;
  /** Directory that bounds empty-directory pruning (project root, or the Antigravity global config directory). */
  pruneRoot?: string | undefined;
  /** Project root whose local Git exclude block this host releases; omitted for global targets. */
  excludeRoot?: string | undefined;
  /** Host-owned work outside the receipt: listed with the planned actions, re-checked after confirmation, applied after the managed restore succeeds. */
  hostStep?: { actions: string[]; verify?(): void; apply(): string[] } | undefined;
}): Promise<number> {
  // Claude Code only: a receipt copy that the recovery directory shows as superseded is refused before any write, backup, or prompt (#295 Minor 2):
  // an uninstall that restored settings.json again would strip rules the user re-added since. A copy with no record there is not refused.
  // Other hosts' receipts skip this check entirely, so their uninstall reads no recovery-directory chain for it.
  if (input.receiptPath !== undefined && input.backupParent !== undefined && isLineageReceipt(input.receipt) && input.receipt.host === 'claude-code') {
    let activeHead: string | undefined;
    try { activeHead = supersededReceiptCopyHead(input.receipt, input.backupParent, 'claude-code'); }
    catch (err) {
      input.error(`Uninstall blocked before confirmation: the recovery directory could not be checked for the receipt copy. No writes made. ${String(err)}`);
      return 1;
    }
    if (activeHead !== undefined) {
      input.error(`Uninstall blocked: ${input.receiptPath} is a superseded copy of a receipt; the active receipt in the recovery directory is ${activeHead}. No configuration, backup, or receipt writes made. Rerun uninstall without --receipt to use the active receipt.`);
      return 1;
    }
  }
  const plan = planUninstall(input.receipt, input.current);
  // Per-entry settings restore (#295) re-reads the file at each step; its bytes are compared again after confirmation so an edit made during the prompt blocks.
  // A receipt whose settings.json was already restored (restored marker) leaves the file alone, so it is not re-read here.
  const settingsPath = isLineageReceipt(input.receipt) && input.receipt.claudeSettings && !input.receipt.claudeSettingsRestored ? input.receipt.managedFiles?.find(file => file.kind === 'config')?.path : undefined;
  const readOptional = (path: string): Buffer | undefined => existsSync(path) ? readFileSync(path) : undefined;
  const reviewedSettings = settingsPath === undefined ? undefined : readOptional(settingsPath);
  const markerNeeded = input.backupParent !== undefined && claudeSettingsNeedsRestoredMarker(input.receipt);
  if (plan.conflicts.length) {
    input.error(`Uninstall blocked by concurrent edits to: ${plan.conflicts.join(', ')}. No fields changed.`);
    if (plan.conflicts.some(conflict => conflict.endsWith('(opaque legacy array)'))) {
      input.error('A legacy permission array no longer matches its recorded state. Run npm run harness:update and type migrate at the legacy permission migration prompt to record the current state, then rerun uninstall.');
    }
    return 1;
  }
  if (isLineageReceipt(input.receipt) && input.receipt.managedFiles?.length) {
    const managed = planV2Restore(input.receipt, input.current);
    if (managed.conflicts.length) {
      input.error(`Uninstall blocked by managed-file conflicts: ${managed.conflicts.join(', ')}. No configuration, managed-file, receipt, or backup writes made.`);
      return 1;
    }
  }
  // The restored marker's directory is chosen before any output or prompt, so an unreadable recovery directory stops here (#295 R3).
  let markerDirectory: string | undefined;
  if (markerNeeded && input.backupParent !== undefined) {
    try {
      markerDirectory = isLineageReceipt(input.receipt) && input.receiptPath !== undefined
        ? restoredMarkerDirectory(input.receiptPath, input.receipt, input.backupParent)
        : input.backupParent;
    } catch (err) {
      input.error(`Uninstall blocked before confirmation: the recovery directory could not be checked for the active receipt. No writes made. ${String(err)}`);
      return 1;
    }
  }
  // Installed preflight runtime (ADR-014): planned here, re-checked after confirmation, applied after the managed restore.
  const runtimeManagedFiles = isLineageReceipt(input.receipt) ? input.receipt.managedFiles ?? [] : [];
  const runtime = planPreflightRuntimeUninstall(runtimeManagedFiles);
  input.output(`Planned actions (${plan.actions.length + (input.hostStep?.actions.length ?? 0) + runtime.actions.length}):`);
  for (const action of [...plan.actions, ...(input.hostStep?.actions ?? []), ...runtime.actions]) input.output(`  ${action}`);
  const excludeOwner = (['opencode', 'claude-code', 'antigravity'] as const).find(owner => owner === (input.host ?? 'opencode')) as GitExcludeOwner | undefined;
  const exclude = excludeOwner ? previewGitExclude(input.excludeRoot, excludeOwner, input.output, { remove: true }) : undefined;
  const canonicalHook = excludeOwner ? previewCanonicalHookRemoval(input.excludeRoot, excludeOwner as CanonicalHookOwner, input.output) : undefined;
  if ((await input.confirm('Type uninstall to continue: ')).trim() !== 'uninstall') {
    input.output('Cancelled; no configuration writes made.');
    return 0;
  }
  try { input.hostStep?.verify?.(); }
  catch (err) { input.error(`Uninstall blocked because the host step's files changed during confirmation: ${err instanceof Error ? err.message : String(err)}. No writes made.`); return 1; }
  const reviewedAgain = planUninstall(input.receipt, input.current);
  if (reviewedAgain.conflicts.length) {
    input.error(`Uninstall blocked because restore evidence changed during confirmation: ${reviewedAgain.conflicts.join(', ')}. No writes made.`);
    return 1;
  }
  if (reviewedAgain.updated !== plan.updated) {
    input.error('Uninstall plan changed during confirmation. No writes made; review and retry.');
    return 1;
  }
  const runtimeAgain = planPreflightRuntimeUninstall(runtimeManagedFiles);
  if (JSON.stringify({ remove: runtime.remove, kept: runtime.kept, folders: runtime.folders }) !== JSON.stringify({ remove: runtimeAgain.remove, kept: runtimeAgain.kept, folders: runtimeAgain.folders })) {
    input.error('Uninstall blocked because the installed preflight runtime changed during confirmation. No writes made.');
    return 1;
  }
  if (settingsPath !== undefined) {
    const now = readOptional(settingsPath);
    const same = reviewedSettings === undefined ? now === undefined : now !== undefined && now.equals(reviewedSettings);
    if (!same) {
      input.error(`Uninstall blocked because ${settingsPath} changed during confirmation. No writes made.`);
      return 1;
    }
  }
  if (isLineageReceipt(input.receipt) && input.receipt.managedFiles?.length) {
    const managed = planV2Restore(input.receipt, input.current);
    if (managed.conflicts.length) {
      input.error(`Uninstall blocked because managed-file evidence changed during confirmation: ${managed.conflicts.join(', ')}. No writes made.`);
      return 1;
    }
  }
  let managedExecution: ReturnType<typeof prepareManagedFilePlan> | undefined;
  if (isLineageReceipt(input.receipt) && input.receipt.managedFiles?.length && input.backupParent) {
    try { managedExecution = prepareManagedFilePlan(input.receipt, input.backupParent); }
    catch (err) { input.error(`Uninstall preflight failed; no writes made: ${String(err)}`); return 1; }
  }
  // Restored marker (#295, ADR-016): the pending successor is written before the first managed write and finished only after
  // settings.json is restored. The recovery text follows what this uninstall did to settings.json (settingsWriteStarted), never
  // its current content: a failure before any settings write clears the marker; a failure once a settings write started keeps it.
  const preRestoreSettings = markerNeeded ? readOptional(input.receipt.target)?.toString('utf8') : undefined;
  let saved = false;
  if (plan.updated === input.current) {
    input.output('No configuration changes needed; no backup or configuration write created.');
  } else {
    input.save(plan.updated);
    saved = true;
  }
  if (isLineageReceipt(input.receipt) && input.receipt.managedFiles?.length && input.backupParent) {
    let marker: PendingSuccessor | undefined;
    let markerFinished = false;
    let markerInRecovery = false;
    // The settings.json entry (the Claude Code target) and whether its restore is planned at all (a no-op plan has none).
    const configEntry = input.receipt.managedFiles?.find(file => file.kind === 'config');
    const settingsPlanned = managedExecution?.plans.some(planned => configEntry !== undefined && planned.path === configEntry.path) ?? false;
    // Whether this uninstall started writing settings.json: a saved target, or the settings plan's write or removal.
    let settingsWriteStarted = saved;
    try {
      if (markerNeeded && markerDirectory !== undefined) {
        marker = beginClaudeSettingsRestoredMarker(markerDirectory, input.receipt);
        markerInRecovery = resolve(markerDirectory) === resolve(input.backupParent);
      }
      let fileResult: ReturnType<typeof applyManagedFilePlan>;
      try { fileResult = applyManagedFilePlan(input.receipt, input.backupParent, managedExecution); }
      catch (err) {
        if (err instanceof ManagedRestoreError && err.settingsWriteStarted) settingsWriteStarted = true;
        throw err;
      }
      if (settingsPlanned) settingsWriteStarted = true;
      for (const mod of fileResult.modified) input.output(`Managed file restored: ${mod}`);
      for (const backup of fileResult.backups) input.output(`Private backup: ${backup}`);
      // The marker is finished as soon as settings.json is restored, so later cleanup cannot leave it pending (#295, ADR-016).
      if (marker) {
        finishClaudeSettingsRestoredMarker(marker, readOptional(input.receipt.target)?.toString('utf8'));
        markerFinished = true;
        input.output('Receipt marked: settings.json restored; a later install starts its settings ownership from the current file.');
      }
      if (input.pruneRoot) for (const dir of pruneInstalledDirectories(input.receipt, input.pruneRoot)) input.output(`Removed empty installer directory: ${dir}`);
    } catch (err) {
      if (marker && !markerFinished) {
        const backupPath = managedExecution && configEntry ? managedBackupPath(managedExecution.backupDir, configEntry.path) : undefined;
        // Only a failure before any settings.json write may clear the marker; the file's content is not consulted for that.
        if (!settingsWriteStarted && abandonClaudeSettingsRestoredMarker(marker, preRestoreSettings) === 'cleared') {
          input.error(`Uninstall partially completed; settings.json was not changed and the pending restored marker was cleared. ${String(err)}. Review completed work and backups before retrying.`);
          return 1;
        }
        input.error(pendingMarkerMessage({ receipt: input.receipt, markerPath: marker.path, inRecovery: markerInRecovery, configEntry, settingsWriteStarted, settingsPlanned, backupPath, cause: String(err) }));
        return 1;
      }
      input.error(`Uninstall partially completed${saved ? '; configuration was restored' : ''}. ${String(err)}. Review completed work and backups before retrying.`);
      return 1;
    }
  }
  if (runtime.actions.length) {
    let runtimeResult: ReturnType<typeof applyPreflightRuntimeUninstall>;
    try { runtimeResult = applyPreflightRuntimeUninstall(runtime); }
    catch (err) {
      input.error(`Uninstall partially completed; the preflight runtime was not fully removed. ${String(err)}. Review completed work and backups before retrying.`);
      return 1;
    }
    for (const path of runtimeResult.removed) input.output(`Preflight runtime file removed: ${path}`);
    for (const kept of runtimeResult.kept) input.output(`Kept preflight runtime file (${kept.reason}): ${kept.path}`);
    for (const folder of runtimeResult.removedFolders) input.output(`Removed empty preflight runtime folder: ${folder}`);
  }
  if (input.hostStep) {
    try { for (const line of input.hostStep.apply()) input.output(line); }
    catch (err) {
      input.error(`Uninstall partially completed; managed files were restored but the host step failed. ${String(err)}. Review completed work and backups before retrying.`);
      return 1;
    }
  }
  finishGitExclude(exclude, input.output, input.error);
  if (!finishCanonicalHook(canonicalHook, input.output, input.error)) return 1;
  return 0;
}

/**
 * Recovery text for a pending restored marker that could not be recorded (#295 R1, ADR-016). It reports only what this
 * uninstall did to settings.json (settingsWriteStarted, settingsPlanned), never the file's current content: a user's
 * further copy of a harness rule looks the same as a harness entry, so the content cannot decide the step.
 */
function pendingMarkerMessage(input: {
  receipt: AnyReceipt; markerPath: string; inRecovery: boolean; configEntry: ManagedFileEvidence | undefined;
  settingsWriteStarted: boolean; settingsPlanned: boolean; backupPath: string | undefined; cause: string;
}): string {
  const { receipt, markerPath, inRecovery, configEntry, settingsWriteStarted, settingsPlanned, backupPath, cause } = input;
  const location = inRecovery
    ? `Uninstall partially completed: the restored marker could not be recorded, so the pending receipt ${markerPath} is kept. Install, update, and uninstall stop until it is resolved.`
    : `Uninstall partially completed: the restored marker could not be recorded, so the pending receipt ${markerPath} is kept beside the --receipt copy. Install and update read only the recovery directory, so they do not see it.`;
  const deleteAndRerun = `Delete ${markerPath}, then rerun uninstall.`;
  // In the recovery directory the pending receipt becomes the active head, so a rerun must not pass a --receipt copy (#295 B2).
  const markComplete = `Set "status" to "complete" and "complete" to true in ${markerPath}, then rerun uninstall${inRecovery ? ' without --receipt' : ` with --receipt ${markerPath}`}.`;
  const backup = backupPath !== undefined && existsSync(backupPath) ? backupPath : undefined;
  if (!isLineageReceipt(receipt) || !receipt.claudeSettings || !configEntry) {
    // A whole-file restore never removes single rules, so a rerun cannot strip a further copy; a damaged or edited file stops it instead.
    const restoreNote = !settingsWriteStarted ? ''
      : backup !== undefined
        ? ` If settings.json was edited or truncated after the partial restore, save a copy of the current settings.json first, then restore it from the pre-write backup ${backup}, rerun uninstall, and re-add your own later changes; otherwise the rerun stops with "concurrently modified".`
        : ' If settings.json was created or edited after the partial restore, the rerun stops with "concurrently modified"; move your edits aside before rerunning.';
    return `${location} This receipt has no per-entry settings record, so settings.json is restored as a whole file, and a rerun does not remove individual rules. ${deleteAndRerun}${restoreNote} ${cause}`;
  }
  if (settingsWriteStarted) {
    // The restore may have removed entries, so a rerun must not repeat it: the receipt is marked complete instead (leftovers stay, a further copy is kept).
    const restoreNote = backup !== undefined ? ` If settings.json is damaged (for example, invalid JSON), save a copy of the current settings.json first, then restore it from the pre-write backup ${backup}, rerun uninstall, and re-add your own later changes.` : '';
    return `${location} This uninstall started writing settings.json, so the restore may have removed harness entries. ${markComplete} A rerun then leaves settings.json alone, so a further copy of a harness rule that you added is kept.${restoreNote} Leftover harness entries can be removed by hand as described in docs/installation.md. ${cause}`;
  }
  if (settingsPlanned) {
    // Nothing was written, so the rerun removes each harness entry once, as this uninstall would have.
    return `${location} This uninstall did not write settings.json, and nothing was removed from it. ${deleteAndRerun} The rerun removes each harness entry once. ${cause}`;
  }
  // No harness entries were left to remove when this uninstall ran (a no-op plan), so marking complete cannot strip anything later.
  return `${location} This uninstall did not write settings.json, and it had no harness entries to remove. ${markComplete} A rerun then leaves settings.json alone, so a further copy of a harness rule that you added is kept. ${cause}`;
}

// Prunes only directories the install created. Candidates are ancestors of managed files whose recorded
// prior state is absent, strictly inside pruneRoot, and removed only when empty after restore. The
// top-level .claude and .agents containers are never pruned: the receipt cannot prove they were absent
// before install, so they are left in place even when empty. Non-empty directories are never touched.
export function pruneInstalledDirectories(receipt: AnyReceipt, pruneRoot: string): string[] {
  if (!isLineageReceipt(receipt) || !receipt.managedFiles?.length) return [];
  const root = resolve(pruneRoot);
  const containers = [join(root, '.claude'), join(root, '.agents')];
  const candidates = new Set<string>();
  for (const file of receipt.managedFiles) {
    if (!('absent' in file.before)) continue;
    for (let dir = resolve(dirname(file.path)); ; dir = dirname(dir)) {
      const rel = relative(root, dir);
      if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) break;
      candidates.add(dir);
    }
  }
  const removed: string[] = [];
  for (const dir of [...candidates].sort((a, b) => b.length - a.length)) {
    if (containers.some(container => relative(container, dir) === '')) continue;
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.isSymbolicLink() || readdirSync(dir).length) continue;
    rmdirSync(dir);
    removed.push(dir);
  }
  return removed;
}
