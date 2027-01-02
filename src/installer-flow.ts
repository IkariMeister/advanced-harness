import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentDirectories, askAssignments, chooseConfiguration, discoverConfigurations, findMarkdownConflicts, loadNativeDefinitions, modelReference, nativeRoles, parseConfiguration, projectConfiguration, saveInstallation, updateNativeConfiguration, type Ask } from './native-installer.ts';
import { DiagnosticError, printReport, verifyRuntime } from './native-diagnostics.ts';
import { chooseModelCatalog, type ModelDiscovery } from './opencode-model-catalog.ts';
import { assertSafeFilesystemPath, canonicalManagedPath } from './installation-receipt.ts';
import { createSuccessorReceipt, discoverReceiptChain, finalizeSuccessor, isLineageReceipt, receiptReconciliationOptions, recoverFailedSuccessor, revalidatePendingSuccessor, writePendingSuccessor, type ReceiptProfile } from './receipt-lineage.ts';
import { nowLiveLines, type PermissionRule, type ReconciliationResult } from './permission-reconciliation.ts';
import { finishGitExclude, previewGitExclude } from './git-exclude.ts';
import { finishCanonicalHook, promptCanonicalHook } from './canonical-git-hook.ts';
import { formatVersionStamp, readSourceVersion, toVersionStamp, type Runner } from './harness-version.ts';

import { parseHostSelection, HOST_CAPABILITIES, describeBlockedHost, describeModelSupport, getHostAdapter, isCodexOnly, selectNativeHost, type HostId } from './host-registry.ts';
import { loadWorkflowCommands as loadRawWorkflowCommands, planCommandDeployment, filterCommandPlanForExecution, applyCommandDeployment, preflightCommandDeployment, type CommandDeploymentPlan, type CommandFilePlan, type LoadedCommand, type WorkflowCommandName } from './command-deployment.ts';
import { emitOpenCodeCommand, loadWorkflowCommands as loadValidatedWorkflowCommands, workflowCommandIds } from './workflow-commands.ts';
import { canonicalProcedurePath, discoverProcedureSkills, planProcedureDeployment, procedureManagedEvidence, mergeProcedureManagedEvidence, applyProcedureFiles, preflightProcedureFiles, assertNoForeignManagedFileClaims } from './procedure-deployment.ts';
import { prepareOpenCodePreflightRuntime, planPreflightRuntimeDeployment, preflightPreflightRuntimeDeployment, applyPreflightRuntimeDeployment, formatPartialRuntimeRecoveryMessage, isPreflightRuntimeUnchanged } from './preflight-runtime-install.ts';
import { isPreviousNpmPreflightRule } from './role-definitions.ts';
import { recordedClaudeProfile } from './claude-code-adapter.ts';
import {
  askInstallProfile,
  formatModuleSummary,
  formatProfileSummary,
  gateTextForModules,
  hasModule,
  parseInstallProfile,
  profileAvailability,
  profileBlockReason,
  resolveInstallModules,
  validateInstallModuleSelection,
  type InstallModuleSelection,
  type InstallProfileId,
} from './install-modules.ts';

export interface InstallerFlowOptions { scope?: string; project?: string; config?: string; opencode?: string; host?: string; context?: string; preset?: string; modules?: string; profile?: string }
export interface InstallerFlowDependencies {
  ask: Ask;
  output(message: string): void;
  error(message: string): void;
  cwd?: string;
  home?: string;
  xdgConfigHome?: string;
  recoveryDirectory?: string;
  agentsDirectory?: string;
  commandsDirectory?: string;
  skillsDirectory?: string;
  harnessRoot?: string;
  environment?: NodeJS.ProcessEnv;
  runCommand?: Runner;
  loadDefinitions?: typeof loadNativeDefinitions;
  updateConfiguration?: typeof updateNativeConfiguration;
  save?: typeof saveInstallation;
  applyCommands?: typeof applyCommandDeployment;
  applyPreflightRuntime?: typeof applyPreflightRuntimeDeployment;
  writePending?: typeof writePendingSuccessor;
  finalize?: typeof finalizeSuccessor;
  verify?: typeof verifyRuntime;
  printReport?: typeof printReport;
  getHostAdapter?: typeof getHostAdapter;
  discoverModels?: ModelDiscovery;
}

