import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assertSafeFilesystemPath } from './installation-receipt.ts';
import { finishGitExclude, previewGitExclude } from './git-exclude.ts';
import { finishCanonicalHook, previewCanonicalHookRemoval, promptCanonicalHook } from './canonical-git-hook.ts';
import {
  createSuccessorReceipt,
  discoverReceiptChain,
  finalizeSuccessor,
  recoverFailedSuccessor,
  revalidatePendingSuccessor,
  writePendingSuccessor,
  isLineageReceipt,
  type HarnessVersionStamp,
  type ManagedFileEvidence,
} from './receipt-lineage.ts';
import { formatVersionStamp } from './harness-version.ts';
import { nativeRoles, saveInstallation, type Ask, type NativeRole } from './native-installer.ts';
import { loadRoleDefinitions } from './role-definitions.ts';
import {
  compileLeadOrchestrationRule,
  compileAntigravitySubagents,
  compileAntigravitySkill,
  mergeAntigravityHooksConfig,
  mergeAntigravityMcpConfig,
  getAntigravityMergeGuardMjsSource,
  AntigravityConfigMergeError,
  antigravityChildRoles,
  antigravityPresetsWithTiers,
  antigravityTiers,
  antigravityToolsForRole,
  isAntigravityTier,
  parseAntigravityLeadRuleTiers,
  parseAntigravitySubagentFrontmatter,
  type AntigravityTier,
} from './antigravity-compiler.ts';
import { loadWorkflowCommands, workflowCommandIds } from './workflow-commands.ts';
import { applyPreflightRuntimeDeployment, confirmPreflightRuntimeUpdate, diagnosePreflightRuntime, formatPartialRuntimeRecoveryMessage, isPreflightRuntimeUnchanged, planPreflightRuntimeDeployment, preflightPreflightRuntimeDeployment, preparePreflightRuntime, resolvePreflightCommand, type PreflightRuntime, type PreflightRuntimeDeployment, type PreflightRuntimeReport } from './preflight-runtime-install.ts';
import { HOST_CAPABILITIES, HOST_MODEL_PRESETS, type HostRolePreset } from './host-registry.ts';
import {
  askCustomModuleList,
  assertRemovedModuleFilesMatch,
  defaultModuleSelection,
  diffModuleSelections,
  hasModule,
  planRemovedModuleFiles,
  type InstallModuleSelection,
} from './install-modules.ts';
import { antigravityGlobalModelPreferencesPath, antigravityPreferenceEvidence, assertAntigravityPreferencePredecessorState, assertNoAntigravityPreferenceDeploymentOverlap, planAntigravityModelPreferenceWrites, preflightAntigravityPreferenceWrites } from './antigravity-model-preferences.ts';
import { discoverProcedureSkills, planProcedureDeployment, procedureManagedEvidence, applyProcedureFiles, preflightProcedureFiles, assertNoForeignManagedFileClaims, type ProcedureFilePlan } from './procedure-deployment.ts';

export interface AntigravityAdapterInstallOptions {
  scope: 'project' | 'global';
  project?: string | undefined;
  home?: string | undefined;
  recoveryDirectory?: string | undefined;
  agentsDirectory?: string | undefined;
  commandsDirectory?: string | undefined;
  context?: string | undefined;
  harnessVersion?: HarnessVersionStamp | undefined;
  /** The harness checkout that supplies the preflight runtime sources. Defaults to this repository. */
  harnessRoot?: string | undefined;
  /**
   * install (default) vs update: both write the runtime before finalizing the successor receipt (ADR-014 D5, #265);
   * update asks before replacing locally modified or unowned runtime files.
   */
  mode?: 'install' | 'update' | undefined;
  applyPreflightRuntime?: typeof applyPreflightRuntimeDeployment | undefined;
  hasPendingSharedLocations?: boolean | undefined;
  /** Selected installation modules (BH-080 / #282). Defaults to `standard` when omitted. */
  modules?: InstallModuleSelection | undefined;
  /** When true, `--preset custom` without `--modules` prompts after receipt discovery (R3). */
  deferCustomModulePrompt?: boolean | undefined;
  /** Called right after `effectiveModules` is resolved to prepare deferred shared locations (Q1). */
  onModulesResolved?: ((effectiveModules: InstallModuleSelection) => Promise<boolean>) | undefined;
  onBeforeApply?: (() => void) | undefined;
  onConfirmed?: (() => boolean | void) | undefined;
  ask: Ask;
  output(message: string): void;
  error(message: string): void;
}

export interface AntigravityDoctorResult {
  ok: boolean;
  issues: string[];
  warnings?: string[];
  notes: string[];
}

