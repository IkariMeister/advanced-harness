import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  agentDirectories,
  askAssignments,
  chooseConfiguration,
  discoverConfigurations,
  findMarkdownConflicts,
  loadNativeDefinitions,
  modelReference,
  nativeRoles,
  parseConfiguration,
  projectConfiguration,
  saveInstallation,
  updateNativeConfiguration,
  type Ask
} from './native-installer.ts';
import { DiagnosticError, printReport, verifyRuntime } from './native-diagnostics.ts';
import { chooseModelCatalog, type ModelDiscovery } from './opencode-model-catalog.ts';
import { assertSafeFilesystemPath, canonicalManagedPath } from './installation-receipt.ts';
import {
  createSuccessorReceipt,
  discoverReceiptChain,
  finalizeSuccessor,
  isLineageReceipt,
  receiptReconciliationOptions,
  recoverFailedSuccessor,
  revalidatePendingSuccessor,
  writePendingSuccessor
} from './receipt-lineage.ts';
import { checkRemoteHead, checkRemoteReleaseTag, compareInstalledAndSource, detectReleaseTag, readSourceVersion, toVersionStamp, type Runner } from './harness-version.ts';
import { planUpdate, type UpdatePlan } from './update-planner.ts';
import { isPreviousNpmPreflightRule } from './role-definitions.ts';
import { nowLiveLines, type PermissionRule, type ReconciliationResult } from './permission-reconciliation.ts';
import { applyLegacyPermissionMigration, planLegacyPermissionMigration } from './legacy-permission-migration.ts';
import {
  applyOpenCodeCommandDeployment,
  buildOpenCodeCommandManagedEvidence,
  planOpenCodeCommandDeployment,
  preflightOpenCodeCommandDeployment,
  type WorkflowCommandId
} from './workflow-commands.ts';
import { parseHostSelection, HOST_CAPABILITIES, describeBlockedHost, describeModelSupport, getHostAdapter, isCodexOnly, selectNativeHost, type HostId } from './host-registry.ts';
import { globalDefaultsNotice, lookupGlobalDefaults, prepareSharedLocationStep, runSharedLocationStep, type PreparedSharedLocationStep } from './project-setup.ts';
import { checkAntigravityConfigMerge } from './antigravity-adapter.ts';
import { canonicalProcedurePath, discoverProcedureSkills, planProcedureDeployment, procedureManagedEvidence, applyProcedureFiles, preflightProcedureFiles, assertNoForeignManagedFileClaims } from './procedure-deployment.ts';
import {
  applyPreflightRuntimeDeployment,
  confirmPreflightRuntimeUpdate,
  formatPartialRuntimeRecoveryMessage,
  isPreflightRuntimeUnchanged,
  planPreflightRuntimeDeployment,
  preflightPreflightRuntimeDeployment,
  prepareOpenCodePreflightRuntime,
  type PreflightRuntimeFileDeployment
} from './preflight-runtime-install.ts';
import { finishCanonicalHook, previewCanonicalHookRemoval, promptCanonicalHook } from './canonical-git-hook.ts';
import { finishGitExclude, previewGitExclude } from './git-exclude.ts';
import {
  askCustomModuleList,
  assertRemovedModuleFilesMatch,
  defaultModuleSelection,
  diffModuleSelections,
  formatModuleSummary,
  formatProfileSummary,
  gateTextForModules,
  hasModule,
  parseInstallProfile,
  planRemovedModuleFiles,
  profileBlockReason,
  resolveInstallModules,
  validateInstallModuleSelection,
  type InstallModuleSelection,
  type InstallProfileId,
} from './install-modules.ts';
import { recordedClaudeProfile } from './claude-code-adapter.ts';
import type { ReceiptProfile } from './receipt-lineage.ts';

export interface UpdateFlowOptions {
  scope?: string;
  project?: string;
  config?: string;
  opencode?: string;
  checkRemote?: boolean;
  host?: string;
  context?: string;
  changeSharedLocations?: boolean;
  preset?: string;
  modules?: string;
  /** Installation profile (#281). Update never prompts; omitted keeps the recorded profile. */
  profile?: string;
}

export interface UpdateFlowDependencies {
  ask: Ask;
  output(message: string): void;
  error(message: string): void;
  cwd?: string;
  home?: string;
  xdgConfigHome?: string;
  recoveryDirectory?: string;
  agentsDirectory?: string;
  workflowCommandsDirectory?: string;
  skillsDirectory?: string;
  applyWorkflowCommands?: typeof applyOpenCodeCommandDeployment;
  applyPreflightRuntime?: typeof applyPreflightRuntimeDeployment;
  harnessRoot?: string;
  environment?: NodeJS.ProcessEnv;
  runCommand?: Runner;
  loadDefinitions?: typeof loadNativeDefinitions;
  updateConfiguration?: typeof updateNativeConfiguration;
  save?: typeof saveInstallation;
  writePending?: typeof writePendingSuccessor;
  finalize?: typeof finalizeSuccessor;
  verify?: typeof verifyRuntime;
  printReport?: typeof printReport;
  getHostAdapter?: typeof getHostAdapter;
  sharedLocations?: typeof runSharedLocationStep;
  discoverModels?: ModelDiscovery;
}