export async function runInstallerFlow(options: InstallerFlowOptions, deps: InstallerFlowDependencies): Promise<number> {
  const { ask } = deps;
  const output = deps.output;
  const errorOutput = deps.error;
  const cwd = deps.cwd ?? process.cwd();
  const home = deps.home ?? homedir();
  const env = deps.environment ?? process.env;

  const selectedHosts: HostId[] = options.host ? parseHostSelection(options.host) : ['opencode'];

  let scope = options.scope;
  const codexOnly = isCodexOnly(selectedHosts);
  const scopeDefault = codexOnly ? 'global' : 'project';
  while (!scope || !['project', 'global'].includes(scope)) scope = (await ask('Install scope: project or global', scopeDefault)) || scopeDefault;
  if (scope === 'global' && options.project) throw new Error('--project cannot be combined with global scope.');
  if (codexOnly && scope === 'project') {
    errorOutput('Codex installation is global only: role profiles live in ~/.codex. Rerun with --scope global. No files were changed.');
    return 2;
  }
  const expand = (path: string) => path.replace(/^(?:~|\$HOME)(?=[/\\]|$)/, home);
  const project = scope === 'project' ? resolve(cwd, expand(options.project ?? ((await ask('Project directory', cwd)) || cwd))) : undefined;
  if (project && (!existsSync(project) || !statSync(project).isDirectory())) throw new Error('Project directory does not exist or is not a directory. Create/select it before installing.');

  // Hosts with native adapters; unsupported selections fail closed.
  const dispatch = selectNativeHost(selectedHosts);
  const unsupportedHosts = dispatch.unsupported;

  if (unsupportedHosts.length > 0 || selectedHosts.length > 1) {
    for (const host of unsupportedHosts) {
      errorOutput(`Installation blocked: ${HOST_CAPABILITIES[host].displayName} ${describeBlockedHost(host)}. No host adapters or files were changed.`);
      for (const line of describeModelSupport(host)) output(line);
    }
    if (dispatch.multi && unsupportedHosts.length === 0) {
      errorOutput('Multi-host simultaneous installation is not supported. Install each host deliberately.');
    }
    return 2;
  }

  if (options.context && dispatch.host !== 'antigravity') throw new Error('--context for model preferences is supported only with --host antigravity.');
  if (options.context && scope !== 'project') throw new Error('--context can be used only with project scope.');

  // Profile (#281, ADR-0021 D4): resolved before any write. The prompt runs only when --profile is omitted and solo is offered
  // for this host and scope; Enter keeps 8-role. A blocked profile (5-role, solo off Claude Code or at global scope) exits 2.
  const profileHost = dispatch.host!;
  const profileScope = scope as 'project' | 'global';
  let profile: ReceiptProfile;
  if (options.profile !== undefined) {
    let requested: InstallProfileId;
    try {
      requested = parseInstallProfile(options.profile);
    } catch (err) {
      errorOutput(`${err instanceof Error ? err.message : String(err)} No files were changed.`);
      return 2;
    }
    const reason = profileBlockReason(requested, profileHost, profileScope);
    if (reason) {
      errorOutput(`${reason} No files were changed.`);
      return 2;
    }
    profile = requested as ReceiptProfile;
  } else if (profileAvailability(profileHost, profileScope).some(entry => entry.id === 'solo' && entry.available)) {
    // F6: an installed profile is kept without a prompt (solo or 8-role). The prompt runs only when no profile is recorded, for
    // example after an uninstall; a restored receipt is not an installed profile (F1).
    const recorded = profileHost === 'claude-code'
      ? recordedClaudeProfile({ scope: profileScope, ...(project ? { project } : {}), home, recoveryDirectory: deps.recoveryDirectory ?? env.ADVANCED_HARNESS_RECOVERY_DIR })
      : undefined;
    profile = recorded ?? await askInstallProfile(ask, message => output(message));
  } else {
    profile = '8-role';
  }
  output(`Profile: ${formatProfileSummary(profile)}`);

  const harnessRoot = deps.harnessRoot ?? resolve(fileURLToPath(new URL('..', import.meta.url)));
  const stamp = toVersionStamp(readSourceVersion(harnessRoot, deps.runCommand));
  const selectedModules: InstallModuleSelection = resolveInstallModules({ preset: options.preset, modules: options.modules });
  const moduleValidation = validateInstallModuleSelection(selectedModules);
  if (!moduleValidation.ok) {
    for (const err of moduleValidation.errors) errorOutput(`Module selection invalid: ${err}`);
    errorOutput('No files were changed.');
    return 2;
  }
  for (const warning of moduleValidation.warnings) output(`Warning: ${warning}`);
  output(`Modules: ${formatModuleSummary(selectedModules)}`);
  // Solo has one session model and no role models, so the per-role model text is not shown for it (F3).
  if (dispatch.host && !(dispatch.host === 'claude-code' && profile === 'solo')) for (const line of describeModelSupport(dispatch.host)) output(line);

  if (dispatch.host === 'claude-code') {
    const adapter = (deps.getHostAdapter ?? getHostAdapter)('claude-code');
    if (!adapter) throw new Error('Claude Code host adapter is not registered.');
    const result = await adapter.install({
      scope: scope as 'project' | 'global',
      project,
      home,
      recoveryDirectory: deps.recoveryDirectory ?? env.ADVANCED_HARNESS_RECOVERY_DIR,
      agentsDirectory: deps.agentsDirectory,
      commandsDirectory: deps.commandsDirectory,
      harnessVersion: stamp,
      harnessRoot,
      modules: selectedModules,
      profile,
      ask,
      output,
      error: errorOutput,
    });
    return typeof result === 'number' ? result : 0;
  }

  if (dispatch.host === 'codex') {
    const adapter = (deps.getHostAdapter ?? getHostAdapter)('codex');
    if (!adapter) throw new Error('Codex host adapter install is not available.');
    const result = await adapter.install({
      scope: 'global',
      home,
      recoveryDirectory: deps.recoveryDirectory ?? env.ADVANCED_HARNESS_RECOVERY_DIR,
      agentsDirectory: deps.agentsDirectory,
      commandsDirectory: deps.commandsDirectory,
      harnessVersion: stamp,
      harnessRoot,
      modules: selectedModules,
      ask,
      output,
      error: errorOutput,
    });
    return typeof result === 'number' ? result : 0;
  }

  if (dispatch.host === 'antigravity') {
    const adapter = (deps.getHostAdapter ?? getHostAdapter)('antigravity');
    if (!adapter) throw new Error('Antigravity host adapter is not registered.');
    const result = await adapter.install({
      scope: scope as 'project' | 'global',
      project,
      home,
      recoveryDirectory: deps.recoveryDirectory ?? env.ADVANCED_HARNESS_RECOVERY_DIR,
      agentsDirectory: deps.agentsDirectory,
      commandsDirectory: deps.commandsDirectory,
      context: options.context,
      harnessVersion: stamp,
      harnessRoot,
      modules: selectedModules,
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
  if (!['opencode.json', 'opencode.jsonc'].includes(basename(target)) || !allowedDirectories.some(sameDirectory)) throw new Error('--config must select opencode.json/jsonc inside the chosen project (or its .opencode folder), or the global OpenCode directory.');
  assertSafeFilesystemPath(target, 'file');
  const original = existsSync(target) ? readFileSync(target, 'utf8') : undefined;
  const backupParent = deps.recoveryDirectory ?? env.ADVANCED_HARNESS_RECOVERY_DIR ?? join(home, 'Projects', 'advanced-harness-backups');
  const history = discoverReceiptChain(backupParent, target, 'opencode');
  if (!sources.some(source => source.path === target) && original !== undefined) sources.push({ path: target, text: original, value: parseConfiguration(original, target) });
  const conflicts = findMarkdownConflicts(sources, target, globalDirectory, project);
  if (conflicts.length) throw new Error(`Existing named Markdown agents may override inline installation. Resolve intentionally, then rerun; no files were changed:\n${conflicts.join('\n')}`);
  const adapter = agentDirectories(sources, target, globalDirectory, project).some(directory => existsSync(join(directory, 'plugins', 'advanced-harness')));
  const configuredAdapter = sources.some(source => Array.isArray(source.value.plugins) && source.value.plugins.some(entry => {
    const name = typeof entry === 'string' ? entry : entry && typeof entry === 'object' && 'package' in entry ? String(entry.package) : '';
    return /spike[/\\]opencode|advanced-harness-opencode-spike/i.test(name);
  }));
  if (adapter || configuredAdapter) throw new Error('Historical advanced-harness plugin detected. Disable/remove it intentionally before installing native agents; the installer will not delete it.');
  output(`\nScope: ${scope}\nTarget: ${target}`);
  output('Read configuration files (contents/credentials are not printed):');
  for (const source of sources) output(`  ${source.path}`);
  if (!sources.length) output('  None; a new configuration will be created.');
  if (env.OPENCODE_CONFIG_CONTENT || env.OPENCODE_CONFIG) output('Warning: environment config overrides may affect runtime behavior; they are not edited by this installer.');
  // ADR-014: Operator's preflight command points at the per-install runtime folder. The folder, the command, and the
  // planner output are computed here without writing. A forbidden path throws now; an unfilled placeholder throws in the
  // role loader below. Both happen before the first file write.
  const preflightRuntime = prepareOpenCodePreflightRuntime({ home, scope: scope as 'project' | 'global', ...(project ? { project } : {}), harnessRoot, stamp });
  const catalog = await chooseModelCatalog(sources, { directory: project ?? cwd, ...(options.opencode ? { executable: options.opencode } : {}) }, ask, output, deps.discoverModels);
  const definitions = (deps.loadDefinitions ?? loadNativeDefinitions)(deps.agentsDirectory ?? fileURLToPath(new URL('../agents/', import.meta.url)), preflightRuntime.command);
  const effectiveDefinitions = selectedModules.preset === 'standard'
    ? definitions
    : Object.fromEntries(nativeRoles.map(role => [role, { ...definitions[role], system: gateTextForModules(definitions[role].system, selectedModules) }])) as typeof definitions;
  const assignments = await askAssignments(effectiveDefinitions, sources, ask, catalog, output);
  const existingConfig = original === undefined ? {} : parseConfiguration(original, target);
  const existingAgents = existingConfig.agents && typeof existingConfig.agents === 'object' ? existingConfig.agents as Record<string, Record<string, unknown>> : {};
  const replaceModels = [] as typeof nativeRoles[number][];
  for (const role of nativeRoles) if (existingAgents[role]?.model !== undefined && /^(y|yes)$/i.test(await ask(`Replace existing ${role} model?`, 'no'))) replaceModels.push(role);
  const setDefault = /^(y|yes)$/i.test(await ask('Make Lead the default agent for new sessions?', 'no'));
  const setLeadModel = /^(y|yes)$/i.test(await ask('Also set the root default model to Lead? (otherwise preserve it)', 'no'));
  const reconciliation = receiptReconciliationOptions(history);
  reconciliation.replaceFields = {};
  for (const role of nativeRoles) for (const field of ['description', 'mode', 'system'] as const) {
    const current = existingAgents[role]?.[field];
    if (current !== undefined && current !== reconciliation.managedFields?.[role]?.[field] && /^(y|yes)$/i.test(await ask(`Replace customized/unattributed ${role} ${field} with the template?`, 'no'))) reconciliation.replaceFields[role] = [...(reconciliation.replaceFields[role] ?? []), field];
  }
  const plans: Partial<Record<typeof nativeRoles[number], ReconciliationResult>> = {};
  reconciliation.onPermissionPlan = (role, plan) => { plans[role] = plan; };
  const update = deps.updateConfiguration ?? updateNativeConfiguration;
  let updated = update(original ?? '{}\n', effectiveDefinitions, assignments, setDefault, setLeadModel, replaceModels, reconciliation);
  // ADR-014 D7: an obsolete owned rule that exactly matches the previous npm preflight form is replaced without a prompt
  // and is listed in the preview. Every other obsolete owned rule keeps the keep-by-default prompt.
  const replacedPreflightRules: { role: typeof nativeRoles[number]; rule: PermissionRule }[] = [];
  for (const role of nativeRoles) for (const obsolete of plans[role]?.preview.retainedObsolete ?? []) {
    const state = reconciliation.permissions![role]!;
    if (isPreviousNpmPreflightRule(obsolete.rule)) {
      state.removeObsolete = [...(state.removeObsolete ?? []), obsolete.rule];
      replacedPreflightRules.push({ role, rule: obsolete.rule });
    } else if (/^(y|yes)$/i.test(await ask(`Remove obsolete owned ${role} permission ${JSON.stringify(obsolete.rule)}?`, 'no'))) {
      state.removeObsolete = [...(state.removeObsolete ?? []), obsolete.rule];
    }
  }
  updated = update(original ?? '{}\n', effectiveDefinitions, assignments, setDefault, setLeadModel, replaceModels, reconciliation);

  // Workflow slash commands prompt and planning (only when `workflows` module is selected)
  const workflowsEnabled = hasModule(selectedModules, 'workflows');
  const preflightEnabled = hasModule(selectedModules, 'preflight');
  const skillsEnabled = hasModule(selectedModules, 'skills');
  const gitModuleEnabled = hasModule(selectedModules, 'git');
  const commandsTargetDir = project ? join(project, '.opencode', 'commands') : join(globalDirectory, 'commands');
  const commandsSourceDir = deps.commandsDirectory ?? fileURLToPath(new URL('../.opencode/commands/', import.meta.url));
  const deployCommandsAnswer = workflowsEnabled ? (await ask('Install workflow slash commands (/start-issue, /review-pr, etc.)?', 'yes')).trim() : 'no';
  const confirmedDeployCommands = workflowsEnabled && (deployCommandsAnswer === '' || /^(y|yes)$/i.test(deployCommandsAnswer));

  const existingManagedFiles = history.head && isLineageReceipt(history.head.receipt) && history.head.receipt.managedFiles ? history.head.receipt.managedFiles : [];
  const runtimeDeployment = preflightEnabled
    ? planPreflightRuntimeDeployment(preflightRuntime.plan, harnessRoot, preflightRuntime.folder, existingManagedFiles)
    : undefined;
  const runtimeChanged = runtimeDeployment?.hasWrites ?? false;

  let commandFilesToWrite: CommandFilePlan[] = [];
  let commandEvidence: ReturnType<typeof filterCommandPlanForExecution>['managedEvidence'] = [];
  let commandPlan: CommandDeploymentPlan | undefined;
  const skillPlan = skillsEnabled
    ? planProcedureDeployment(discoverProcedureSkills(deps.skillsDirectory ?? fileURLToPath(new URL('../skills/', import.meta.url)), 'opencode'), project ?? globalDirectory, existingManagedFiles, scope === 'global')
    : [];
  const skillSelections = new Set<string>();
  if (skillsEnabled) {
    output('\nReusable procedure skills:');
    for (const file of skillPlan) {
      output(`  ${file.path}: ${file.status}${file.status === 'customized' ? ' (preserved unless explicitly replaced)' : ''}`);
      if (file.status === 'new' || file.status === 'outdated') skillSelections.add(canonicalProcedurePath(file.path));
      else if (file.status === 'customized' && /^(y|yes)$/i.test((await ask(`Replace customized/unowned procedure skill ${file.path}?`, 'no')).trim())) skillSelections.add(canonicalProcedurePath(file.path));
    }
  } else {
    output('\nReusable procedure skills: skipped (module "skills" not selected).');
  }

  if (confirmedDeployCommands) {
    // Use the canonical validated loader (with post-gating placeholder check) for install, matching update (N4).
    const useCanonical = deps.commandsDirectory === undefined || (existsSync(join(deps.commandsDirectory, 'start-issue.md')) && readFileSync(join(deps.commandsDirectory, 'start-issue.md'), 'utf8').includes('schemaVersion:'));
    const loadedCommands: LoadedCommand[] = useCanonical
      ? (() => {
          const canonicalDir = deps.commandsDirectory ?? fileURLToPath(new URL('../commands/', import.meta.url));
          const compiled = loadValidatedWorkflowCommands(canonicalDir, selectedModules);
          return workflowCommandIds.map(id => ({ filename: `${id}.md` as WorkflowCommandName, content: emitOpenCodeCommand(compiled[id]) }));
        })()
      : loadRawWorkflowCommands(commandsSourceDir).map(cmd =>
          selectedModules.preset === 'standard' ? cmd : { ...cmd, content: gateTextForModules(cmd.content, selectedModules) }
        );
    commandPlan = planCommandDeployment(loadedCommands, commandsTargetDir, existingManagedFiles);
    let overwriteDiffers = false;
    if (commandPlan.hasDiffers) {
      const differingCount = commandPlan.files.filter(f => f.status === 'differs').length;
      const overwriteAnswer = (await ask(`Overwrite ${differingCount} customized/differing command file(s)?`, 'no')).trim();
      overwriteDiffers = /^(y|yes)$/i.test(overwriteAnswer);
    }
    const filtered = filterCommandPlanForExecution(commandPlan, overwriteDiffers);
    commandFilesToWrite = filtered.filesToWrite;
    commandEvidence = filtered.managedEvidence;
  }

  // Merge newly managed files with previous managed files, preserving original `before` baseline
  const combinedManagedFiles = structuredClone(existingManagedFiles);
  for (const ev of [...commandEvidence, ...(runtimeDeployment ? runtimeDeployment.evidence : [])]) {
    const existing = combinedManagedFiles.find(m => canonicalManagedPath(m.path) === canonicalManagedPath(ev.path));
    if (existing) {
      // Preserve earliest before baseline across upgrades; update only latest after state
      existing.after = structuredClone(ev.after);
    } else {
      combinedManagedFiles.push(ev);
    }
  }
  if (skillsEnabled) mergeProcedureManagedEvidence(combinedManagedFiles, procedureManagedEvidence(skillPlan, skillSelections));

  const headLineage = history.head && isLineageReceipt(history.head.receipt) ? history.head.receipt : undefined;
  const provenanceChanged = headLineage !== undefined && nativeRoles.some(role => JSON.stringify(plans[role]?.provenance ?? []) !== JSON.stringify(headLineage.permissions.find(p => p.path[1] === role)?.owned ?? []));
  const configChanged = updated !== (original ?? '{}\n');
  const commandsChanged = commandFilesToWrite.length > 0;
  const skillsChanged = [...skillSelections].some(path => skillPlan.some(file => canonicalProcedurePath(file.path) === path && file.status !== 'current'));
  const needsReceipt = configChanged || provenanceChanged || commandsChanged || skillsChanged || runtimeChanged;
  const receipt = needsReceipt ? createSuccessorReceipt(history, original, updated, plans, stamp, { host: 'opencode', modules: selectedModules, ...(combinedManagedFiles.length ? { managedFiles: combinedManagedFiles } : {}) }) : undefined;
  for (const { role, rule } of replacedPreflightRules) output(`Replaced previous npm preflight permission for ${role} (ADR-014 D7): ${JSON.stringify(rule)} is replaced by the installed preflight command rules.`);
  output('\nAssignments:');
  for (const role of nativeRoles) {
    const saved = parseConfiguration(updated, target).agents as Record<string, Record<string, unknown>>;
    output(`  ${role}: ${modelReference(saved[role]?.model) ?? '(invalid saved model)'}`);
    output(`  Permission preview: ${JSON.stringify(plans[role]?.preview)}`);
    for (const line of nowLiveLines(plans[role])) output(line);
  }
  const value = original === undefined ? {} : parseConfiguration(original, target);
  const existing = value.agents as Record<string, unknown> | undefined;
  const collisions = nativeRoles.filter(role => existing && Object.hasOwn(existing, role));
  if (collisions.length) output(`Existing roles updated: ${collisions.join(', ')}. Models/custom fields are preserved unless individually selected; unchanged attributable fields are refreshed. Permissions are reconciled as previewed.`);
  output('Preserved hidden/disabled flags, ancestor definitions, and runtime overrides may affect discovery. Verify effective agents after installation.');
  output(`Default agent: ${setDefault ? 'set to lead' : 'preserved'}; root default model: ${setLeadModel ? assignments.lead.split('#')[0] : 'preserved'}.`);
  if (confirmedDeployCommands && commandPlan) {
    output(`Workflow commands target: ${commandsTargetDir}`);
    for (const f of commandPlan.files) {
      const willWrite = commandFilesToWrite.some(w => w.filename === f.filename);
      output(`  ${f.filename}: ${f.status}${f.status === 'outdated' ? ' (update)' : willWrite && f.status === 'differs' ? ' (overwrite)' : (!willWrite && f.status === 'differs' ? ' (preserved)' : '')}`);
    }
  } else {
    output('Workflow commands: skipped.');
  }
  output('Providers, credentials, MCP servers, plugins, and unrelated agents/settings will not be changed.');
  assertNoForeignManagedFileClaims(backupParent, 'opencode', skillPlan.filter(file => skillSelections.has(canonicalProcedurePath(file.path))).map(file => file.path));
  output('Assignments are stored inline in agents; no plugin or separate approval host is installed.');
  if (original !== undefined && configChanged) output(`A private configuration backup will be created under ${backupParent}. It may contain existing secrets; keep it local.`);
  output('After writing, runtime verification may start the OpenCode service. It will not restart/reload it or send paid model requests.');
  const exclude = gitModuleEnabled ? previewGitExclude(project, 'opencode', output) : undefined;
  const canonicalHook = gitModuleEnabled ? await promptCanonicalHook(project, 'opencode', ask, output) : undefined;
  output(`Harness version: ${formatVersionStamp(stamp)}`);
  output(preflightEnabled && runtimeDeployment
    ? `Preflight runtime: ${preflightRuntime.folder} (${runtimeDeployment.files.filter(file => file.status === 'new').length} new, ${runtimeDeployment.files.filter(file => file.status === 'outdated').length} replaced, ${runtimeDeployment.files.filter(file => file.status === 'identical').length} unchanged).`
    : 'Preflight runtime: skipped (module "preflight" not selected).');
  if (await ask('Type install to apply these changes', 'cancel') !== 'install') { output('Cancelled. No files were changed.'); return 0; }
  if (!receipt && !configChanged && !commandsChanged && !skillsChanged && !runtimeChanged) {
    output('Configuration and workflow commands already match; no configuration, backup, or receipt writes are needed.');
    if (exclude) finishGitExclude(exclude, output, errorOutput);
    if (canonicalHook && !finishCanonicalHook(canonicalHook, output, errorOutput)) return 1;
    return 0;
  }
  const pending = (deps.writePending ?? writePendingSuccessor)(history, receipt!);
  const receiptPath = pending.path;
  let backup: string | undefined;
  let runtimeWriteStarted = false;
  try {
    revalidatePendingSuccessor(pending);
    assertNoForeignManagedFileClaims(backupParent, 'opencode', skillPlan.filter(file => skillSelections.has(canonicalProcedurePath(file.path))).map(file => file.path));
    if (commandFilesToWrite.length > 0) {
      preflightCommandDeployment(commandFilesToWrite, commandsTargetDir);
    }
    preflightProcedureFiles(skillPlan.filter(file => skillSelections.has(canonicalProcedurePath(file.path))));
    for (const file of skillPlan) assertSafeFilesystemPath(file.path, 'file');
    if (runtimeChanged && runtimeDeployment) preflightPreflightRuntimeDeployment(runtimeDeployment);
    // ADR-014 D5: runtime files are written before config save and receipt finalization so a runtime failure never
    // leaves saved configuration pointing at an absent runtime.
    if (runtimeChanged && runtimeDeployment) {
      runtimeWriteStarted = true;
      (deps.applyPreflightRuntime ?? applyPreflightRuntimeDeployment)(runtimeDeployment);
    }
    if (configChanged) {
      backup = (deps.save ?? saveInstallation)(target, original, updated, backupParent);
    }
    if (commandFilesToWrite.length > 0) {
      (deps.applyCommands ?? applyCommandDeployment)(commandFilesToWrite, commandsTargetDir);
    }
    if (skillsChanged) applyProcedureFiles(skillPlan, skillSelections, backupParent, path => output(`Procedure skill backup: ${path}`));
  }
  catch (err) {
    // Check if any command files or config actually changed
    const configMatchesOriginal = (existsSync(target) ? readFileSync(target, 'utf8') : undefined) === original;
    const commandFilesUnchanged = commandFilesToWrite.every(f => {
      const exists = existsSync(f.targetPath);
      if (f.status === 'new') return !exists;
      if (f.status === 'differs' || f.status === 'outdated') return exists && readFileSync(f.targetPath, 'utf8') === f.currentContent;
      return true;
    });

    const skillFilesUnchanged = skillPlan.every(f => {
      const exists = existsSync(f.path);
      const current = exists ? readFileSync(f.path) : undefined;
      return f.status === 'current' ? current?.equals(f.content) : current === undefined ? f.current === undefined : f.current?.equals(current);
    });
    const skillFailureMayHaveBackupOrWrites = err instanceof Error && err.message.includes('Procedure skill deployment may be partial');
    if (configMatchesOriginal && commandFilesUnchanged && skillFilesUnchanged && !skillFailureMayHaveBackupOrWrites && (!runtimeDeployment || isPreflightRuntimeUnchanged(runtimeDeployment, runtimeWriteStarted))) {
      recoverFailedSuccessor(pending, original);
    } else {
      errorOutput(formatPartialRuntimeRecoveryMessage('Configuration, command, or preflight runtime', preflightRuntime.folder, receiptPath));
    }
    throw err;
  }
  const finalText = existsSync(target) ? readFileSync(target, 'utf8') : updated;
  try { (deps.finalize ?? finalizeSuccessor)(pending, updated); }
  catch (err) { errorOutput(`Configuration saved but receipt finalization failed; pending evidence retained at ${receiptPath}. Resolve recovery before any further update or restore.`); throw err; }
  if (configChanged) output(`Configuration written (runtime not yet verified): ${target}`);
  if (commandFilesToWrite.length > 0) output(`Workflow commands deployed: ${commandsTargetDir}`);
  if (runtimeChanged) output(`Preflight runtime written: ${preflightRuntime.folder}`);
  if (skillsChanged) output('Reusable procedure skills deployed.');
  if (backup) output(`Backup: ${backup}`);
  output(`Private uninstall receipt retained at ${receiptPath}`);
  if (exclude) finishGitExclude(exclude, output, errorOutput);
  if (canonicalHook && !finishCanonicalHook(canonicalHook, output, errorOutput)) return 1;
  const directory = project ?? cwd;
  try {
    const saved = parseConfiguration(finalText, target);
    const savedAgents = saved.agents as Record<string, Record<string, unknown>>;
    const intended = Object.fromEntries(nativeRoles.map(role => {
      const actual = modelReference(savedAgents[role]?.model);
      if (!actual) throw new Error(`Saved model assignment for ${role} is invalid.`);
      return [role, { ...definitions[role], model: actual }];
    }));
    const report = await (deps.verify ?? verifyRuntime)({ directory, ...(options.opencode ? { executable: options.opencode } : {}) }, intended);
    (deps.printReport ?? printReport)(report);
    if (!report.ok) return 1;
  } catch (err) {
    // The install is already committed, so an inconclusive post-save check warns
    // rather than failing the command (#143); harness:doctor still exits 2.
    if (err instanceof DiagnosticError) errorOutput(err.message);
    errorOutput('Configuration saved, but runtime verification is inconclusive. Run npm run harness:doctor; check CLI path/service. No rollback or model substitution was performed.');
  }
  output('Existing session models are unchanged; explicitly verify the assigned Lead model/variant in the new session.');
  output('Model access, MCP authentication, project commands, and approval behavior have NOT been runtime-validated.');
  return 0;
}