export interface AntigravityDeploymentItem {
  relativePath: string;
  absolutePath: string;
  content: string;
  currentContent: string | undefined;
  status: 'new' | 'current' | 'outdated' | 'customized';
  kind: 'rules' | 'commands' | 'config' | 'instructions';
  agentRole?: NativeRole | undefined;
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

const presetTiers = (): Record<NativeRole, AntigravityTier> =>
  Object.fromEntries(nativeRoles.map(role => [role, HOST_MODEL_PRESETS.antigravity[role].tier ?? 'inherit'])) as Record<NativeRole, AntigravityTier>;

function leadRulePathFor(scope: 'project' | 'global', projectRoot: string | undefined, home: string): string | undefined {
  if (scope === 'global') return join(home, '.gemini', 'config', 'rules', 'advanced-harness-lead.md');
  return projectRoot ? join(projectRoot, '.agents', 'rules', 'advanced-harness-lead.md') : undefined;
}

function agentFilePathFor(scope: 'project' | 'global', projectRoot: string | undefined, home: string, role: NativeRole): string | undefined {
  if (scope === 'global') return join(home, '.gemini', 'config', 'agents', `${role}.md`);
  return projectRoot ? join(projectRoot, '.agents', 'agents', `${role}.md`) : undefined;
}

function hasLegacyLeadRuleTable(text: string): boolean {
  return text.includes('## Subagent Role Registration Table')
    || text.includes('## Subagent Definition Lifecycle')
    || text.includes('## Complete Child Role Instructions')
    || Object.keys(parseAntigravityLeadRuleTiers(text)).length > 0;
}

/**
 * Valid child tiers in installed declarative subagent frontmatter; when an agent file is absent,
 * falls back to a legacy Lead rule table (for upgrades), otherwise the preset.
 * An existing agent file with invalid/missing frontmatter falls back to the preset, not a stale legacy table.
 */
export function installedAntigravityTiers(scope: 'project' | 'global', projectRoot: string | undefined, home: string): Record<NativeRole, AntigravityTier> {
  const tiers = presetTiers();
  const leadPath = leadRulePathFor(scope, projectRoot, home);
  const legacyLeadTiers = leadPath && existsSync(leadPath)
    ? parseAntigravityLeadRuleTiers(readFileSync(leadPath, 'utf8'))
    : {};
  for (const role of antigravityChildRoles) {
    const agentPath = agentFilePathFor(scope, projectRoot, home, role);
    if (agentPath && existsSync(agentPath)) {
      const fm = parseAntigravitySubagentFrontmatter(readFileSync(agentPath, 'utf8'));
      if (isAntigravityTier(fm?.model)) tiers[role] = fm.model;
    } else if (isAntigravityTier(legacyLeadTiers[role])) {
      tiers[role] = legacyLeadTiers[role];
    }
  }
  return tiers;
}

/**
 * Asks for an explicit runtime tier per child role. Enter keeps the shown default (installed, else preset).
 * The harness configures tiers; exact-ID Antigravity host acceptance and routing are unverified.
 * No model catalog is exposed to this harness.
 */
export async function askAntigravityTiers(defaults: Record<NativeRole, AntigravityTier>, ask: Ask, output: (message: string) => void): Promise<Record<NativeRole, AntigravityTier>> {
  output('\nAntigravity child role tiers. Exact per-role model binding and model discovery are unsupported; the tier sets only the declarative subagent model tier.');
  antigravityTiers.forEach((tier, index) => output(`  ${index + 1}. ${tier}${tier === 'inherit' ? ' (use the session model)' : ''}`));
  output('Enter a listed number or tier name. Enter keeps the shown tier. Lead always runs on the session model (inherit) and is not configurable here.');
  const tiers = { lead: 'inherit' } as Record<NativeRole, AntigravityTier>;
  for (const role of antigravityChildRoles) {
    for (let attempt = 1; !tiers[role]; attempt++) {
      const answer = (await ask(`${role}: Antigravity model tier (number or ${antigravityTiers.join('/')})`, defaults[role])).trim() || defaults[role];
      const tier = /^\d+$/.test(answer) ? antigravityTiers[Number(answer) - 1] : answer;
      if (isAntigravityTier(tier)) tiers[role] = tier;
      else if (attempt >= 3) throw new Error(`Antigravity tier for ${role} remained invalid after 3 attempts. No files were changed.`);
      else output(`Enter a listed number or one of ${antigravityTiers.join(', ')} for ${role}; nothing is substituted.`);
    }
  }
  return tiers;
}

/** The installed Operator command for a scope when the caller does not supply one (ADR-014 D2). Pure: reads and writes nothing. */
function installedAntigravityPreflightCommand(scope: 'project' | 'global', projectRoot: string | undefined, home: string): string {
  if (scope === 'project' && !projectRoot) throw new Error('Project scope requires a valid project root directory.');
  return resolvePreflightCommand({ host: 'antigravity', home, scope, ...(scope === 'project' ? { project: projectRoot! } : {}) }).command;
}

/**
 * Compiles the Antigravity Lead rule and the target configs for one scope. `preflightCommand` is the installed Operator
 * command (ADR-014 D7) named in the generated child summaries; when omitted it is the installed command for the scope,
 * never the checkout command.
 */
export function planAntigravityDeployment(
  scope: 'project' | 'global',
  projectRoot: string | undefined,
  home: string,
  agentsDir: string,
  commandsDir: string,
  priorManagedFiles?: readonly ManagedFileEvidence[],
  tiers: Record<NativeRole, AntigravityTier> = installedAntigravityTiers(scope, projectRoot, home),
  preflightCommand?: string | undefined,
  modules?: InstallModuleSelection | undefined
): {
  targetConfig: string;
  filesToDeploy: AntigravityDeploymentItem[];
  tiers: Record<NativeRole, AntigravityTier>;
  skills: ProcedureFilePlan[];
} {
  const roles = loadRoleDefinitions(agentsDir, preflightCommand ?? installedAntigravityPreflightCommand(scope, projectRoot, home), modules);
  const presetsWithTiers = antigravityPresetsWithTiers(tiers);
  const leadRule = compileLeadOrchestrationRule(roles, presetsWithTiers);
  const subagentFiles = compileAntigravitySubagents(roles, presetsWithTiers, scope);
  const workflowsEnabled = hasModule(modules, 'workflows');
  const skillsEnabled = hasModule(modules, 'skills');
  const commands = workflowsEnabled ? loadWorkflowCommands(commandsDir, modules) : undefined;

  const rawFiles: Array<{
    relativePath: string;
    absolutePath: string;
    content: string;
    kind: 'rules' | 'commands' | 'config' | 'instructions';
    agentRole?: NativeRole | undefined;
    isMergedConfig?: boolean;
  }> = [];

  let targetConfig: string;
  let guardScriptPath: string;

  const priorByPath = new Map<string, ManagedFileEvidence>();
  if (priorManagedFiles) {
    for (const f of priorManagedFiles) {
      const canonical = process.platform === 'win32' ? resolve(f.path).toLowerCase() : resolve(f.path);
      priorByPath.set(canonical, f);
    }
  }

  const getPriorContent = (path: string): string | undefined => {
    const canonical = process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
    const ev = priorByPath.get(canonical);
    if (ev && 'content' in ev.after && typeof ev.after.content === 'string') {
      return ev.after.content;
    }
    return undefined;
  };

  // Merge failures name the file they came from so installers can report it.
  const mergeAt = <T>(path: string, merge: () => T): T => {
    try {
      return merge();
    } catch (err) {
      if (err instanceof AntigravityConfigMergeError) err.path = path;
      throw err;
    }
  };

  if (scope === 'project') {
    if (!projectRoot) throw new Error('Project scope requires a valid project root directory.');
    targetConfig = join(projectRoot, '.agents', 'hooks.json');
    guardScriptPath = join(projectRoot, '.agents', 'scripts', 'antigravity-merge-guard.mjs');

    // 1. Lead rule
    rawFiles.push({
      relativePath: leadRule.path,
      absolutePath: join(projectRoot, leadRule.path),
      content: leadRule.content,
      kind: 'rules',
    });

    // 2. Declarative child subagents (.agents/agents/<role>.md)
    for (const agent of subagentFiles) {
      rawFiles.push({
        relativePath: agent.relativePath,
        absolutePath: join(projectRoot, agent.relativePath),
        content: agent.content,
        kind: 'rules',
        agentRole: agent.role,
      });
    }

    // 2. Workflow skills (one per workflowCommandIds entry)
    if (workflowsEnabled && commands) {
      for (const cmdId of workflowCommandIds) {
        const skill = compileAntigravitySkill(cmdId, commands[cmdId], 'project');
        rawFiles.push({
          relativePath: skill.relativePath,
          absolutePath: join(projectRoot, skill.relativePath),
          content: skill.content,
          kind: 'commands',
        });
      }
    }

    // 3. Standalone merge guard script (.agents/scripts/antigravity-merge-guard.mjs)
    rawFiles.push({
      relativePath: '.agents/scripts/antigravity-merge-guard.mjs',
      absolutePath: guardScriptPath,
      content: getAntigravityMergeGuardMjsSource(),
      kind: 'config',
    });

    // 4. hooks.json with resolved absolute path to guard script
    const existingHooks = existsSync(targetConfig) ? readFileSync(targetConfig, 'utf8') : undefined;
    const hooksMerged = mergeAt(targetConfig, () => mergeAntigravityHooksConfig(existingHooks, guardScriptPath, getPriorContent(targetConfig)));
    rawFiles.push({
      relativePath: '.agents/hooks.json',
      absolutePath: targetConfig,
      content: JSON.stringify(hooksMerged, null, 2) + '\n',
      kind: 'config',
      isMergedConfig: true,
    });

    // 5. mcp_config.json
    const mcpTarget = join(projectRoot, '.agents', 'mcp_config.json');
    const existingMcp = existsSync(mcpTarget) ? readFileSync(mcpTarget, 'utf8') : undefined;
    const mcpMerged = mergeAt(mcpTarget, () => mergeAntigravityMcpConfig(existingMcp, {}, getPriorContent(mcpTarget)));
    rawFiles.push({
      relativePath: '.agents/mcp_config.json',
      absolutePath: mcpTarget,
      content: JSON.stringify(mcpMerged, null, 2) + '\n',
      kind: 'config',
      isMergedConfig: true,
    });
  } else {
    // Global scope: ~/.gemini/config/
    const baseDir = join(home, '.gemini', 'config');
    targetConfig = join(baseDir, 'hooks.json');
    guardScriptPath = join(baseDir, 'scripts', 'antigravity-merge-guard.mjs');

    // 1. Lead rule in global rules
    const leadRulePath = join(baseDir, 'rules', 'advanced-harness-lead.md');
    rawFiles.push({
      relativePath: 'rules/advanced-harness-lead.md',
      absolutePath: leadRulePath,
      content: leadRule.content,
      kind: 'rules',
    });

    // 2. Declarative child subagents (agents/<role>.md)
    for (const agent of subagentFiles) {
      rawFiles.push({
        relativePath: agent.relativePath,
        absolutePath: join(baseDir, agent.relativePath),
        content: agent.content,
        kind: 'rules',
        agentRole: agent.role,
      });
    }

    // 2. Workflow skills (one per workflowCommandIds entry) in global skills directory
    if (workflowsEnabled && commands) {
      for (const cmdId of workflowCommandIds) {
        const skill = compileAntigravitySkill(cmdId, commands[cmdId], 'global');
        rawFiles.push({
          relativePath: skill.relativePath,
          absolutePath: join(baseDir, skill.relativePath),
          content: skill.content,
          kind: 'commands',
        });
      }
    }

    // 3. Standalone merge guard script (scripts/antigravity-merge-guard.mjs)
    rawFiles.push({
      relativePath: 'scripts/antigravity-merge-guard.mjs',
      absolutePath: guardScriptPath,
      content: getAntigravityMergeGuardMjsSource(),
      kind: 'config',
    });

    // 4. hooks.json
    const existingHooks = existsSync(targetConfig) ? readFileSync(targetConfig, 'utf8') : undefined;
    const hooksMerged = mergeAt(targetConfig, () => mergeAntigravityHooksConfig(existingHooks, guardScriptPath, getPriorContent(targetConfig)));
    rawFiles.push({
      relativePath: 'hooks.json',
      absolutePath: targetConfig,
      content: JSON.stringify(hooksMerged, null, 2) + '\n',
      kind: 'config',
      isMergedConfig: true,
    });

    // 5. mcp_config.json
    const mcpTarget = join(baseDir, 'mcp_config.json');
    const existingMcp = existsSync(mcpTarget) ? readFileSync(mcpTarget, 'utf8') : undefined;
    const mcpMerged = mergeAt(mcpTarget, () => mergeAntigravityMcpConfig(existingMcp, {}, getPriorContent(mcpTarget)));
    rawFiles.push({
      relativePath: 'mcp_config.json',
      absolutePath: mcpTarget,
      content: JSON.stringify(mcpMerged, null, 2) + '\n',
      kind: 'config',
      isMergedConfig: true,
    });
  }

  const filesToDeploy: AntigravityDeploymentItem[] = rawFiles.map(f => {
    assertSafeFilesystemPath(f.absolutePath, 'file');
    const currentContent = existsSync(f.absolutePath) ? readFileSync(f.absolutePath, 'utf8') : undefined;
    let status: AntigravityDeploymentItem['status'];

    if (currentContent === undefined) {
      status = 'new';
    } else if (currentContent === f.content) {
      status = 'current';
    } else if (f.isMergedConfig) {
      // Merged config already resolved and preserved unrelated settings
      status = 'outdated';
    } else {
      const canonical = process.platform === 'win32' ? resolve(f.absolutePath).toLowerCase() : resolve(f.absolutePath);
      const prior = priorByPath.get(canonical);
      if (prior && !('absent' in prior.after)) {
        const matchesPriorContent = prior.after.content !== undefined && currentContent === prior.after.content;
        const matchesPriorDigest = prior.after.digest !== undefined && hash(currentContent) === prior.after.digest;
        if (matchesPriorContent || matchesPriorDigest) {
          status = 'outdated';
        } else {
          status = 'customized';
        }
      } else {
        // File exists on disk but was never managed by a prior receipt
        status = 'customized';
      }
    }

    return {
      relativePath: f.relativePath,
      absolutePath: f.absolutePath,
      content: f.content,
      currentContent,
      status,
      kind: f.kind,
      ...(f.agentRole !== undefined ? { agentRole: f.agentRole } : {}),
    };
  });

  const skillRoot = scope === 'project' ? projectRoot! : join(home, '.gemini', 'config');
  const skills = skillsEnabled
    ? planProcedureDeployment(discoverProcedureSkills(fileURLToPath(new URL('../skills/', import.meta.url)), 'antigravity'), skillRoot, priorManagedFiles, scope === 'global')
    : [];
  return { targetConfig, filesToDeploy, tiers, skills };
}

/** One-line, actionable report for a merged config file that blocks planning. */
export function formatAntigravityConfigMergeError(err: AntigravityConfigMergeError, recoveryDirectory: string): string {
  const file = err.path ?? 'the Antigravity configuration';
  if (err.reason === 'malformed' || !err.entry) {
    const detail = err.message.replace(/\s+/g, ' ').trim().replace(/\.?$/, '.');
    return `Antigravity configuration problem in ${file}: ${detail} Fix the JSON or move the file aside, then re-run. No files were changed.`;
  }
  const entry = err.entry.kind === 'hook'
    ? { label: `"${err.entry.id}" hook`, removal: `remove the "${err.entry.id}" key` }
    : { label: `MCP server "${err.entry.id}"`, removal: `remove the "${err.entry.id}" entry from "mcpServers"` };
  return `Antigravity configuration conflict in ${file}: the ${entry.label} does not match what the harness installs or last installed. Restore it to the content recorded in the latest Antigravity install receipt under ${recoveryDirectory}, or ${entry.removal}, then re-run. No files were changed.`;
}

export function preflightAntigravityDeployment(files: readonly AntigravityDeploymentItem[]): void {
  for (const f of files) {
    assertSafeFilesystemPath(f.absolutePath, 'file');
    const currentOnDisk = existsSync(f.absolutePath) ? readFileSync(f.absolutePath, 'utf8') : undefined;
    if (currentOnDisk !== f.currentContent) {
      throw new Error(
        `Configuration or artifact changed while confirmation was open: ${f.relativePath}. Rerun the installer; nothing was overwritten.`
      );
    }
  }
}

type AntigravityPlanLocations = Pick<AntigravityAdapterInstallOptions, 'scope' | 'project' | 'home' | 'recoveryDirectory' | 'agentsDirectory' | 'commandsDirectory'>;

function resolveAntigravityLocations(options: AntigravityPlanLocations) {
  const home = options.home ?? process.env.USERPROFILE ?? process.env.HOME ?? '';
  return {
    home,
    agentsDir: options.agentsDirectory ?? fileURLToPath(new URL('../agents/', import.meta.url)),
    commandsDir: options.commandsDirectory ?? fileURLToPath(new URL('../commands/', import.meta.url)),
    backupParent: options.recoveryDirectory ?? process.env.ADVANCED_HARNESS_RECOVERY_DIR ?? join(home, 'Projects', 'advanced-harness-backups'),
    initialTarget: options.scope === 'project'
      ? join(options.project ?? '', '.agents', 'hooks.json')
      : join(home, '.gemini', 'config', 'hooks.json'),
  };
}

/**
 * Read-only check that the merged Antigravity configs can be planned. Returns the
 * actionable error line when they cannot, so callers can stop before any other write.
 */
export function checkAntigravityConfigMerge(options: AntigravityPlanLocations): string | undefined {
  const { home, agentsDir, commandsDir, backupParent, initialTarget } = resolveAntigravityLocations(options);
  const head = discoverReceiptChain(backupParent, initialTarget, 'antigravity').head;
  const priorManagedFiles = head && isLineageReceipt(head.receipt) && head.receipt.managedFiles ? head.receipt.managedFiles : [];
  try {
    planAntigravityDeployment(options.scope, options.project, home, agentsDir, commandsDir, priorManagedFiles);
    return undefined;
  } catch (err) {
    if (!(err instanceof AntigravityConfigMergeError)) throw err;
    return formatAntigravityConfigMergeError(err, backupParent);
  }
}

export async function installAntigravity(options: AntigravityAdapterInstallOptions): Promise<number> {
  const { scope, project, ask, output, error } = options;
  const { home, agentsDir, commandsDir, backupParent, initialTarget } = resolveAntigravityLocations(options);
  const harnessRoot = options.harnessRoot ?? resolve(fileURLToPath(new URL('..', import.meta.url)));
  const updating = options.mode === 'update';

  output(`\nTarget Host: Google Antigravity\nScope: ${scope}`);
  if (project) output(`Project: ${project}`);

  // ADR-014 (#265 H6): the installed runtime is stamped with the harness version. A missing stamp throws here, before any write.
  let preflightRuntime: PreflightRuntime;
  try {
    preflightRuntime = preparePreflightRuntime({
      host: 'antigravity',
      home,
      scope,
      ...(scope === 'project' ? { project: project! } : {}),
      harnessRoot,
      stamp: options.harnessVersion as HarnessVersionStamp,
    });
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return 2;
  }

  const snapshot = discoverReceiptChain(backupParent, initialTarget, 'antigravity');
  const priorManagedFiles = snapshot.head && isLineageReceipt(snapshot.head.receipt) && snapshot.head.receipt.managedFiles
    ? snapshot.head.receipt.managedFiles
    : [];
  const previousModules: InstallModuleSelection = snapshot.head && isLineageReceipt(snapshot.head.receipt) && snapshot.head.receipt.modules
    ? snapshot.head.receipt.modules
    : defaultModuleSelection();
  const effectiveModules: InstallModuleSelection = options.deferCustomModulePrompt
    ? await askCustomModuleList(ask, previousModules, msg => output(msg))
    : (options.modules ?? previousModules);
  const deferredSharedPending = options.onModulesResolved ? await options.onModulesResolved(effectiveModules) : false;
  const selectionChanged = JSON.stringify(previousModules) !== JSON.stringify(effectiveModules);
  const moduleDiff = diffModuleSelections(previousModules, effectiveModules);
  const canonicalPath = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
  const removalPlan = planRemovedModuleFiles(priorManagedFiles, moduleDiff.removed, {
    assertSafePath: p => { assertSafeFilesystemPath(p, 'file'); },
    exists: existsSync,
    read: p => readFileSync(p),
    sha256: buf => createHash('sha256').update(buf).digest('hex'),
  });

  const globalTarget = join(home, '.gemini', 'config', 'hooks.json');
  const globalSnapshot = scope === 'global' ? snapshot : discoverReceiptChain(backupParent, globalTarget, 'antigravity');
  const globalManagedFiles = globalSnapshot.head && isLineageReceipt(globalSnapshot.head.receipt) && globalSnapshot.head.receipt.managedFiles
    ? globalSnapshot.head.receipt.managedFiles
    : [];
  const globalPreferencesPath = canonicalPath(antigravityGlobalModelPreferencesPath(home));
  const predecessorStates = [
    ...priorManagedFiles.filter(file => file.kind === 'instructions'),
    ...globalManagedFiles.filter(file => canonicalPath(file.path) === globalPreferencesPath),
  ];
  // Check only the specific model-preference/context ownership footprint. Other
  // customized Antigravity artifacts retain their existing explicit-overwrite flow.
  assertAntigravityPreferencePredecessorState(predecessorStates);

  let plan: ReturnType<typeof planAntigravityDeployment>;
  try {
    plan = planAntigravityDeployment(scope, project, home, agentsDir, commandsDir, priorManagedFiles, undefined, preflightRuntime.command, effectiveModules);
  } catch (err) {
    if (!(err instanceof AntigravityConfigMergeError)) throw err;
    error(formatAntigravityConfigMergeError(err, backupParent));
    return 1;
  }

  // Read-only planning of the runtime (ADR-014 D5). Install refuses a locally modified or unowned file here, before any prompt;
  // update reports it as a replacement candidate that needs an explicit yes (#265 H2).
  let runtimeDeployment: PreflightRuntimeDeployment;
  try {
    runtimeDeployment = planPreflightRuntimeDeployment(preflightRuntime.plan, harnessRoot, preflightRuntime.folder, priorManagedFiles, { mode: updating ? 'update' : 'install' });
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return 2;
  }

  let tiers: Record<NativeRole, AntigravityTier>;
  try {
    tiers = await askAntigravityTiers(plan.tiers, ask, output);
  } catch (err) {
    error(err instanceof Error && err.message.endsWith('No files were changed.') ? err.message : 'Antigravity tier prompt was closed or rejected. No files were changed.');
    return 2;
  }
  if (nativeRoles.some(role => tiers[role] !== plan.tiers[role])) {
    plan = planAntigravityDeployment(scope, project, home, agentsDir, commandsDir, priorManagedFiles, tiers, preflightRuntime.command, effectiveModules);
  }
  output('\nRole tiers (harness-configured tiers; exact-ID Antigravity host acceptance and routing unverified):');
  for (const role of nativeRoles) output(`  ${role}: ${tiers[role]}${role === 'lead' ? ' (session model)' : ''}`);

  const selectedFilesToWrite: AntigravityDeploymentItem[] = [];
  const selectedSkills = new Set<string>();

  output('\nFiles to deploy:');
  for (const f of plan.filesToDeploy) {
    const statusLabel = f.status === 'new'
      ? 'new'
      : f.status === 'current'
      ? 'current (up to date)'
      : f.status === 'outdated'
      ? 'update'
      : 'customized/unowned';
    output(`  ${f.relativePath} (${statusLabel})`);

    if (f.status === 'new' || f.status === 'outdated') {
      selectedFilesToWrite.push(f);
    } else if (f.status === 'customized') {
      const answer = (await ask(`Overwrite customized/unowned file ${f.relativePath}? (yes/no)`, 'no')).trim().toLowerCase();
      if (answer === 'yes' || answer === 'y') {
        selectedFilesToWrite.push(f);
      } else if (f.agentRole !== undefined) {
        output(`  Preserving customized file: ${f.relativePath}; the tier entered above was not applied`);
      } else if (f.kind === 'rules' && f.currentContent && hasLegacyLeadRuleTable(f.currentContent)) {
        output(`  Preserving customized file: ${f.relativePath}; warning: legacy define_subagent registration table remains alongside declarative subagents`);
      } else {
        output(`  Preserving customized file: ${f.relativePath}`);
      }
    }
  }
  output('\nReusable procedure skills:');
  for (const f of plan.skills) {
    output(`  ${f.path}: ${f.status}${f.status === 'customized' ? ' (preserved unless explicitly replaced)' : ''}`);
    if (f.status === 'new' || f.status === 'outdated') selectedSkills.add(canonicalPath(f.path));
    else if (f.status === 'customized' && /^(yes|y)$/i.test((await ask(`Overwrite customized/unowned procedure skill ${f.path}? (yes/no)`, 'no')).trim())) selectedSkills.add(canonicalPath(f.path));
  }

  // ADR-014 (#265): the installed Operator runtime is listed before the final confirmation. Replacing a locally
  // modified or unowned runtime file needs an explicit yes (default No); declining stops the whole update, with no writes.
  const preflightEnabled = hasModule(effectiveModules, 'preflight');
  const gitModuleEnabled = hasModule(effectiveModules, 'git');
  let runtimeConfirm: Awaited<ReturnType<typeof confirmPreflightRuntimeUpdate>> = { proceed: true, hasWrites: false, replaceCandidates: false };
  if (preflightEnabled) {
    try {
      runtimeConfirm = await confirmPreflightRuntimeUpdate({
        runtime: preflightRuntime,
        deployment: runtimeDeployment,
        mode: updating ? 'update' : 'install',
        ask,
        output,
      });
    } catch (err) {
      error(err instanceof Error ? err.message : String(err));
      return 2;
    }
    if (!runtimeConfirm.proceed) return 0;
  } else {
    output('Preflight runtime: skipped (module "preflight" not selected).');
  }
  const runtimeChanged = preflightEnabled && runtimeConfirm.hasWrites;
  const runtimeReplaceCandidates = runtimeConfirm.replaceCandidates;

  const preferencePlan = await planAntigravityModelPreferenceWrites({
    scope,
    ...(project ? { project } : {}),
    home,
    ...(options.context ? { context: options.context } : {}),
    ask,
    output,
    runtimeTiers: tiers,
  });
  assertNoAntigravityPreferenceDeploymentOverlap(preferencePlan.paths, plan.filesToDeploy);
  const procedureSkillTargets = new Set(plan.skills.map(file => canonicalPath(file.path)));
  const preferenceSkillCollisions = preferencePlan.paths.filter(path => procedureSkillTargets.has(canonicalPath(path)));
  if (preferenceSkillCollisions.length) throw new Error(`Antigravity preference paths overlap canonical procedure skills: ${preferenceSkillCollisions.join(', ')}.`);
  output('\nDesired model preference preview (labels only; no runtime assignment or access verification):');
  for (const role of nativeRoles) {
    output(`  ${role} (harness-configured tier ${tiers[role]}, not changed by preferences; exact-ID host acceptance and routing unverified): ${preferencePlan.preferences.preferences[role] ?? 'unconfigured'}`);
  }
  output('Preference files to update:');
  if (preferencePlan.writes.length) preferencePlan.writes.forEach(file => output(`  ${file.path} (${file.currentContent === undefined ? 'new' : 'update'}${file.currentContent === undefined ? '' : `; private before-state backup under ${backupParent}`})`));
  else output('  None (preferences already match).');

  // Retry git exclude / hook retirement whenever `git` is disabled so prior drift/failure is cleaned up on the next update (P4).
  const exclude = gitModuleEnabled
    ? previewGitExclude(scope === 'project' ? project : undefined, 'antigravity', output)
    : (scope === 'project' ? previewGitExclude(project, 'antigravity', output, { remove: true }) : undefined);
  const canonicalHook = scope === 'project' && gitModuleEnabled
    ? await promptCanonicalHook(project, 'antigravity', ask, output)
    : (scope === 'project' ? previewCanonicalHookRemoval(project, 'antigravity', output) : undefined);
  if (scope === 'project') {
    output('Note (project scope): generated .agents/agents/ files embed an absolute path under your home directory for the installed preflight runtime, which is machine-specific if committed for teammates or CI (ADR-014).');
  }
  if (removalPlan.toRemove.length > 0 || removalPlan.keptCustomized.length > 0) {
    output('\nModule removal preview:');
    for (const item of removalPlan.toRemove) output(`  - remove owned file (${item.kind}): ${item.path}`);
    for (const kept of removalPlan.keptCustomized) output(`  = keep customized/modified file: ${kept}`);
  }
  if (options.harnessVersion) output(`Harness version: ${formatVersionStamp(options.harnessVersion)}`);
  // Enter does not apply a default here: only an explicit yes writes files.
  output('');
  const confirm = (await ask('Type yes to install the Antigravity harness configuration listed above (yes/no)', 'no')).trim().toLowerCase();
  if (confirm !== 'yes' && confirm !== 'y') {
    output('Installation canceled by user. No files written.');
    return 1;
  }

  // Preflight all planned files against snapshot taken before confirmation
  options.onBeforeApply?.();
  preflightAntigravityDeployment(plan.filesToDeploy);
  assertNoForeignManagedFileClaims(backupParent, 'antigravity', [...selectedSkills]);
  preflightProcedureFiles(plan.skills.filter(file => selectedSkills.has(canonicalPath(file.path))));
  preflightAntigravityPreferenceWrites(preferencePlan.writes);
  // Customized-artifact prompts and preference questions are asynchronous. A
  // predecessor context may have changed while either was open, including when
  // this plan produces no preference write. Recheck before no-op or receipt work.
  assertAntigravityPreferencePredecessorState(predecessorStates);

  const targetInitial = existsSync(plan.targetConfig) ? readFileSync(plan.targetConfig, 'utf8') : undefined;
  const targetFileInPlan = plan.filesToDeploy.find(f => f.absolutePath === plan.targetConfig);
  const targetFinal = targetFileInPlan?.content ?? (targetInitial ?? '');

  const newManagedEvidence: ManagedFileEvidence[] = [];
  for (const f of selectedFilesToWrite) {
    newManagedEvidence.push({
      path: f.absolutePath,
      kind: f.kind,
      before: f.currentContent === undefined
        ? { absent: true }
        : { content: f.currentContent, digest: hash(f.currentContent) },
      after: { content: f.content, digest: hash(f.content) },
    });
  }
  newManagedEvidence.push(...antigravityPreferenceEvidence(preferencePlan.writes));
  newManagedEvidence.push(...procedureManagedEvidence(plan.skills, selectedSkills));

  // Preserve earliest before baseline from prior managed files across upgrades/reinstalls
  const combinedManagedFiles = structuredClone(priorManagedFiles);
  for (const ev of newManagedEvidence) {
    const canonical = process.platform === 'win32' ? resolve(ev.path).toLowerCase() : resolve(ev.path);
    const existing = combinedManagedFiles.find(
      m => (process.platform === 'win32' ? resolve(m.path).toLowerCase() : resolve(m.path)) === canonical
    );
    if (existing) {
      existing.after = structuredClone(ev.after);
    } else {
      combinedManagedFiles.push(ev);
    }
  }
  // Runtime entries keep the earliest before-state; only the latest after-state changes (ADR-014 D3).
  if (preflightEnabled) {
    for (const ev of runtimeDeployment.evidence) {
      const existing = combinedManagedFiles.find(m => canonicalPath(m.path) === canonicalPath(ev.path));
      if (existing) existing.after = structuredClone(ev.after); else combinedManagedFiles.push(structuredClone(ev));
    }
  }

  const configChanged = targetFinal !== (targetInitial ?? '');
  const hasWrites = selectedFilesToWrite.length > 0 || preferencePlan.writes.length > 0 || selectedSkills.size > 0 || runtimeChanged || removalPlan.toRemove.length > 0 || selectionChanged;

  if (!hasWrites && !configChanged && !deferredSharedPending) {
    output('Configuration and artifacts already match; no files, backups, or receipts were modified.');
    finishGitExclude(exclude, output, error);
    if (!finishCanonicalHook(canonicalHook, output, error)) return 1;
    if (options.onConfirmed?.() === false) return 1;
    return 0;
  }

  for (const ev of removalPlan.toRemove) {
    const existing = combinedManagedFiles.find(m => canonicalPath(m.path) === canonicalPath(ev.path));
    if (existing) existing.after = { absent: true };
  }
  const successor = createSuccessorReceipt(
    snapshot,
    targetInitial,
    targetFinal,
    {},
    options.harnessVersion,
    { host: 'antigravity', managedFiles: combinedManagedFiles, modules: effectiveModules }
  );

  const pending = writePendingSuccessor(snapshot, successor);
  const receiptPath = pending.path;
  let runtimeWriteStarted = false;
  let runtimeWrittenCount = 0;
  let moduleRemovalStarted = false;

  try {
    revalidatePendingSuccessor(pending);
    assertNoForeignManagedFileClaims(backupParent, 'antigravity', [...selectedSkills]);
    preflightAntigravityDeployment(plan.filesToDeploy);
    preflightAntigravityPreferenceWrites(preferencePlan.writes);
    preflightProcedureFiles(plan.skills.filter(file => selectedSkills.has(canonicalPath(file.path))));
    if (runtimeChanged) preflightPreflightRuntimeDeployment(runtimeDeployment, { replaceCandidates: runtimeReplaceCandidates });
    if (removalPlan.toRemove.length > 0) {
      assertRemovedModuleFilesMatch(removalPlan.toRemove, {
        assertSafePath: p => { assertSafeFilesystemPath(p, 'file'); },
        exists: existsSync,
        read: p => readFileSync(p),
      });
    }

    for (const f of selectedFilesToWrite) {
      saveInstallation(f.absolutePath, f.currentContent, f.content, backupParent);
    }
    for (const file of preferencePlan.writes) {
      saveInstallation(file.path, file.currentContent, file.content, backupParent);
    }
    if (selectedSkills.size) applyProcedureFiles(plan.skills, selectedSkills, backupParent, path => output(`Procedure skill backup: ${path}`));
    // Both install and update write runtime files before finalizing the successor receipt (ADR-014 D5).
    if (runtimeChanged) {
      runtimeWriteStarted = true;
      runtimeWrittenCount = (options.applyPreflightRuntime ?? applyPreflightRuntimeDeployment)(runtimeDeployment, { replaceCandidates: runtimeReplaceCandidates }).writtenPaths.length;
    }
    for (const item of removalPlan.toRemove) {
      assertSafeFilesystemPath(item.path, 'file');
      if (!existsSync(item.path) || !readFileSync(item.path).equals(item.expected)) {
        throw new Error(`File for removed module changed during update: ${item.path}. Pending receipt retained for recovery.`);
      }
      moduleRemovalStarted = true;
      unlinkSync(item.path);
      output(`Removed file for unselected module (${item.kind}): ${item.path}`);
    }
  } catch (err) {
    const targetUnchanged = (existsSync(plan.targetConfig) ? readFileSync(plan.targetConfig, 'utf8') : undefined) === targetInitial;
    const allFilesUnchanged = !moduleRemovalStarted && selectedFilesToWrite.every(f => {
      const exists = existsSync(f.absolutePath);
      if (f.currentContent === undefined) return !exists;
      return exists && readFileSync(f.absolutePath, 'utf8') === f.currentContent;
    }) && preferencePlan.writes.every(f => (existsSync(f.path) ? readFileSync(f.path, 'utf8') : undefined) === f.currentContent) && plan.skills.every(file => {
      if (!selectedSkills.has(canonicalPath(file.path))) return true;
      const current = existsSync(file.path) ? readFileSync(file.path) : undefined;
      return current === undefined ? file.current === undefined : file.current !== undefined && current.equals(file.current);
    });
    const runtimeFilesUnchanged = isPreflightRuntimeUnchanged(runtimeDeployment, runtimeWriteStarted);

    if (runtimeFilesUnchanged && targetUnchanged && allFilesUnchanged && !(err instanceof Error && err.message.includes('Procedure skill deployment may be partial'))) {
      recoverFailedSuccessor(pending, targetInitial);
    } else {
      error(formatPartialRuntimeRecoveryMessage('Configuration, artifact, or preflight runtime', preflightRuntime.folder, receiptPath));
    }
    throw err;
  }

  finalizeSuccessor(pending, targetFinal);
  finishGitExclude(exclude, output, error);
  if (runtimeChanged) {
    output(updating
      ? `Preflight runtime written: ${preflightRuntime.folder} (${runtimeWrittenCount} file(s)).`
      : `Preflight runtime written: ${preflightRuntime.folder}`);
  }
  if (!finishCanonicalHook(canonicalHook, output, error)) return 1;
  if (options.onConfirmed?.() === false) return 1;

  output('\nAntigravity harness deployment complete.');
  if (selectedSkills.size) output('• Reusable procedure skills deployed.');
  output('• Rules deployed for Lead orchestrator with declarative subagent delegation contract.');
  output(`• Declarative child subagents deployed to ${scope === 'project' ? '.agents/agents/' : '~/.gemini/config/agents/'}.`);
  output('• PreToolUse hook installed to block "gh pr merge".');
  output('• Workflow skills and MCP config generated.\n');
  output('• Child role tiers are written to each subagent frontmatter; exact models and access are not configured or verified.');
  output('• Per-role desired model labels saved as preferences only; effective models/access are not configured or verified.');
  output(`• Installed preflight command: ${preflightRuntime.command} (runtime not verified by this harness; the Operator and External subagent files name it).`);

  return 0;
}

const ANTIGRAVITY_RULES_TOKEN_BUDGET = 20_000;
const ANTIGRAVITY_RULES_WARN_THRESHOLD = 16_000;
const ANTIGRAVITY_BYTES_PER_TOKEN = 4;

/**
 * Estimates combined always-on rule size against Antigravity's 20,000-token defaultRulesBudget
 * without modifying files or making network calls.
 */
function checkAntigravityRulesBudget(options: {
  project?: string | undefined;
  globalDir: string;
  scope?: 'global' | 'project' | undefined;
}): string | undefined {
  const candidates: Array<{ path: string; optional: boolean }> = [];
  let incomplete = false;

  const isEnoent = (err: unknown): boolean =>
    typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 'ENOENT';

  const collectRulesDir = (rulesDir: string) => {
    try {
      for (const entry of readdirSync(rulesDir).sort()) {
        if (entry.endsWith('.md')) candidates.push({ path: join(rulesDir, entry), optional: false });
      }
    } catch (err) {
      if (!isEnoent(err)) incomplete = true;
    }
  };

  if (options.project && options.scope !== 'global') {
    candidates.push(
      { path: join(options.project, 'AGENTS.md'), optional: true },
      { path: join(options.project, 'GEMINI.md'), optional: true },
    );
    collectRulesDir(join(options.project, '.agents', 'rules'));
  }
  if (options.scope !== 'project') {
    collectRulesDir(join(options.globalDir, 'rules'));
  }

  let totalBytes = 0;
  let fileCount = 0;
  for (const { path: filePath, optional } of candidates) {
    try {
      const stat = statSync(filePath);
      if (!stat.isFile()) continue;
      totalBytes += stat.size;
      fileCount += 1;
    } catch (err) {
      if (!optional || !isEnoent(err)) incomplete = true;
    }
  }

  if (fileCount === 0) {
    return incomplete
      ? 'Aggregate always-on rules budget estimate is incomplete because one or more rule paths could not be inspected.'
      : undefined;
  }
  const estimatedTokens = Math.ceil(totalBytes / ANTIGRAVITY_BYTES_PER_TOKEN);
  const incompleteSuffix = incomplete ? ' (estimate is incomplete because one or more rule paths could not be inspected)' : '';
  if (estimatedTokens >= ANTIGRAVITY_RULES_TOKEN_BUDGET) {
    return `Combined always-on rules (~${estimatedTokens.toLocaleString('en-US')} estimated tokens across ${fileCount} file(s), ${totalBytes.toLocaleString('en-US')} bytes) exceed Antigravity's 20,000-token defaultRulesBudget${incompleteSuffix}; over-budget rules may be demoted to file-path pointers.`;
  }
  if (estimatedTokens >= ANTIGRAVITY_RULES_WARN_THRESHOLD) {
    return `Combined always-on rules (~${estimatedTokens.toLocaleString('en-US')} estimated tokens across ${fileCount} file(s), ${totalBytes.toLocaleString('en-US')} bytes) approach Antigravity's 20,000-token defaultRulesBudget${incompleteSuffix}; over-budget rules may be demoted to file-path pointers.`;
  }
  if (incomplete) {
    return 'Aggregate always-on rules budget estimate is incomplete because one or more rule paths could not be inspected.';
  }
  return undefined;
}

export async function diagnoseAntigravity(options: { project?: string | undefined; globalDirectory?: string | undefined; home?: string | undefined; platform?: NodeJS.Platform | undefined; scope?: 'global' | 'project' | undefined }): Promise<AntigravityDoctorResult> {
  const issues: string[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];
  const platform = options.platform ?? process.platform;
  const home = options.home ?? process.env.USERPROFILE ?? process.env.HOME ?? '';
  const project = options.project ? resolve(options.project) : undefined;
  const globalDir = options.globalDirectory ?? join(home, '.gemini', 'config');

  let projectInstalled = false;
  let globalInstalled = false;

  const validateScopeArtifacts = (baseDir: string, isProject: boolean, label: string) => {
    const scopePrefix = isProject ? '.agents' : '';
    const rulesDir = isProject ? join(baseDir, '.agents', 'rules') : join(baseDir, 'rules');
    const agentsDir = isProject ? join(baseDir, '.agents', 'agents') : join(baseDir, 'agents');
    const skillsDir = isProject ? join(baseDir, '.agents', 'skills') : join(baseDir, 'skills');
    const hookPath = isProject ? join(baseDir, '.agents', 'hooks.json') : join(baseDir, 'hooks.json');
    const mcpPath = isProject ? join(baseDir, '.agents', 'mcp_config.json') : join(baseDir, 'mcp_config.json');
    const scriptPath = isProject ? join(baseDir, '.agents', 'scripts', 'antigravity-merge-guard.mjs') : join(baseDir, 'scripts', 'antigravity-merge-guard.mjs');

    // 1. Lead Rule
    const leadRulePath = join(rulesDir, 'advanced-harness-lead.md');
    if (!existsSync(leadRulePath)) {
      issues.push(`${label} Lead orchestration rule missing: ${leadRulePath}`);
    } else {
      const size = readFileSync(leadRulePath).byteLength;
      if (size === 0) {
        issues.push(`${label} Lead orchestration rule is empty.`);
      } else if (size > 24000) {
        issues.push(`${label} Lead rule exceeds 24KB limit (${size} bytes).`);
      } else {
        const leadContent = readFileSync(leadRulePath, 'utf8');
        notes.push(`${label} Lead orchestration rule is present (${size} bytes).`);
        if (hasLegacyLeadRuleTable(leadContent)) {
          issues.push(`${label} Lead orchestration rule still contains a legacy define_subagent registration table; run harness:update to migrate to declarative subagents.`);
        }
      }
    }

    // 2. Declarative Child Subagents
    const detectedTiers: Partial<Record<NativeRole, AntigravityTier>> = {};
    for (const role of antigravityChildRoles) {
      const agentPath = join(agentsDir, `${role}.md`);
      if (!existsSync(agentPath)) {
        issues.push(`${label} child subagent "${role}" missing: ${agentPath}`);
      } else {
        const content = readFileSync(agentPath, 'utf8');
        const fm = parseAntigravitySubagentFrontmatter(content);
        if (!fm) {
          issues.push(`${label} child subagent "${role}" missing valid YAML frontmatter: ${agentPath}`);
        } else {
          if (fm.name !== role) {
            issues.push(`${label} child subagent "${role}" frontmatter missing name: ${role}.`);
          }
          if (!fm.description?.trim()) {
            issues.push(`${label} child subagent "${role}" frontmatter missing valid description.`);
          }
          if (fm.subagent !== true) {
            issues.push(`${label} child subagent "${role}" frontmatter missing subagent: true.`);
          }
          if (!isAntigravityTier(fm.model)) {
            issues.push(`${label} subagent tier for ${role} ${fm.model === undefined ? 'is missing' : `"${fm.model}" is invalid`}; rerun the installer to choose one explicitly.`);
          } else {
            detectedTiers[role] = fm.model;
          }
          if (!fm.tools || fm.tools.length === 0) {
            issues.push(`${label} child subagent "${role}" frontmatter missing tools allowlist.`);
          } else {
            const expectedTools = antigravityToolsForRole(role);
            const toolsMatch = fm.tools.length === expectedTools.length
              && expectedTools.every(tool => fm.tools!.includes(tool))
              && new Set(fm.tools).size === expectedTools.length;
            if (!toolsMatch) {
              issues.push(`${label} child subagent "${role}" frontmatter tools allowlist (${fm.tools.join(', ')}) does not match expected tools (${expectedTools.join(', ')}).`);
            }
          }
        }
      }
    }
    notes.push(`${label} child role tiers: ${antigravityChildRoles.map(role => `${role}=${detectedTiers[role] ?? '?'}`).join(', ')} (tiers only; exact models and availability unverified).`);

    // 2. All 6 Workflow Skills
    for (const cmdId of workflowCommandIds) {
      const skillFile = join(skillsDir, cmdId, 'SKILL.md');
      if (!existsSync(skillFile)) {
        issues.push(`${label} workflow skill "${cmdId}" missing: ${skillFile}`);
      } else {
        const content = readFileSync(skillFile, 'utf8');
        const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(content);
        if (!match) {
          issues.push(`${label} workflow skill "${cmdId}" missing YAML frontmatter.`);
        } else {
          const frontmatter = match[1]!;
          if (!new RegExp(`^name:\\s*${cmdId}\\b`, 'm').test(frontmatter)) {
            issues.push(`${label} workflow skill "${cmdId}" frontmatter missing name: ${cmdId}.`);
          }
          if (!/^description:\s*.+/m.test(frontmatter)) {
            issues.push(`${label} workflow skill "${cmdId}" frontmatter missing valid description.`);
          }
        }
        if (content.includes('workflow instructions') || content.includes('issue-id') || content.includes('defect details')) {
          issues.push(`${label} workflow skill "${cmdId}" contains placeholder arguments instead of reusable invocation instructions.`);
        }
      }
    }

    // 3. hooks.json
    if (!existsSync(hookPath)) {
      issues.push(`${label} hooks.json missing: ${hookPath}`);
    } else {
      try {
        const text = readFileSync(hookPath, 'utf8');
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          issues.push(`Malformed ${label} hooks.json: root value must be a JSON object.`);
        } else if (!parsed['gh-pr-merge-guard'] || typeof parsed['gh-pr-merge-guard'] !== 'object' || Array.isArray(parsed['gh-pr-merge-guard'])) {
          issues.push(`${label} hooks.json missing valid gh-pr-merge-guard definition.`);
        } else {
          const guard = parsed['gh-pr-merge-guard'] as Record<string, unknown>;
          if (guard.enabled !== undefined && guard.enabled !== true) {
            issues.push(`${label} hooks.json gh-pr-merge-guard is disabled.`);
          }

          const hookList = guard.PreToolUse;
          let referencedScript: string | undefined;
          let referencedQuoted = false;
          let fileToolScript: string | undefined;
          let fileToolQuoted = false;

          if (Array.isArray(hookList) && hookList.length > 0) {
            for (const entry of hookList) {
              if (entry && typeof entry === 'object' && typeof entry.matcher === 'string' && Array.isArray(entry.hooks) && entry.hooks.length > 0) {
                const matchers = entry.matcher.split('|');
                let entryScript: string | undefined;
                let entryQuoted = false;
                for (const h of entry.hooks) {
                  if (h && typeof h === 'object' && (h.type === undefined || h.type === 'command') && typeof h.command === 'string') {
                    const match = /^\s*node(?:\.exe)?\s+(?:"([^"]+)"|'([^']+)'|([^\s"']+))\s*$/i.exec(h.command);
                    const candidate = match ? (match[1] ?? match[2] ?? match[3]) : undefined;
                    const baseName = candidate ? (candidate.split(/[/\\]/).pop() ?? '').toLowerCase() : '';
                    if (candidate && baseName === 'antigravity-merge-guard.mjs') {
                      entryScript = candidate;
                      entryQuoted = match?.[3] === undefined;
                      break;
                    }
                  }
                }
                if (entryScript) {
                  if (!fileToolScript && matchers.includes('read_file') && matchers.includes('write_file') && matchers.includes('edit_file')) {
                    fileToolScript = entryScript;
                    fileToolQuoted = entryQuoted;
                  }
                  if (!referencedScript && matchers.includes('run_command')) {
                    referencedScript = entryScript;
                    referencedQuoted = entryQuoted;
                  }
                }
              }
            }
          }

          if (!referencedScript) {
            issues.push(`${label} hooks.json gh-pr-merge-guard PreToolUse is missing an enabled run_command handler for antigravity-merge-guard.mjs.`);
          } else {
            const actualScript = resolve(dirname(hookPath), referencedScript);
            if (!existsSync(actualScript)) {
              issues.push(`${label} merge-guard executable referenced in hooks.json does not exist: ${actualScript}`);
            } else if (referencedQuoted && platform === 'win32') {
              issues.push(`${label} hooks.json quotes the merge-guard path; Antigravity on Windows passes the quotes to Node and every run_command fails. Run harness:update to rewrite it.`);
            } else {
              notes.push(`${label} PreToolUse merge guard hook is configured.`);
              if (!fileToolScript) {
                notes.push(`WARNING: ${label} hooks.json gh-pr-merge-guard PreToolUse has no recognized file-tool (read_file|write_file|edit_file) guard entry. Run harness:update to upgrade.`);
              } else {
                const actualFileToolScript = resolve(dirname(hookPath), fileToolScript);
                // Deliberately case-insensitive on win32/darwin without realpath resolution.
                const sameScript = (platform === 'win32' || platform === 'darwin')
                  ? actualFileToolScript.toLowerCase() === actualScript.toLowerCase()
                  : actualFileToolScript === actualScript;
                if (!existsSync(actualFileToolScript)) {
                  issues.push(`${label} file-tool merge-guard executable referenced in hooks.json does not exist: ${actualFileToolScript}`);
                } else if (!sameScript) {
                  issues.push(`${label} hooks.json file-tool guard script (${actualFileToolScript}) does not match run_command guard script (${actualScript}).`);
                } else if (fileToolQuoted && platform === 'win32') {
                  issues.push(`${label} hooks.json quotes the file-tool merge-guard path; Antigravity on Windows passes the quotes to Node and file-tool checks fail. Run harness:update to rewrite it.`);
                }
              }
            }
          }
        }
      } catch (err) {
        issues.push(`Malformed ${label} hooks.json: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 4. mcp_config.json
    if (!existsSync(mcpPath)) {
      issues.push(`${label} mcp_config.json missing: ${mcpPath}`);
    } else {
      try {
        const parsed = JSON.parse(readFileSync(mcpPath, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || (parsed.mcpServers && typeof parsed.mcpServers !== 'object')) {
          issues.push(`${label} mcp_config.json has invalid structure.`);
        } else {
          notes.push(`${label} mcp_config.json is valid JSON.`);
        }
      } catch (err) {
        issues.push(`Malformed ${label} mcp_config.json: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  // Determine footprints; doctor --scope never inspects the excluded scope's artifacts.
  if (project && options.scope !== 'global') {
    if (
      existsSync(join(project, '.agents')) ||
      existsSync(join(project, '.agents', 'hooks.json')) ||
      existsSync(join(project, '.agents', 'mcp_config.json'))
    ) {
      projectInstalled = true;
    }
  }

  if (options.scope !== 'project' && (
    existsSync(join(globalDir, 'hooks.json')) ||
    existsSync(join(globalDir, 'mcp_config.json')) ||
    existsSync(join(globalDir, 'rules', 'advanced-harness-lead.md')) ||
    antigravityChildRoles.some(role => existsSync(join(globalDir, 'agents', `${role}.md`)))
  )) {
    globalInstalled = true;
  }

  if (!projectInstalled && !globalInstalled) {
    issues.push('Antigravity harness is not installed in the inspected project or global scope.');
  } else {
    if (project && projectInstalled) {
      validateScopeArtifacts(project, true, 'Project');
    }
    if (globalInstalled) {
      validateScopeArtifacts(globalDir, false, 'Global');
    }
  }

  const budgetWarning = checkAntigravityRulesBudget({ project, globalDir, scope: options.scope });
  if (budgetWarning) warnings.push(budgetWarning);

  notes.push('Declarative subagent tool allowlists and role boundaries are unverified until tested live in Antigravity.');
  notes.push('PreToolUse hook guards direct run_command calls; subshells, aliases, or separate processes are not sandboxed.');
  notes.push('Interactive skill execution and hook enforcement are unverified until tested live in TUI.');

  return {
    ok: issues.length === 0,
    issues,
    ...(warnings.length ? { warnings } : {}),
    notes,
  };
}

/**
 * Read-only report for the installed Antigravity preflight runtime of one scope (ADR-014 D4). The receipt is read from the
 * active head of that scope's Antigravity target (`.agents/hooks.json` or `~/.gemini/config/hooks.json`). Writes nothing.
 * The doctor prints it; it does not change the exit status, which matches the Claude Code and Codex reports.
 */
export function diagnoseAntigravityPreflightRuntime(options: { home: string; scope: 'project' | 'global'; project?: string | undefined; recoveryDirectory?: string | undefined }): PreflightRuntimeReport {
  const project = options.project ? resolve(options.project) : undefined;
  if (options.scope === 'project' && project === undefined) throw new Error('Project-scope Antigravity runtime requires a project directory.');
  const receiptTarget = options.scope === 'project'
    ? join(project!, '.agents', 'hooks.json')
    : join(options.home, '.gemini', 'config', 'hooks.json');
  const backupParent = options.recoveryDirectory ?? process.env.ADVANCED_HARNESS_RECOVERY_DIR ?? join(options.home, 'Projects', 'advanced-harness-backups');
  return diagnosePreflightRuntime({
    host: 'antigravity',
    home: options.home,
    scope: options.scope,
    ...(options.scope === 'project' ? { project: project! } : {}),
    receiptTarget,
    backupParent,
  });
}