export async function runUpdateFlow(options: UpdateFlowOptions, deps: UpdateFlowDependencies): Promise<number> {
  const { ask, output, error: errorOutput } = deps;
  const cwd = deps.cwd ?? process.cwd();
  const home = deps.home ?? homedir();
  const env = deps.environment ?? process.env;
  const harnessRoot = deps.harnessRoot ?? resolve(fileURLToPath(new URL('..', import.meta.url)));

  const selectedHosts: HostId[] = options.host ? parseHostSelection(options.host) : ['opencode'];

  let scope = options.scope;
  const codexOnly = isCodexOnly(selectedHosts);
  const scopeDefault = codexOnly ? 'global' : 'project';
  while (!scope || !['project', 'global'].includes(scope)) {
    scope = (await ask('Update scope: project or global', scopeDefault)) || scopeDefault;
  }
  if (scope === 'global' && options.project) {
    throw new Error('--project cannot be combined with global scope.');
  }
  if (codexOnly && scope === 'project') {
    errorOutput('Codex update is global only: role profiles live in ~/.codex. Rerun with --scope global. No files were changed.');
    return 2;
  }

  const expand = (path: string) => path.replace(/^(?:~|\$HOME)(?=[/\\]|$)/, home);
  const project = scope === 'project' ? resolve(cwd, expand(options.project ?? ((await ask('Project directory', cwd)) || cwd))) : undefined;
  if (project && (!existsSync(project) || !statSync(project).isDirectory())) {
    throw new Error('Project directory does not exist or is not a directory. Select a valid directory before updating.');
  }

  const dispatch = selectNativeHost(selectedHosts);
  const unsupportedHosts = dispatch.unsupported;

  if (unsupportedHosts.length > 0 || selectedHosts.length > 1) {
    for (const host of unsupportedHosts) {
      errorOutput(`Update blocked: ${HOST_CAPABILITIES[host].displayName} ${describeBlockedHost(host)}. No host adapters or files were changed.`);
      for (const line of describeModelSupport(host)) output(line);
    }
    if (dispatch.multi && unsupportedHosts.length === 0) {
      errorOutput('Multi-host simultaneous update is not supported. Update each host deliberately.');
    }
    return 2;
  }

  if (options.context && dispatch.host !== 'antigravity') throw new Error('--context for model preferences is supported only with --host antigravity.');
  if (options.context && scope !== 'project') throw new Error('--context can be used only with project scope.');

  // Profile (#281, ADR-0021 D2): update never prompts. The recorded profile is kept; a differing --profile stops before any write.
  let requestedProfile: ReceiptProfile | undefined;
  if (options.profile !== undefined) {
    let parsed: InstallProfileId;
    try {
      parsed = parseInstallProfile(options.profile);
    } catch (err) {
      errorOutput(`${err instanceof Error ? err.message : String(err)} No files were changed.`);
      return 2;
    }
    const reason = profileBlockReason(parsed, dispatch.host!, scope as 'project' | 'global');
    if (reason) {
      errorOutput(`${reason} No files were changed.`);
      return 2;
    }
    requestedProfile = parsed as ReceiptProfile;
  }
  const recordedProfile = dispatch.host === 'claude-code'
    ? recordedClaudeProfile({ scope: scope as 'project' | 'global', ...(project ? { project } : {}), home, recoveryDirectory: deps.recoveryDirectory ?? env.ADVANCED_HARNESS_RECOVERY_DIR })
    : undefined;
  if (recordedProfile !== undefined && requestedProfile !== undefined && requestedProfile !== recordedProfile) {
    errorOutput(`Profile switching not yet supported; uninstall, then install with --profile ${requestedProfile}. The installed profile is ${recordedProfile}. No files were changed.`);
    return 2;
  }
  output(`Profile: ${formatProfileSummary(requestedProfile ?? recordedProfile ?? '8-role')}`);
  const hasExplicitModules = options.preset !== undefined || options.modules !== undefined;
  const deferCustomModulePrompt = options.preset === 'custom' && options.modules === undefined;
  const requestedModules: InstallModuleSelection | undefined = (hasExplicitModules && !deferCustomModulePrompt)
    ? resolveInstallModules({ preset: options.preset, modules: options.modules })
    : undefined;
  if (requestedModules) {
    const moduleValidation = validateInstallModuleSelection(requestedModules);
    if (!moduleValidation.ok) {
      for (const err of moduleValidation.errors) errorOutput(`Module selection invalid: ${err}`);
      errorOutput('No files were changed.');
      return 2;
    }
    for (const warning of moduleValidation.warnings) output(`Warning: ${warning}`);
    output(`Requested modules: ${formatModuleSummary(requestedModules)}`);
  }
  // Solo has one session model and no role models, so the per-role model text is not shown for it (F3).
  const soloUpdate = dispatch.host === 'claude-code' && (requestedProfile ?? recordedProfile) === 'solo';
  if (dispatch.host && !soloUpdate) for (const line of describeModelSupport(dispatch.host)) output(line);

  if (dispatch.host === 'antigravity') {
    // Shared-location changes are written before the host update, so an Antigravity
    // config that cannot be merged must stop the update before that step.
    const blocked = checkAntigravityConfigMerge({
      scope: scope as 'project' | 'global',
      project,
      home,
      recoveryDirectory: deps.recoveryDirectory ?? env.ADVANCED_HARNESS_RECOVERY_DIR,
      agentsDirectory: deps.agentsDirectory,
      commandsDirectory: deps.workflowCommandsDirectory,
    });
    if (blocked) {
      errorOutput(blocked);
      return 1;
    }
  }

  let receiptExcludesMemory = false;
  if (project && requestedModules === undefined && !deferCustomModulePrompt && dispatch.host) {
    try {
      const backupDir = deps.recoveryDirectory ?? env.ADVANCED_HARNESS_RECOVERY_DIR ?? join(home, 'Projects', 'advanced-harness-backups');
      const targetForHost = dispatch.host === 'claude-code'
        ? join(project, '.claude', 'settings.json')
        : dispatch.host === 'antigravity'
          ? join(project, '.agents', 'hooks.json')
          : dispatch.host === 'opencode'
            ? (options.config ? resolve(cwd, expand(options.config)) : projectConfiguration(project, discoverConfigurations(project, resolve(join(deps.xdgConfigHome ?? env.XDG_CONFIG_HOME ?? join(home, '.config'), 'opencode')))))
            : undefined;
      if (targetForHost) {
        const preChain = discoverReceiptChain(backupDir, targetForHost, dispatch.host);
        if (preChain.head && isLineageReceipt(preChain.head.receipt) && preChain.head.receipt.modules) {
          receiptExcludesMemory = !hasModule(preChain.head.receipt.modules, 'memory');
        }
      }
    } catch { /* fall back to normal shared-location flow if pre-discovery cannot resolve target */ }
  }
  let deferredSharedLocations: PreparedSharedLocationStep | undefined;
  if (project && hasModule(requestedModules, 'memory') && !receiptExcludesMemory && !deferCustomModulePrompt) {
    // Shared locations are host-neutral, so they are settled once before any host update;
    // actual writes are deferred until the host update is confirmed.
    const lookup = lookupGlobalDefaults({ home, environment: env, xdgConfigHome: deps.xdgConfigHome });
    const notice = globalDefaultsNotice(lookup);
    if (notice) output(notice);
    const sharedDeps = {
      ask,
      output,
      home,
      globalDefaults: lookup.defaults,
      backupParent: deps.recoveryDirectory ?? env.ADVANCED_HARNESS_RECOVERY_DIR ?? join(home, 'Projects', 'advanced-harness-backups'),
      changeLocations: options.changeSharedLocations,
    };
    if (deps.sharedLocations) {
      await deps.sharedLocations(project, sharedDeps);
    } else {
      deferredSharedLocations = await prepareSharedLocationStep(project, sharedDeps);
    }
  }

  const applyDeferredSharedLocations = () => {
    if (!deferredSharedLocations?.apply) return true;
    try {
      deferredSharedLocations.apply();
      return true;
    } catch (err) {
      errorOutput(
        `Host update and receipt already completed, but deferred shared-location step failed: ${err instanceof Error ? err.message : String(err)}. Inspect project context and recovery backups before rerunning.`
      );
      return false;
    }
  };
  const prepareDeferredSharedLocations = async (resolved: InstallModuleSelection): Promise<boolean> => {
    if (!project || !deferCustomModulePrompt || deferredSharedLocations || !hasModule(resolved, 'memory')) return false;
    const lookup = lookupGlobalDefaults({ home, environment: env, xdgConfigHome: deps.xdgConfigHome });
    const notice = globalDefaultsNotice(lookup);
    if (notice) output(notice);
    const sharedDeps = {
      ask,
      output,
      home,
      globalDefaults: lookup.defaults,
      backupParent: deps.recoveryDirectory ?? env.ADVANCED_HARNESS_RECOVERY_DIR ?? join(home, 'Projects', 'advanced-harness-backups'),
      changeLocations: options.changeSharedLocations,
    };
    if (deps.sharedLocations) {
      await deps.sharedLocations(project, sharedDeps);
      return false;
    }
    deferredSharedLocations = await prepareSharedLocationStep(project, sharedDeps);
    return deferredSharedLocations.status === 'saved';
  };

  if (dispatch.host === 'claude-code') {
    const adapter = (deps.getHostAdapter ?? getHostAdapter)('claude-code');
    if (!adapter || !adapter.update) throw new Error('Claude Code host adapter update is not available.');
    const result = await adapter.update({
      profile: requestedProfile,
      scope: scope as 'project' | 'global',
      project,
      home,
      recoveryDirectory: deps.recoveryDirectory ?? env.ADVANCED_HARNESS_RECOVERY_DIR,
      agentsDirectory: deps.agentsDirectory,
      commandsDirectory: deps.workflowCommandsDirectory,
      harnessVersion: toVersionStamp(readSourceVersion(harnessRoot, deps.runCommand)),
      harnessRoot,
      modules: requestedModules,
      ...(deferCustomModulePrompt ? { deferCustomModulePrompt: true, onModulesResolved: prepareDeferredSharedLocations } : {}),
      hasPendingSharedLocations: deferredSharedLocations?.status === 'saved',
      onBeforeApply: () => deferredSharedLocations?.preflight?.(),
      onConfirmed: applyDeferredSharedLocations,
      ask,
      output,
      error: errorOutput,
    });
    return typeof result === 'number' ? result : 0;
  }

  if (dispatch.host === 'codex') {
    const adapter = (deps.getHostAdapter ?? getHostAdapter)('codex');
    if (!adapter || !adapter.update) throw new Error('Codex host adapter update is not available.');
    const result = await adapter.update({
      scope: 'global',
      home,
      recoveryDirectory: deps.recoveryDirectory ?? env.ADVANCED_HARNESS_RECOVERY_DIR,
      agentsDirectory: deps.agentsDirectory,
      commandsDirectory: deps.workflowCommandsDirectory,
      harnessVersion: toVersionStamp(readSourceVersion(harnessRoot, deps.runCommand)),
      harnessRoot,
      modules: requestedModules,
      ...(deferCustomModulePrompt ? { deferCustomModulePrompt: true } : {}),
      ask,
      output,
      error: errorOutput,
    });
    return typeof result === 'number' ? result : 0;
  }

  if (dispatch.host === 'antigravity') {
    const adapter = (deps.getHostAdapter ?? getHostAdapter)('antigravity');
    if (!adapter || !adapter.update) throw new Error('Antigravity host adapter update is not available.');
    const result = await adapter.update({
      scope: scope as 'project' | 'global',
      project,
      home,
      recoveryDirectory: deps.recoveryDirectory ?? env.ADVANCED_HARNESS_RECOVERY_DIR,
      agentsDirectory: deps.agentsDirectory,
      commandsDirectory: deps.workflowCommandsDirectory,
      context: options.context,
      harnessVersion: toVersionStamp(readSourceVersion(harnessRoot, deps.runCommand)),
      harnessRoot,
      modules: requestedModules,
      ...(deferCustomModulePrompt ? { deferCustomModulePrompt: true, onModulesResolved: prepareDeferredSharedLocations } : {}),
      hasPendingSharedLocations: deferredSharedLocations?.status === 'saved',
      onBeforeApply: () => deferredSharedLocations?.preflight?.(),
      onConfirmed: applyDeferredSharedLocations,
      ask,
      output,
      error: errorOutput,
    });
    return typeof result === 'number' ? result : 0;
  }

  const globalDirectory = resolve(join(deps.xdgConfigHome ?? env.XDG_CONFIG_HOME ?? join(home, '.config'), 'opencode'));
  const sources = discoverConfigurations(project, globalDirectory);
  const target = options.config ? resolve(cwd, expand(options.config)) : project ? projectConfiguration(project, sources) : chooseConfiguration(globalDirectory);

  const allowedDirectories = project ? [project, join(project, '.opencode')] : [resolve(globalDirectory)];
  const sameDirectory = (directory: string) => process.platform === 'win32' ? directory.toLowerCase() === dirname(target).toLowerCase() : directory === dirname(target);
  if (!['opencode.json', 'opencode.jsonc'].includes(basename(target)) || !allowedDirectories.some(sameDirectory)) {
    throw new Error('--config must select opencode.json/jsonc inside the chosen project (or its .opencode folder), or the global OpenCode directory.');
  }

  assertSafeFilesystemPath(target, 'file');
  if (!existsSync(target)) {
    throw new Error(`Target configuration file not found: ${target}. Run harness:install first.`);
  }

  const original = readFileSync(target, 'utf8');
  const backupParent = deps.recoveryDirectory ?? env.ADVANCED_HARNESS_RECOVERY_DIR ?? join(home, 'Projects', 'advanced-harness-backups');
  const history = discoverReceiptChain(backupParent, target, 'opencode');
  const previousModules: InstallModuleSelection = history.head && isLineageReceipt(history.head.receipt) && history.head.receipt.modules
    ? history.head.receipt.modules
    : defaultModuleSelection();
  // Defer `--preset custom` without `--modules` until receipt discovery so Enter keeps the active custom list (N3/P1).
  const effectiveModules: InstallModuleSelection = deferCustomModulePrompt
    ? await askCustomModuleList(ask, previousModules, msg => output(msg))
    : (requestedModules ?? previousModules);
  await prepareDeferredSharedLocations(effectiveModules);
  const moduleDiff = diffModuleSelections(previousModules, effectiveModules);
  const workflowsEnabled = hasModule(effectiveModules, 'workflows');
  const skillsEnabled = hasModule(effectiveModules, 'skills');
  const preflightEnabled = hasModule(effectiveModules, 'preflight');
  const gitModuleEnabled = hasModule(effectiveModules, 'git');

  if (!sources.some(source => source.path === target)) {
    sources.push({ path: target, text: original, value: parseConfiguration(original, target) });
  }

  const conflicts = findMarkdownConflicts(sources, target, globalDirectory, project);
  if (conflicts.length) {
    throw new Error(`Existing named Markdown agents may override inline installation. Resolve intentionally, then rerun; no files were changed:\n${conflicts.join('\n')}`);
  }

  const sourceVersion = readSourceVersion(harnessRoot, deps.runCommand);
  const installedStamp = history.head && isLineageReceipt(history.head.receipt) ? history.head.receipt.harnessVersion : undefined;
  const versionComparison = compareInstalledAndSource(installedStamp, sourceVersion);

  output('Harness Version Discovery:');
  output(`  Harness checkout: ${sourceVersion.version} (${sourceVersion.commit})${sourceVersion.dirty ? ' [dirty local changes]' : ''}`);
  if (installedStamp) {
    output(`  Installed version: ${installedStamp.version} (${installedStamp.commit})`);
  } else {
    output('  Installed version: unknown (legacy or unversioned receipt)');
  }
  output(`  Local status: ${versionComparison}`);

  const releaseTag = detectReleaseTag(harnessRoot, deps.runCommand);
  if (releaseTag) output(`  Release tag: ${releaseTag}`);
  const remoteTarget = releaseTag ? 'newer release tags (v*)' : 'newer versions on origin/main';

  let checkRemote = options.checkRemote;
  if (checkRemote === undefined) {
    const answer = await ask(`Check remote repository for ${remoteTarget}? (read-only git ls-remote)`, 'no');
    checkRemote = /^(y|yes)$/i.test(answer.trim());
  }

  if (checkRemote && releaseTag) {
    // Release-tag checkouts are compared with release tags only, so unreleased main work is never offered.
    output('Checking remote release tags...');
    const release = checkRemoteReleaseTag(harnessRoot, releaseTag, deps.runCommand);
    output(`  Remote status: ${release.status}${release.latestTag ? ` (newest release: ${release.latestTag})` : ''}`);
    if (release.status === 'release-available' && release.latestTag) {
      output(`\nNOTICE: ${release.latestTag} is available (this checkout is on ${releaseTag}).`);
      output('The harness update workflow is report/preview-only and does not automatically modify your repository.');
      output('To update your harness checkout, run:');
      output(`  git fetch --tags origin && git checkout ${release.latestTag}`);
      output('Then rerun npm run harness:update to preview and apply changes.\n');
    }
  } else if (checkRemote) {
    output('Checking remote origin/main...');
    const remote = checkRemoteHead(harnessRoot, deps.runCommand);
    output(`  Remote status: ${remote.status}${remote.remoteHead ? ` (origin/main: ${remote.remoteHead})` : ''}`);
    if (remote.status === 'remote-newer') {
      output('\nNOTICE: A newer version of the harness is available on origin/main.');
      output('The harness update workflow is report/preview-only and does not automatically modify your repository.');
      output('To update your harness checkout, run:');
      output('  git pull origin main');
      output('Then rerun npm run harness:update to preview and apply changes.\n');
    }
  }

  // ADR-014: Operator's template uses the installed runtime command that the install wrote, so an unchanged template is
  // not reported as a prompt change. A changed command is shown as a template difference in the preview below.
  // The runtime plan is computed here, read-only; its files are written before the successor receipt is finalized (ADR-014 D5).
  const preflightRuntime = prepareOpenCodePreflightRuntime({ home, scope: scope as 'project' | 'global', ...(project ? { project } : {}), harnessRoot, stamp: toVersionStamp(sourceVersion) });
  const installedPreflight = { folder: preflightRuntime.folder, command: preflightRuntime.command };
  const definitions = (deps.loadDefinitions ?? loadNativeDefinitions)(
    deps.agentsDirectory ?? fileURLToPath(new URL('../agents/', import.meta.url)),
    installedPreflight.command
  );

  let planningText = original;
  let existingConfig = parseConfiguration(original, target);
  let plan: UpdatePlan = planUpdate(existingConfig, definitions, history);
  const preflightReplacements: Partial<Record<typeof nativeRoles[number], PermissionRule[]>> = {};

  // Legacy arrays are opaque evidence; refreshing them always needs the user's consent.
  const legacyMigrations = planLegacyPermissionMigration(history, existingConfig, definitions);
  let migrated: Partial<Record<typeof nativeRoles[number], PermissionRule[]>> | undefined;
  if (legacyMigrations.length) {
    output('\nLegacy permission migration available:');
    output('  These roles still use opaque legacy permission evidence from a pre-receipt install.');
    for (const m of legacyMigrations) {
      output(`  [${m.role}]`);
      for (const rule of m.replaced) output(`    replace legacy ${JSON.stringify(rule)} with the current harness rule`);
      for (const rule of m.adopted) output(`    adopt into legacy state ${JSON.stringify(rule)}`);
      for (const rule of m.dropped) output(`    no longer present ${JSON.stringify(rule)}`);
    }
    output('  Migrating records the current legacy rules as harness-installed: a later uninstall removes them');
    output('  together with the harness rules. Rules from before the first install are never replaced.');
    const answer = await ask('Type migrate to apply this legacy permission migration with the update (Enter skips)', 'skip');
    if (answer.trim() === 'migrate') {
      planningText = applyLegacyPermissionMigration(original, existingConfig, legacyMigrations);
      existingConfig = parseConfiguration(planningText, target);
      plan = planUpdate(existingConfig, definitions, history);
      migrated = Object.fromEntries(legacyMigrations.map(m => [m.role, m.replaced]));
    } else {
      output('  Legacy permission migration skipped; legacy evidence is unchanged.');
    }
  }

  if (plan.permissionConflicts.length) {
    errorOutput(`Update blocked: permission conflicts in ${target}. No configuration, command, backup, or recovery files were changed.`);
    for (const conflict of plan.permissionConflicts) {
      errorOutput(`  [${conflict.role}] ${conflict.code}: ${conflict.message}`);
    }
    errorOutput('Review the configuration and resolve these conflicts deliberately before rerunning the update.');
    return 2;
  }

  if (plan.migrationNotes.length) {
    output('\nMigration implications:');
    for (const note of plan.migrationNotes) {
      output(`  - ${note}`);
    }
  }

  const existingAgents = existingConfig.agents && typeof existingConfig.agents === 'object'
    ? existingConfig.agents as Record<string, Record<string, unknown>>
    : {};

  output('\nRole Inspection & Update Preview:');
  const updatePrompts: typeof nativeRoles[number][] = [];

  for (const role of nativeRoles) {
    const r = plan.roles[role];
    output(`\n[${role}] status: ${r.status}`);
    if (r.preservedFields.model) {
      output(`  Model: ${r.preservedFields.model} (preserved)`);
    }
    if (r.preservedFields.customFields.length) {
      output(`  Custom fields preserved: ${r.preservedFields.customFields.join(', ')}`);
    }

    if (r.status === 'not-installed') {
      output(`  Role is missing from configuration. Will be added with template system prompt.`);
      updatePrompts.push(role);
    } else if (r.status === 'prompt-changed' || r.status === 'both-changed') {
      output('  System prompt differences (installed vs template):');
      if (r.diffLines) {
        for (const line of r.diffLines) {
          output(`    ${line}`);
        }
      }
      const answer = await ask(`Update ${role} system prompt to latest source template? (Enter/no keeps installed)`, 'no');
      if (/^(y|yes)$/i.test(answer.trim())) {
        updatePrompts.push(role);
      } else {
        output(`  Keeping installed ${role} system prompt.`);
      }
    } else if (r.status === 'description-changed') {
      output(`  Description updated from "${r.installedDescription}" to "${r.sourceDescription}".`);
    } else {
      output('  No template changes.');
    }

    // ADR-014 D7: an obsolete owned rule matching the previous npm preflight form is replaced only when the
    // Operator prompt update is accepted (or the kept Operator prompt no longer names npm run harness:preflight).
    const previousNpmRules = (plan.plans[role]?.preview.retainedObsolete ?? []).map(obsolete => obsolete.rule).filter(isPreviousNpmPreflightRule);
    const installedOperatorPrompt = existingAgents.operator?.system;
    const keptNpmOperatorPrompt = role === 'operator'
      && !updatePrompts.includes('operator')
      && typeof installedOperatorPrompt === 'string'
      && installedOperatorPrompt.includes('npm run harness:preflight');
    if (previousNpmRules.length && !keptNpmOperatorPrompt) {
      preflightReplacements[role] = previousNpmRules;
      plan = planUpdate(existingConfig, definitions, history, preflightReplacements);
      if (plan.permissionConflicts.length) {
        errorOutput(`Update blocked: permission conflicts in ${target}. No configuration, command, backup, or recovery files were changed.`);
        for (const conflict of plan.permissionConflicts) {
          errorOutput(`  [${conflict.role}] ${conflict.code}: ${conflict.message}`);
        }
        errorOutput('Review the configuration and resolve these conflicts deliberately before rerunning the update.');
        return 2;
      }
    }

    const p = plan.plans[role];
    if (p && (p.preview.additions.length || p.preview.removals.length || p.preview.retainedObsolete.length || r.status === 'not-installed')) {
      output('  Permission reconciliation:');
      if (r.status === 'not-installed') {
        for (const rule of p.rules) output(`    + ${JSON.stringify(rule)}`);
      } else {
        for (const rule of p.preview.additions) output(`    + ${JSON.stringify(rule)}`);
      }
      for (const rule of p.preview.removals) output(`    - ${JSON.stringify(rule)}`);
      for (const rule of p.preview.retainedObsolete) output(`    = retained obsolete ${JSON.stringify(rule)}`);
      if (previousNpmRules.length && keptNpmOperatorPrompt) {
        output('    = keeping previous npm preflight permission(s) because the existing Operator prompt was kept.');
      }
      for (const rule of p.preview.additions) {
        const old = p.preview.removals.find(r => r.action === rule.action && r.resource === rule.resource);
        if (old) {
          if (old.effect !== rule.effect) output(`    ! effect change: ${rule.action} ${rule.resource} goes from ${old.effect} to ${rule.effect}`);
          else output(`    ! reordered: ${rule.action} ${rule.resource} (${rule.effect}) moved to restore precedence (may re-enable earlier allow/ask rules shadowed by this deny)`);
        }
      }
      for (const line of nowLiveLines(p)) output(line);
    }
  }

  for (const role of nativeRoles) for (const rule of preflightReplacements[role] ?? []) {
    output(`Replaced previous npm preflight permission for ${role} (ADR-014 D7): ${JSON.stringify(rule)} is replaced by the installed preflight command rules.`);
  }
  output('\nFinal permission rule order from the saved-configuration plan:');
  for (const role of nativeRoles) {
    const rules = plan.plans[role]?.rules;
    if (!rules) continue;
    output(`  [${role}]`);
    for (const rule of rules) output(`    ${JSON.stringify(rule)}`);
  }

  // Set up reconciliation options and update config
  const reconciliation = receiptReconciliationOptions(history);
  reconciliation.managedFields = {};
  reconciliation.replaceFields = {};
  for (const role of nativeRoles) {
    if (updatePrompts.includes(role)) {
      reconciliation.replaceFields[role] = ['system'];
    }
    const state = reconciliation.permissions?.[role];
    const replaced = preflightReplacements[role];
    if (state && replaced) state.removeObsolete = replaced;
  }

  const reconciliationPlans: Partial<Record<typeof nativeRoles[number], ReconciliationResult>> = {};
  reconciliation.onPermissionPlan = (role, p) => {
    reconciliationPlans[role] = p;
  };

  // Installed models are preserved unless the user explicitly chooses to reselect them.
  const reselectModels = /^(y|yes)$/i.test((await ask('Choose new models for the harness roles? (Enter/no preserves installed models)', 'no')).trim());
  const assignments = reselectModels
    ? await askAssignments(
      definitions,
      sources,
      ask,
      await chooseModelCatalog(sources, { directory: project ?? cwd, ...(options.opencode ? { executable: options.opencode } : {}) }, ask, output, deps.discoverModels),
      output
    )
    : Object.fromEntries(
      nativeRoles.map(role => [
        role,
        (existingAgents[role]?.model && typeof existingAgents[role]?.model === 'string'
          ? existingAgents[role]?.model
          : definitions[role].model) as string
      ])
    ) as Record<typeof nativeRoles[number], string>;
  // Rewrite only models that changed, so an unchanged object-form model keeps its shape.
  const replaceModels = reselectModels
    ? nativeRoles.filter(role => existingAgents[role]?.model !== undefined && modelReference(existingAgents[role]?.model) !== assignments[role])
    : [];

  const update = deps.updateConfiguration ?? updateNativeConfiguration;
  const updated = update(
    planningText,
    effectiveModules.preset === 'standard'
      ? definitions
      : (Object.fromEntries(nativeRoles.map(role => [role, { ...definitions[role], system: gateTextForModules(definitions[role].system, effectiveModules) }])) as typeof definitions),
    assignments,
    false,
    false,
    replaceModels,
    reconciliation
  );

  const existingManagedFiles = history.head && isLineageReceipt(history.head.receipt) && history.head.receipt.managedFiles
    ? history.head.receipt.managedFiles
    : [];

  const commandSource = deps.workflowCommandsDirectory ?? join(harnessRoot, 'commands');
  const commandDirectory = join(project ?? globalDirectory, project ? '.opencode' : '', 'commands');
  const commandPlan = workflowsEnabled
    ? planOpenCodeCommandDeployment(commandSource, commandDirectory, existingManagedFiles, effectiveModules)
    : [];
  const skillPlan = skillsEnabled
    ? planProcedureDeployment(discoverProcedureSkills(deps.skillsDirectory ?? fileURLToPath(new URL('../skills/', import.meta.url)), 'opencode'), project ?? globalDirectory, existingManagedFiles, scope === 'global')
    : [];
  const skillSelections = new Set<string>();
  if (skillsEnabled) {
    output('\nReusable procedure skill update preview:');
    for (const file of skillPlan) {
      output(`  ${file.path}: ${file.status}${file.status === 'customized' ? ' (preserved unless explicitly replaced)' : ''}`);
      if (file.status === 'new' || file.status === 'outdated') skillSelections.add(canonicalProcedurePath(file.path));
      else if (file.status === 'customized' && /^(y|yes)$/i.test(await ask(`Replace customized/unowned procedure skill ${file.path}?`, 'no'))) skillSelections.add(canonicalProcedurePath(file.path));
    }
  } else {
    output('\nReusable procedure skills: skipped (module "skills" not selected).');
  }
  const commandSelections: WorkflowCommandId[] = [];
  if (workflowsEnabled) {
    output('\nWorkflow command update preview:');
    for (const item of commandPlan) {
      output(`  ${item.id}: ${item.status}${item.status === 'customized' ? ' (preserved unless explicitly replaced)' : ''}`);
      if (item.status === 'missing' || item.status === 'outdated') {
        commandSelections.push(item.id);
      } else if (
        item.status === 'customized' &&
        /^(y|yes)$/i.test(await ask(`Replace customized workflow command ${item.id}?`, 'no'))
      ) {
        commandSelections.push(item.id);
      }
    }
  } else {
    output('\nWorkflow commands: skipped (module "workflows" not selected).');
  }

  // ADR-014 D5 (#265): the installed preflight runtime is previewed before the final confirmation and written
  // before the successor receipt is finalized. A locally modified or unowned file needs an explicit yes (default No).
  const runtimeDeployment = preflightEnabled
    ? planPreflightRuntimeDeployment(preflightRuntime.plan, harnessRoot, preflightRuntime.folder, existingManagedFiles, { mode: 'update' })
    : undefined;
  let runtimeConfirm: Awaited<ReturnType<typeof confirmPreflightRuntimeUpdate>> = { proceed: true, hasWrites: false, replaceCandidates: false };
  if (preflightEnabled && runtimeDeployment) {
    try {
      runtimeConfirm = await confirmPreflightRuntimeUpdate({
        runtime: preflightRuntime,
        deployment: runtimeDeployment,
        mode: 'update',
        ask,
        output,
      });
    } catch (err) {
      errorOutput(err instanceof Error ? err.message : String(err));
      return 2;
    }
    if (!runtimeConfirm.proceed) return 0;
  } else {
    output('Preflight runtime: skipped (module "preflight" not selected).');
  }
  const runtimeChanged = preflightEnabled && runtimeConfirm.hasWrites;
  const runtimeReplaceCandidates = runtimeConfirm.replaceCandidates;
  const runtimeCandidatesCount = runtimeDeployment ? runtimeDeployment.files.filter(file => file.status === 'modified' || file.status === 'foreign').length : 0;

  output('\nSummary of Planned Updates:');
  output(`  Roles updating prompt: ${updatePrompts.length ? updatePrompts.join(', ') : 'none'}`);
  for (const role of nativeRoles) {
    const installed = existingAgents[role]?.model;
    if (installed === undefined) output(`  ${role} model: ${assignments[role]} (${reselectModels ? 'selected' : 'template default for a missing role; choose new models to change it'})`);
    else if (replaceModels.includes(role)) output(`  ${role} model: ${modelReference(installed) ?? '(invalid installed model)'} -> ${assignments[role]}`);
  }
  if (!replaceModels.length && nativeRoles.every(role => existingAgents[role]?.model !== undefined)) output('  Role models: preserved');
  output(`  Configuration file: ${target}`);
  if (runtimeChanged && runtimeDeployment) {
    const count = (status: PreflightRuntimeFileDeployment['status']) => runtimeDeployment.files.filter(file => file.status === status).length;
    output(`  Preflight runtime: ${preflightRuntime.folder} (${count('new')} to write, ${count('outdated') + runtimeCandidatesCount} to replace, ${count('identical')} unchanged)`);
  } else {
    output(preflightEnabled ? `  Preflight runtime: ${preflightRuntime.folder} (unchanged)` : '  Preflight runtime: skipped (module "preflight" not selected)');
  }
  output(`  Private backup will be created under: ${backupParent}`);
  output(`  Recovery: If update fails or is rejected, restore via existing receipt restore chain.`);
  const removalPlan = planRemovedModuleFiles(existingManagedFiles, moduleDiff.removed, {
    assertSafePath: p => { assertSafeFilesystemPath(p, 'file'); },
    exists: existsSync,
    read: p => readFileSync(p),
    sha256: buf => createHash('sha256').update(buf).digest('hex'),
  });
  const moduleFilesToRemove = removalPlan.toRemove;
  const moduleFilesKeptCustomized = removalPlan.keptCustomized;
  if (moduleDiff.added.length > 0 || moduleDiff.removed.length > 0) {
    output('\nModule selection changes:');
    output(`  Before: ${formatModuleSummary(previousModules)}`);
    output(`  After:  ${formatModuleSummary(effectiveModules)}`);
    if (moduleDiff.added.length > 0) output(`  Adding:   ${moduleDiff.added.join(', ')}`);
    if (moduleDiff.removed.length > 0) output(`  Removing: ${moduleDiff.removed.join(', ')} (customized files preserved)`);
    for (const item of moduleFilesToRemove) output(`    - remove owned file: ${item.path}`);
    for (const kept of moduleFilesKeptCustomized) output(`    = keep customized/modified file: ${kept}`);
  }
  // Add the git exclude block when `git` is enabled, or retry retirement when disabled (P4/Q2).
  const gitExclude = project
    ? previewGitExclude(project, 'opencode', output, gitModuleEnabled ? {} : { remove: true })
    : undefined;
  const canonicalHook = gitModuleEnabled
    ? await promptCanonicalHook(project, 'opencode', ask, output, { updateOnly: true })
    : (project ? previewCanonicalHookRemoval(project, 'opencode', output) : undefined);

  const confirm = await ask('Type update to apply these changes', 'cancel');
  if (confirm.trim() !== 'update') {
    output('Update cancelled. No files or receipts were modified.');
    return 0;
  }

  const harnessVersionStamp = toVersionStamp(sourceVersion);

  const combinedManagedFiles = buildOpenCodeCommandManagedEvidence(
    commandPlan,
    commandSelections,
    existingManagedFiles
  );
  for (const ev of procedureManagedEvidence(skillPlan, new Set(skillPlan.filter(file => skillSelections.has(canonicalProcedurePath(file.path))).map(file => canonicalProcedurePath(file.path))))) {
    const existing = combinedManagedFiles.find(item => canonicalManagedPath(item.path) === canonicalManagedPath(ev.path));
    if (existing) existing.after = structuredClone(ev.after); else combinedManagedFiles.push(ev);
  }
  // Runtime entries go into the successor receipt. The earliest before-state is kept; only the latest after-state changes.
  if (preflightEnabled && runtimeDeployment) {
    for (const ev of runtimeDeployment.evidence) {
      const existing = combinedManagedFiles.find(item => canonicalManagedPath(item.path) === canonicalManagedPath(ev.path));
      if (existing) existing.after = structuredClone(ev.after); else combinedManagedFiles.push(structuredClone(ev));
    }
  }
  // Record removed module files with explicit absent after-state while preserving earliest before-state.
  for (const item of moduleFilesToRemove) {
    const existing = combinedManagedFiles.find(m => canonicalManagedPath(m.path) === canonicalManagedPath(item.path));
    if (existing) existing.after = { absent: true };
  }

  const successor = createSuccessorReceipt(
    history,
    original,
    updated,
    reconciliationPlans,
    harnessVersionStamp,
    {
      host: 'opencode',
      modules: effectiveModules,
      ...(combinedManagedFiles.length ? { managedFiles: combinedManagedFiles } : {}),
      ...(migrated ? { legacyMigrations: migrated } : {})
    }
  );

  const configChanged = updated !== original;
  const selectedCommandItems = commandPlan.filter(
    item => commandSelections.includes(item.id) && item.status !== 'current'
  );
  const selectedSkillItems = skillPlan.filter(file => skillSelections.has(canonicalProcedurePath(file.path)) && file.status !== 'current');
  // Fail before creating a pending receipt; retain the guarded recheck below for races.
  assertNoForeignManagedFileClaims(backupParent, 'opencode', selectedSkillItems.map(file => file.path));

  deferredSharedLocations?.preflight?.();
  const pending = (deps.writePending ?? writePendingSuccessor)(history, successor);
  const receiptPath = pending.path;
  let backup: string | undefined;
  let runtimeWriteStarted = false;
  let runtimeWrittenCount = 0;
  let moduleRemovalStarted = false;

  try {
    revalidatePendingSuccessor(pending);
    assertNoForeignManagedFileClaims(backupParent, 'opencode', selectedSkillItems.map(file => file.path));
    if (selectedCommandItems.length > 0) {
      preflightOpenCodeCommandDeployment(commandPlan, commandSelections);
    }
    preflightProcedureFiles(selectedSkillItems);
    for (const file of skillPlan) assertSafeFilesystemPath(file.path, 'file');
    if (runtimeChanged && runtimeDeployment) preflightPreflightRuntimeDeployment(runtimeDeployment, { replaceCandidates: runtimeReplaceCandidates });
    if (moduleFilesToRemove.length > 0) {
      assertRemovedModuleFilesMatch(moduleFilesToRemove, {
        assertSafePath: p => { assertSafeFilesystemPath(p, 'file'); },
        exists: existsSync,
        read: p => readFileSync(p),
      });
    }
    // ADR-014 D5: write runtime files before saving config and finalizing the successor receipt so a runtime write
    // failure cannot leave Operator configuration pointing at a missing runtime.
    if (runtimeChanged && runtimeDeployment) {
      runtimeWriteStarted = true;
      runtimeWrittenCount = (deps.applyPreflightRuntime ?? applyPreflightRuntimeDeployment)(runtimeDeployment, { replaceCandidates: runtimeReplaceCandidates }).writtenPaths.length;
    }
    if (configChanged) {
      backup = (deps.save ?? saveInstallation)(target, original, updated, backupParent);
    }
    if (selectedCommandItems.length > 0) {
      (deps.applyWorkflowCommands ?? applyOpenCodeCommandDeployment)(
        commandPlan,
        commandSelections,
        backupParent,
        (path, commandBackup) => {
          output(`Workflow command updated: ${path}`);
          if (commandBackup) output(`Workflow command backup: ${commandBackup}`);
        }
      );
    }
    if (selectedSkillItems.length) applyProcedureFiles(skillPlan, skillSelections, backupParent, path => output(`Procedure skill backup: ${path}`));
    for (const item of moduleFilesToRemove) {
      assertSafeFilesystemPath(item.path, 'file');
      if (!existsSync(item.path) || !readFileSync(item.path).equals(item.expected)) {
        throw new Error(`File for removed module changed during update: ${item.path}. Pending receipt retained for recovery.`);
      }
      moduleRemovalStarted = true;
      unlinkSync(item.path);
      output(`Removed file for unselected module (${item.kind}): ${item.path}`);
    }
  } catch (err) {
    const configMatchesOriginal = (existsSync(target) ? readFileSync(target, 'utf8') : undefined) === original;
    const commandFilesUnchanged = selectedCommandItems.every(item => {
      const exists = existsSync(item.target);
      if (item.current === undefined) return !exists;
      return exists && readFileSync(item.target, 'utf8') === item.current;
    });

    const skillFilesUnchanged = skillPlan.every(file => {
      const current = existsSync(file.path) ? readFileSync(file.path) : undefined;
      return file.status === 'current' ? current?.equals(file.content) : current === undefined ? file.current === undefined : file.current?.equals(current);
    });
    const runtimeFilesUnchanged = !runtimeDeployment || isPreflightRuntimeUnchanged(runtimeDeployment, runtimeWriteStarted);
    const skillFailureMayHaveBackupOrWrites = err instanceof Error && err.message.includes('Procedure skill deployment may be partial');
    if (configMatchesOriginal && commandFilesUnchanged && skillFilesUnchanged && runtimeFilesUnchanged && !moduleRemovalStarted && !skillFailureMayHaveBackupOrWrites) {
      recoverFailedSuccessor(pending, original);
    } else {
      errorOutput(formatPartialRuntimeRecoveryMessage('Configuration, command, or preflight runtime', preflightRuntime.folder, receiptPath));
    }
    throw err;
  }

  const finalText = existsSync(target) ? readFileSync(target, 'utf8') : updated;
  try {
    (deps.finalize ?? finalizeSuccessor)(pending, updated);
  } catch (err) {
    errorOutput(`Configuration saved but receipt finalization failed; pending evidence retained at ${receiptPath}. Resolve recovery before further update or restore.`);
    throw err;
  }

  if (configChanged) {
    output(`\nConfiguration updated: ${target}`);
  }
  if (selectedSkillItems.length) output('Reusable procedure skills updated.');
  if (backup) {
    output(`Backup created: ${backup}`);
  }
  output(`Successor receipt finalized at: ${receiptPath}`);
  if (!applyDeferredSharedLocations()) return 1;
  if (gitExclude) finishGitExclude(gitExclude, output, errorOutput);
  if (canonicalHook && !finishCanonicalHook(canonicalHook, output, errorOutput)) return 1;

  if (runtimeChanged) {
    output(`Preflight runtime written: ${preflightRuntime.folder} (${runtimeWrittenCount} file(s)).`);
  } else {
    output(`Preflight runtime unchanged: ${preflightRuntime.folder}`);
  }

  // Runtime diagnostic verification
  const directory = project ?? cwd;
  try {
    const saved = parseConfiguration(finalText, target);
    const savedAgents = saved.agents as Record<string, Record<string, unknown>>;
    const intended = Object.fromEntries(
      nativeRoles.map(role => {
        const actual = savedAgents[role]?.model;
        return [role, { ...definitions[role], model: typeof actual === 'string' ? actual : definitions[role].model }];
      })
    );
    const report = await (deps.verify ?? verifyRuntime)({ directory, ...(options.opencode ? { executable: options.opencode } : {}) }, intended);
    (deps.printReport ?? printReport)(report);
    if (!report.ok) return 1;
  } catch (err) {
    // All approved writes, backups, and the receipt are already committed, so an
    // inconclusive post-save check warns rather than failing the command (#143).
    if (err instanceof DiagnosticError) errorOutput(err.message);
    errorOutput('Configuration saved, but runtime verification was inconclusive. Run npm run harness:doctor.');
    return 0;
  }

  output('Harness update complete.');
  return 0;
}
