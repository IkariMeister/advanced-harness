import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'yaml';
import type { HarnessVersionStamp, V2Receipt } from './receipt-lineage.ts';
import { isRestoredReceipt, profileOfReceipt, type ReceiptProfile } from './receipt-lineage.ts';
import {
  askCustomModuleList,
  assertRemovedModuleFilesMatch,
  defaultModuleSelection,
  diffModuleSelections,
  formatProfileSummary,
  hasModule,
  planRemovedModuleFiles,
  type InstallModuleSelection,
} from './install-modules.ts';
import { compileClaudeSoloBlock, soloEnforcedLines, soloInstructionOnlyLines } from './solo-profile.ts';
import { settingsStateText, type ClaudeSettingsOwnership } from './claude-settings-ownership.ts';
import { formatVersionStamp } from './harness-version.ts';
import { assertSafeFilesystemPath } from './installation-receipt.ts';
import { finishGitExclude, previewGitExclude } from './git-exclude.ts';
import { finishCanonicalHook, previewCanonicalHookRemoval, promptCanonicalHook } from './canonical-git-hook.ts';
import {
  createSuccessorReceipt,
  discoverReceiptChain,
  finalizeSuccessor,
  isLineageReceipt,
  recoverFailedSuccessor,
  revalidatePendingSuccessor,
  writePendingSuccessor,
  type ManagedFileEvidence,
  type ReceiptSnapshot,
} from './receipt-lineage.ts';
import {
  claudeMcpServerOfToolEntry,
  claudeMcpServersFromTools,
  claudeMcpToolEntry,
  emptyClaudeMcpSelection,
  normalizeClaudeMcpServers,
  validateClaudeMcpAllowRule,
  type ClaudeMcpSelection,
} from './claude-mcp.ts';
import { saveInstallation, type Ask } from './native-installer.ts';
import { nativeRoles, type NativeRole } from './native-role-types.ts';
import { discoverProcedureSkills, planProcedureDeployment, procedureManagedEvidence, applyProcedureFiles, preflightProcedureFiles, assertNoForeignManagedFileClaims, type ProcedureFilePlan } from './procedure-deployment.ts';
import { loadRoleDefinitions } from './role-definitions.ts';
import {
  applyPreflightRuntimeDeployment,
  confirmPreflightRuntimeUpdate,
  diagnosePreflightRuntime,
  formatPartialRuntimeRecoveryMessage,
  isPreflightRuntimeUnchanged,
  planPreflightRuntimeDeployment,
  preflightPreflightRuntimeDeployment,
  preparePreflightRuntime,
  resolvePreflightCommand,
  type PreflightRuntime,
  type PreflightRuntimeDeployment,
  type PreflightRuntimeReport,
} from './preflight-runtime-install.ts';
import { loadWorkflowCommands, profileCommandIds, workflowCommandIds } from './workflow-commands.ts';
import {
  claudeAdvisories,
  claudeChildRoles,
  claudeDisclosures,
  claudeMarkers,
  claudeSoloMarkers,
  claudeModelAliases,
  claudePresetModels,
  isClaudeModelValue,
  claudeSettingsAsk,
  claudeSettingsDeny,
  compileClaudeCommandFile,
  compileClaudeLeadBlock,
  compileClaudeSubagentFile,
  extractClaudeLeadBlock,
  mappingsFor,
  mergeClaudeMemory,
  mergeClaudeSettingsWithOwnership,
  type ClaudeRoleMapping,
  type SettingsMerge,
  type SettingsPrior,
} from './claude-code-compiler.ts';

export interface ClaudeCodeInstallOptions {
  scope: 'project' | 'global';
  project?: string | undefined;
  home?: string | undefined;
  recoveryDirectory?: string | undefined;
  agentsDirectory?: string | undefined;
  commandsDirectory?: string | undefined;
  skillsDirectory?: string | undefined;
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
  /**
   * Installation profile (#281, ADR-0021). Omitted means the recorded profile, else 8-role. A differing profile on an existing
   * install stops before any write: switching is not supported yet.
   */
  profile?: ReceiptProfile | undefined;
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

export interface ClaudeCodeDoctorOptions {
  project?: string | undefined;
  home?: string | undefined;
  agentsDirectory?: string | undefined;
  commandsDirectory?: string | undefined;
  /** Recovery receipt directory; the installed MCP selection is read from its active receipt first (#279). */
  recoveryDirectory?: string | undefined;
}

export interface ClaudeCodeDoctorResult {
  ok: boolean;
  issues: string[];
  /** Non-blocking findings (for example External has no MCP prefix). They never make ok false. */
  warnings: string[];
  notes: string[];
  /** The profile the checked install is on (#281). Undefined when the harness is not installed. */
  profile?: ReceiptProfile | undefined;
}

export interface ClaudeCodeDeploymentItem {
  relativePath: string;
  absolutePath: string;
  content: string;
  currentContent: string | undefined;
  status: 'new' | 'current' | 'outdated' | 'customized';
  kind: 'rules' | 'commands' | 'config' | 'instructions';
  merged: boolean;
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const canonical = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
const readIfExists = (path: string): string | undefined => existsSync(path) ? readFileSync(path, 'utf8') : undefined;
const deployStatusLabel = (status: ClaudeCodeDeploymentItem['status']): string => status === 'new'
  ? 'new'
  : status === 'current'
  ? 'current (up to date)'
  : status === 'outdated'
  ? 'update'
  : 'customized/unowned';
/** The External MCP and allow-rule summary lines (#292); the labels say whether the values are requested or applied. */
const claudeMcpSummaryLines = (selection: ClaudeMcpSelection, labels: { external: string; allow: string }): [string, string] => [
  `${labels.external}: ${selection.servers.length ? selection.servers.map(claudeMcpToolEntry).join(', ') : 'none (no MCP server selected)'}`,
  `${labels.allow}: ${selection.allow.length ? selection.allow.join(', ') : 'none'}`,
];

/**
 * Where the harness files live. Project scope uses <project>/CLAUDE.md and <project>/.claude;
 * global scope uses the Claude Code user directory ~/.claude (read by the CLI and Desktop).
 */
export interface ClaudeTarget {
  scope: 'project' | 'global';
  /** Directory holding CLAUDE.md. */
  memoryDirectory: string;
  /** Directory holding agents/, commands/ and settings.json. */
  claudeDirectory: string;
  /** Display prefix for paths inside claudeDirectory. */
  label: string;
}

export function claudeTarget(scope: 'project' | 'global', root: string): ClaudeTarget {
  return scope === 'global'
    ? { scope, memoryDirectory: join(root, '.claude'), claudeDirectory: join(root, '.claude'), label: '~/.claude/' }
    : { scope, memoryDirectory: root, claudeDirectory: join(root, '.claude'), label: '.claude/' };
}

const asTarget = (target: string | ClaudeTarget) => typeof target === 'string' ? claudeTarget('project', target) : target;
const memoryLabel = (target: ClaudeTarget) => target.scope === 'global' ? '~/.claude/CLAUDE.md' : 'CLAUDE.md';

const defaultAgentsDirectory = () => fileURLToPath(new URL('../agents/', import.meta.url));
const defaultCommandsDirectory = () => fileURLToPath(new URL('../commands/', import.meta.url));

/** Valid models in installed role files; a missing or invalid value falls back to the preset. */
export function installedClaudeModels(target: string | ClaudeTarget): Record<NativeRole, string> {
  const { claudeDirectory } = asTarget(target);
  const models = claudePresetModels();
  for (const role of nativeRoles) {
    const text = readIfExists(join(claudeDirectory, 'agents', `${role}.md`));
    const model = text === undefined ? undefined : frontmatterOf(text)?.model;
    if (isClaudeModelValue(model)) models[role] = model;
  }
  return models;
}

/**
 * Asks for an explicit model per role. Enter keeps the shown default (installed, else preset).
 * Only syntax is checked: no catalog exists to establish availability or entitlement.
 */
export async function askClaudeModels(defaults: Record<NativeRole, string>, ask: Ask, output: (message: string) => void): Promise<Record<NativeRole, string>> {
  output('\nClaude Code role models. Claude Code exposes no model catalog to this harness: discovery is unsupported and availability is unverified.');
  claudeModelAliases.forEach((alias, index) => output(`  ${index + 1}. ${alias}${alias === 'inherit' ? ' (use the main session model)' : ''}`));
  output('Enter a listed number, an alias, or a full model ID (written as typed, not checked). Enter keeps the shown model.');
  const models = {} as Record<NativeRole, string>;
  for (const role of nativeRoles) {
    for (let attempt = 1; !models[role]; attempt++) {
      const answer = (await ask(`${role}: Claude Code model (number, alias, or full model ID)`, defaults[role])).trim() || defaults[role];
      const model = /^\d+$/.test(answer) ? claudeModelAliases[Number(answer) - 1] : answer;
      if (isClaudeModelValue(model)) {
        models[role] = model;
        if (!(claudeModelAliases as readonly string[]).includes(model)) output(`  ${role}: ${model} is not a documented alias; it is written as typed and its availability is unverified.`);
      } else if (attempt >= 3) {
        throw new Error(`Claude Code model for ${role} remained invalid after 3 attempts. No files were changed.`);
      } else {
        output(`Enter a listed number, an alias, or a model ID without spaces for ${role}; nothing is substituted.`);
      }
    }
  }
  return models;
}

/**
 * The MCP selection in force: the active receipt's claudeMcp first (version 3), then External's installed
 * mcp__<server>__* tools and typed allow rules for installs from before #279 (no receipt field).
 * The fallback keeps only what the shared validator accepts, with duplicates removed, so the result always
 * validates; entries that are dropped here are reported by doctor as warnings.
 */
export function installedClaudeMcp(target: ClaudeTarget, head?: ReceiptSnapshot['head']): ClaudeMcpSelection {
  if (head && isLineageReceipt(head.receipt) && head.receipt.claudeMcp) return structuredClone(head.receipt.claudeMcp);
  const external = readIfExists(join(target.claudeDirectory, 'agents', 'external.md'));
  const tools = external === undefined ? [] : listOf(frontmatterOf(external)?.tools);
  const servers = claudeMcpServersFromTools(tools);
  const settings = readIfExists(join(target.claudeDirectory, 'settings.json'));
  const allow: string[] = [];
  if (servers.length && settings !== undefined) {
    try {
      const parsed = JSON.parse(settings) as { permissions?: { allow?: unknown } } | null;
      const rules = Array.isArray(parsed?.permissions?.allow) ? parsed!.permissions!.allow as unknown[] : [];
      for (const rule of rules) {
        if (typeof rule !== 'string') continue;
        let accepted: string;
        try { accepted = validateClaudeMcpAllowRule(rule, servers); } catch { continue; }
        if (!allow.includes(accepted)) allow.push(accepted);
      }
    } catch { allow.length = 0; }
  }
  return { servers, allow };
}

/** Text of a recorded settings state; a digest-only record cannot prove ownership, so the install stops before writing. */
function recordedSettingsText(state: { absent?: true; content?: string; contentBase64?: string; digest?: string }): string | undefined {
  if (state.absent === true) return undefined;
  const text = settingsStateText(state);
  if (text === undefined) throw new Error('Recorded .claude/settings.json content is digest-only; its harness entries cannot be attributed. No files were changed.');
  return text;
}

/**
 * The settings evidence the merge starts from (#295, ADR-016). A head that records claudeSettings is used as-is.
 * A head without the field migrates from the first lineage receipt (its settings before and after). With no
 * settings evidence the current file is the baseline and nothing is claimed.
 */
export function claudeSettingsPriorFor(snapshot: ReceiptSnapshot, settingsPath: string): SettingsPrior {
  const head = snapshot.head;
  if (!head || !isLineageReceipt(head.receipt)) return { kind: 'fresh' };
  const settingsEntry = (receipt: V2Receipt) => receipt.managedFiles?.find(m => m.kind === 'config' && canonical(m.path) === canonical(settingsPath));
  const headEntry = settingsEntry(head.receipt);
  if (!headEntry) return { kind: 'fresh' };
  // An uninstall restored settings.json and recorded it (#295, ADR-016): the next install starts from the current file.
  if (head.receipt.claudeSettingsRestored) return { kind: 'fresh' };
  if (head.receipt.claudeSettings) {
    return { kind: 'receipt', baseline: recordedSettingsText(headEntry.before), ownership: head.receipt.claudeSettings };
  }
  // Migration uses the earliest receipt since the last restore that has a settings entry (F5). The walk stops at a
  // restored receipt, so entries from before an uninstall never become the baseline of a later install.
  let earliest: ManagedFileEvidence | undefined;
  let cursor: ReceiptSnapshot['head'] = head;
  while (cursor && isLineageReceipt(cursor.receipt) && !cursor.receipt.claudeSettingsRestored) {
    const entry = settingsEntry(cursor.receipt);
    if (entry) earliest = entry;
    const predecessorFile: string | undefined = cursor.receipt.predecessor?.file;
    cursor = predecessorFile === undefined ? undefined : snapshot.entries.find(candidate => candidate.file === predecessorFile);
  }
  if (!earliest) return { kind: 'fresh' };
  // The head's recorded MCP allow rules were written by the harness, so they are attributed when not in the baseline (F4).
  return { kind: 'migrate', baseline: recordedSettingsText(earliest.before), firstInstalled: recordedSettingsText(earliest.after), mcpAllow: [...(head.receipt.claudeMcp?.allow ?? [])] };
}

/**
 * Asks for the External MCP server prefixes and read-only allow rules (#279). Nothing is discovered or guessed.
 * Enter keeps the shown selection (none when there is none); "-" or "none" clears it. Three invalid attempts fail.
 */
export async function askClaudeMcp(installed: ClaudeMcpSelection, ask: Ask, output: (message: string) => void): Promise<ClaudeMcpSelection> {
  output('\nExternal MCP servers (Claude Code). Nothing is discovered: type the server names you configured in Claude Code.');
  output('Accepted forms: name, mcp__name__, or mcp__name (normalized to mcp__<name>__*). Enter keeps the shown value; "-" or "none" clears it.');
  const readList = async (question: string, shown: string): Promise<string[] | 'none'> => {
    const raw = (await ask(question, shown)).trim() || shown;
    if (raw === '-' || raw.toLowerCase() === 'none') return 'none';
    return raw.split(',').map(item => item.trim());
  };
  let servers: string[] = [];
  for (let attempt = 1; ; attempt++) {
    const answer = await readList('External MCP server names (comma-separated)', installed.servers.length ? installed.servers.join(', ') : 'none');
    if (answer === 'none') { servers = []; break; }
    try { servers = normalizeClaudeMcpServers(answer); break; }
    catch (err) {
      if (attempt >= 3) throw new Error(`External MCP server selection remained invalid after 3 attempts (${err instanceof Error ? err.message : String(err)}). No files were changed.`);
      output(`  ${err instanceof Error ? err.message : String(err)} Try again.`);
    }
  }
  if (!servers.length) {
    output('No MCP server selected for External; External has no MCP tools and no MCP allow rules are written.');
    return { servers: [], allow: [] };
  }
  // Printed before the allow-rule prompt so the human types rules against the normalized names.
  output(`Selected MCP servers (normalized): ${servers.join(', ')}. Each allow rule must name one of these as mcp__<server>__<tool>.`);
  const retained = installed.allow.filter(rule => { try { validateClaudeMcpAllowRule(rule, servers); return true; } catch { return false; } });
  if (retained.length !== installed.allow.length) output('Previous MCP allow rules for servers no longer selected were dropped.');
  let allow: string[] = [];
  for (let attempt = 1; ; attempt++) {
    const answer = await readList('Read-only MCP allow rules (comma-separated mcp__<server>__<exact tool or prefix*>)', retained.length ? retained.join(', ') : 'none');
    if (answer === 'none') { allow = []; break; }
    try {
      const canonical = answer.map(rule => validateClaudeMcpAllowRule(rule, servers));
      if (new Set(canonical).size !== canonical.length) throw new Error('Duplicate MCP allow rule. Enter each rule once.');
      allow = canonical;
      break;
    } catch (err) {
      if (attempt >= 3) throw new Error(`MCP allow rules remained invalid after 3 attempts (${err instanceof Error ? err.message : String(err)}). No files were changed.`);
      output(`  ${err instanceof Error ? err.message : String(err)} Try again.`);
    }
  }
  if (!allow.length) output('No read-only allow rules: selected MCP tools use Claude Code default prompts.');
  return { servers, allow };
}

/**
 * The installed profile of the active receipt head (#281, ADR-0021 D2). Undefined when there is no head, or when the head is a
 * restored receipt (F1): an uninstalled installation is no installed profile, so a reinstall may choose either profile.
 */
const installedProfileOfHead = (head: ReceiptSnapshot['head']): ReceiptProfile | undefined =>
  head === undefined || isRestoredReceipt(head.receipt) ? undefined : profileOfReceipt(head.receipt);

/**
 * The profile recorded by the active Claude Code receipt for this scope, or undefined when no installed profile is recorded
 * (no receipt, or a restored one). Read-only; the installer and update flows use it to keep the recorded profile.
 */
export function recordedClaudeProfile(options: { scope: 'project' | 'global'; project?: string | undefined; home: string; recoveryDirectory?: string | undefined }): ReceiptProfile | undefined {
  if (options.scope === 'project' && !options.project) return undefined;
  const target = claudeTarget(options.scope, options.scope === 'global' ? options.home : resolve(options.project!));
  const backupParent = options.recoveryDirectory ?? process.env.ADVANCED_HARNESS_RECOVERY_DIR ?? join(options.home, 'Projects', 'advanced-harness-backups');
  const head = discoverReceiptChain(backupParent, join(target.claudeDirectory, 'settings.json'), 'claude-code').head;
  return installedProfileOfHead(head);
}

/** The Lead preface and the child-role preface that the compiler writes into every role file (claude-code-compiler.ts). */
const harnessPrefacePattern = /^(?:Lead for this Claude Code project\.|Generated advanced-harness subagent\.)/m;

/**
 * The agent key state of the project's .claude/settings.local.json, which Claude Code also reads (F2, F8). An unreadable or
 * unparsable file is 'unreadable' (N5): solo cannot confirm that it sets no agent key, so the caller fails closed.
 */
function localSettingsAgentKey(target: ClaudeTarget): 'none' | 'agent-key' | 'unreadable' {
  const path = join(target.claudeDirectory, 'settings.local.json');
  if (!existsSync(path)) return 'none';
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); } catch { return 'unreadable'; }
  return (parsed as Record<string, unknown> | null)?.agent !== undefined ? 'agent-key' : 'none';
}

/**
 * A global Claude Code harness install, described for a refusal message, or undefined when none is found (F2). An active receipt
 * for ~/.claude/settings.json counts; a restored (uninstalled) one does not. Without a receipt, the harness-named Lead file or a
 * harness block in ~/.claude/CLAUDE.md counts. Generic files in ~/.claude do not.
 */
export function globalClaudeHarnessInstall(home: string, recoveryDirectory: string): string | undefined {
  const global = claudeTarget('global', resolve(home));
  const settingsPath = join(global.claudeDirectory, 'settings.json');
  // N2: a pending or forked global chain cannot be read as "no install". It counts as found, so solo install refuses and doctor reports it.
  let head: ReceiptSnapshot['head'];
  try { head = discoverReceiptChain(recoveryDirectory, settingsPath, 'claude-code').head; }
  catch (err) { return `an unreadable receipt chain for ${settingsPath} in ${recoveryDirectory} (${err instanceof Error ? err.message : String(err)}); its state is unknown`; }
  if (head !== undefined && !isRestoredReceipt(head.receipt)) return `an active receipt for ${settingsPath} in ${recoveryDirectory}`;
  const lead = join(global.claudeDirectory, 'agents', 'lead.md');
  if (readIfExists(lead)?.includes('Lead for this Claude Code project.')) return lead;
  const memoryPath = join(global.memoryDirectory, 'CLAUDE.md');
  const memory = readIfExists(memoryPath);
  if (memory !== undefined && (memory.includes(claudeMarkers.start) || memory.includes(claudeSoloMarkers.start))) return `the harness block in ${memoryPath}`;
  return undefined;
}

/** Removes the agent key from settings text for planning only (the doctor compiles the expected files around a stray key). */
function settingsTextWithoutAgentKey(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || parsed.agent === undefined) return undefined;
    delete parsed.agent;
    return JSON.stringify(parsed, null, 2) + '\n';
  } catch { return undefined; }
}

export function planClaudeDeployment(
  targetOrProject: string | ClaudeTarget,
  agentsDirectory: string,
  commandsDirectory: string,
  priorManagedFiles: readonly ManagedFileEvidence[] = [],
  models: Record<NativeRole, string> = installedClaudeModels(targetOrProject),
  mcp: ClaudeMcpSelection = installedClaudeMcp(asTarget(targetOrProject)),
  /** Settings evidence for the merge (#295). Fresh claims nothing; installs pass the receipt's ownership or a migration. */
  settingsPrior: SettingsPrior = { kind: 'fresh' },
  /** The Operator preflight command substituted into role text (ADR-014 D7). Required so callers never fall back silently. */
  preflightCommand: string,
  /** Selected installation modules (BH-080 / #282). Defaults to `standard` when omitted. */
  modules?: InstallModuleSelection,
  /** Installation profile (#281, ADR-0021). Solo deploys no role agents, no Lead block, and no agent key. */
  profile: ReceiptProfile = '8-role',
  /** Planning-only settings text that replaces the file on disk (the doctor passes it without a stray agent key). */
  settingsText?: string | undefined
): { files: ClaudeCodeDeploymentItem[]; mappings: Record<NativeRole, ClaudeRoleMapping>; settingsPath: string; models: Record<NativeRole, string>; skills: ProcedureFilePlan[]; mcp: ClaudeMcpSelection; settings: SettingsMerge } {
  const target = asTarget(targetOrProject);
  const { claudeDirectory, label } = target;
  const solo = profile === 'solo';
  const roles = loadRoleDefinitions(agentsDirectory, preflightCommand, modules);
  const mappings = mappingsFor(roles, mcp);
  const workflowsEnabled = hasModule(modules, 'workflows');
  const skillsEnabled = hasModule(modules, 'skills');
  const commands = workflowsEnabled ? loadWorkflowCommands(commandsDirectory, modules) : undefined;

  const priorByPath = new Map<string, ManagedFileEvidence>();
  for (const evidence of priorManagedFiles) priorByPath.set(canonical(evidence.path), evidence);

  const raw: Array<Omit<ClaudeCodeDeploymentItem, 'currentContent' | 'status'>> = [];
  const memoryPath = join(target.memoryDirectory, 'CLAUDE.md');
  // The solo block has its own markers and never shares a file with the Lead block (ADR-0021 D3).
  const blockPair = solo ? claudeSoloMarkers : claudeMarkers;
  raw.push({
    relativePath: memoryLabel(target),
    absolutePath: memoryPath,
    content: mergeClaudeMemory(
      readIfExists(memoryPath),
      solo ? compileClaudeSoloBlock(modules, preflightCommand) : compileClaudeLeadBlock(mappings, models, target.scope),
      target.scope === 'project',
      blockPair
    ),
    kind: 'instructions',
    merged: true,
  });
  for (const role of solo ? [] : nativeRoles) {
    raw.push({
      relativePath: `${label}agents/${role}.md`,
      absolutePath: join(claudeDirectory, 'agents', `${role}.md`),
      content: compileClaudeSubagentFile(role, roles[role], mappings[role], models[role]),
      kind: 'rules',
      merged: false,
    });
  }
  if (workflowsEnabled && commands) {
    for (const id of profileCommandIds(profile)) {
      raw.push({
        relativePath: `${label}commands/${id}.md`,
        absolutePath: join(claudeDirectory, 'commands', `${id}.md`),
        content: compileClaudeCommandFile(commands[id]),
        kind: 'commands',
        merged: false,
      });
    }
  }
  const settingsPath = join(claudeDirectory, 'settings.json');
  const settingsMerge = mergeClaudeSettingsWithOwnership(settingsText ?? readIfExists(settingsPath), mcp, settingsPrior, profile);
  raw.push({
    relativePath: `${label}settings.json`,
    absolutePath: settingsPath,
    content: settingsMerge.text,
    kind: 'config',
    merged: true,
  });

  const files = raw.map((item): ClaudeCodeDeploymentItem => {
    assertSafeFilesystemPath(item.absolutePath, 'file');
    const currentContent = readIfExists(item.absolutePath);
    let status: ClaudeCodeDeploymentItem['status'];
    if (currentContent === undefined) {
      status = 'new';
    } else if (currentContent === item.content) {
      status = 'current';
    } else if (item.kind === 'instructions') {
      // Only the managed block is compared. A hand-edited block that the harness did not write
      // (not equal to the prior receipt's block) requires explicit overwrite confirmation.
      const existingBlock = extractClaudeLeadBlock(currentContent, blockPair);
      const compiledBlock = extractClaudeLeadBlock(item.content, blockPair);
      const prior = priorByPath.get(canonical(item.absolutePath));
      const priorText = prior && !('absent' in prior.after) && typeof prior.after.content === 'string' ? prior.after.content : undefined;
      const priorBlock = priorText === undefined ? undefined : extractClaudeLeadBlock(priorText, blockPair);
      status = existingBlock !== undefined && existingBlock !== compiledBlock && existingBlock !== priorBlock ? 'customized' : 'outdated';
    } else if (item.merged) {
      // The merge already preserved unrelated user content; only the managed part changes.
      status = 'outdated';
    } else {
      const prior = priorByPath.get(canonical(item.absolutePath));
      if (prior && !('absent' in prior.after)) {
        const matchesPriorContent = prior.after.content !== undefined && currentContent === prior.after.content;
        const matchesPriorDigest = prior.after.digest !== undefined && hash(currentContent) === prior.after.digest;
        status = matchesPriorContent || matchesPriorDigest ? 'outdated' : 'customized';
      } else {
        status = 'customized';
      }
    }
    return { ...item, currentContent, status };
  });
  const skills = skillsEnabled
    ? planProcedureDeployment(discoverProcedureSkills(fileURLToPath(new URL('../skills/', import.meta.url)), 'claude-code'), target.scope === 'global' ? claudeDirectory : target.memoryDirectory, priorManagedFiles, target.scope === 'global')
    : [];
  return { files, mappings, settingsPath, models, skills, mcp, settings: settingsMerge };
}

/**
 * Evidence a reinstall may carry over from a restored head (#281 N1). The uninstall ended ownership of every file it removed or
 * restored, so its entries are stale: a later uninstall would compare them with the user's edits or restore an old before-state.
 * Only the settings entry (its ownership restarts, #295) survives, plus every preflight-runtime entry with an active digest whose
 * file exists at reinstall time (unchanged or locally modified; #281 R1). Planning then reports an unchanged file as identical or
 * outdated, and a modified file still refuses or asks. Entries for removed files are dropped.
 */
function restoredHeadManagedFiles(managedFiles: readonly ManagedFileEvidence[]): ManagedFileEvidence[] {
  const retainedRuntimeFile = (m: ManagedFileEvidence): boolean =>
    m.kind === 'preflight-runtime' && !('absent' in m.after) && m.after.digest !== undefined && existsSync(m.path);
  return managedFiles.filter(m => m.kind === 'config' || retainedRuntimeFile(m));
}

export async function installClaudeCode(options: ClaudeCodeInstallOptions): Promise<number> {
  const { scope, project, ask, output, error } = options;
  const home = options.home ?? process.env.USERPROFILE ?? process.env.HOME ?? '';
  if (scope === 'project' && !project) {
    error('Select a project directory for a project-scoped Claude Code install. No files were changed.');
    return 2;
  }
  if (scope === 'global' && !home) {
    error('Cannot locate the home directory for a global Claude Code install. No files were changed.');
    return 2;
  }
  if (options.profile === 'solo' && scope !== 'project') {
    error('Profile solo is available only at project scope (pilot, #281); global solo is deferred. No files were changed.');
    return 2;
  }
  const target = claudeTarget(scope, scope === 'global' ? home : project!);
  const agentsDir = options.agentsDirectory ?? defaultAgentsDirectory();
  const commandsDir = options.commandsDirectory ?? defaultCommandsDirectory();
  const backupParent = options.recoveryDirectory ?? process.env.ADVANCED_HARNESS_RECOVERY_DIR ?? join(home, 'Projects', 'advanced-harness-backups');
  const harnessRoot = options.harnessRoot ?? resolve(fileURLToPath(new URL('..', import.meta.url)));
  const updating = options.mode === 'update';

  output(`\nTarget Host: Claude Code\nScope: ${scope}\n${scope === 'global' ? `User directory: ${target.claudeDirectory}` : `Project: ${project}`}`);

  // ADR-014 (#265 H6): the installed runtime is stamped with the harness version. A missing stamp throws here, before any write.
  let preflightRuntime: PreflightRuntime;
  try {
    preflightRuntime = preparePreflightRuntime({
      host: 'claude-code',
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

  const snapshot = discoverReceiptChain(backupParent, join(target.claudeDirectory, 'settings.json'), 'claude-code');
  // Profile (#281, ADR-0021 D2, D7): omitted keeps the recorded profile. A differing profile stops before any prompt or write.
  const installedProfile: ReceiptProfile | undefined = installedProfileOfHead(snapshot.head);
  const profile: ReceiptProfile = options.profile ?? installedProfile ?? '8-role';
  if (installedProfile !== undefined && profile !== installedProfile) {
    error(`Profile switching not yet supported; uninstall, then install with --profile ${profile}. The installed profile is ${installedProfile}. No files were changed.`);
    return 2;
  }
  // F2 (ADR-0021): solo is project scope only. A global harness install would apply its Lead rules to this project too, and a
  // stray agent key in .claude/settings.local.json would override the solo profile. Both stop before any prompt, backup, or write.
  if (profile === 'solo') {
    const globalFound = globalClaudeHarnessInstall(home, backupParent);
    if (globalFound !== undefined) {
      error(`Profile solo is refused: a global Claude Code harness install was found (${globalFound}). Solo is project scope only, and the global Lead rules would also apply to this project. Remove the global install first with npm run harness:uninstall -- --host claude-code --scope global, then rerun. No files were changed.`);
      return 2;
    }
    const localAgent = localSettingsAgentKey(target);
    if (localAgent === 'agent-key') {
      error(`${target.label}settings.local.json already sets an agent key; the solo profile never writes one and will not change it. Remove it by hand, then rerun. No files were changed.`);
      return 2;
    }
    if (localAgent === 'unreadable') {
      error(`${target.label}settings.local.json could not be read or parsed, so the solo profile cannot confirm that it sets no agent key. Fix it by hand, then rerun. No files were changed.`);
      return 2;
    }
  }
  output(`Profile: ${formatProfileSummary(profile)}`);
  // A restored head no longer owns the files its uninstall removed (F1, N1): stale evidence is dropped, so the reinstall neither
  // claims them nor restores a stale state on a later uninstall. Settings evidence is kept; its ownership restarts below.
  const priorManagedFiles = snapshot.head && isLineageReceipt(snapshot.head.receipt) && snapshot.head.receipt.managedFiles
    ? (isRestoredReceipt(snapshot.head.receipt) ? restoredHeadManagedFiles(snapshot.head.receipt.managedFiles) : snapshot.head.receipt.managedFiles)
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
  const removalPlan = planRemovedModuleFiles(priorManagedFiles, moduleDiff.removed, {
    assertSafePath: p => { assertSafeFilesystemPath(p, 'file'); },
    exists: existsSync,
    read: p => readFileSync(p),
    sha256: buf => createHash('sha256').update(buf).digest('hex'),
  });
  // Solo has no External agent, so no MCP selection is read, asked, or written (ADR-0021 D5).
  const installedMcp = profile === 'solo' ? emptyClaudeMcpSelection() : installedClaudeMcp(target, snapshot.head);

  const settingsPath = join(target.claudeDirectory, 'settings.json');
  let settingsPrior: SettingsPrior;
  try { settingsPrior = claudeSettingsPriorFor(snapshot, settingsPath); }
  catch (err) { error(err instanceof Error ? err.message : String(err)); return 2; }

  let plan: ReturnType<typeof planClaudeDeployment>;
  try {
    // Plan once with the installed models and MCP selection so malformed targets stop before any prompt.
    plan = planClaudeDeployment(target, agentsDir, commandsDir, priorManagedFiles, undefined, installedMcp, settingsPrior, preflightRuntime.command, effectiveModules, profile);
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return 2;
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

  // Solo has no role models and no External MCP (ADR-0021 D5): those prompts are not asked.
  let models: Record<NativeRole, string> = plan.models;
  let mcpSelection: ClaudeMcpSelection = installedMcp;
  if (profile !== 'solo') {
    try {
      models = await askClaudeModels(plan.models, ask, output);
    } catch (err) {
      error(err instanceof Error && err.message.endsWith('No files were changed.') ? err.message : 'Claude Code model prompt was closed or rejected. No files were changed.');
      return 2;
    }
    try {
      mcpSelection = await askClaudeMcp(installedMcp, ask, output);
    } catch (err) {
      error(err instanceof Error && err.message.endsWith('No files were changed.') ? err.message : 'Claude Code MCP prompt was closed or rejected. No files were changed.');
      return 2;
    }
  }
  const mcpChanged = JSON.stringify(mcpSelection) !== JSON.stringify(plan.mcp);
  if (mcpChanged || nativeRoles.some(role => models[role] !== plan.models[role])) {
    try {
      plan = planClaudeDeployment(target, agentsDir, commandsDir, priorManagedFiles, models, mcpSelection, settingsPrior, preflightRuntime.command, effectiveModules, profile);
    } catch (err) {
      error(err instanceof Error ? err.message : String(err));
      return 2;
    }
  }
  if (profile !== 'solo') {
    output('\nModel assignments (availability unverified):');
    for (const role of nativeRoles) output(`  ${role}: ${models[role]}`);
  }
  const externalPath = canonical(join(target.claudeDirectory, 'agents', 'external.md'));
  // The external.md overwrite decision is still open when its file is customized and the MCP selection changes (#292).
  const mcpDecisionPending = mcpChanged && plan.files.some(f => f.status === 'customized' && canonical(f.absolutePath) === externalPath);
  const [externalMcpLine, allowRulesLine] = claudeMcpSummaryLines(mcpSelection, mcpDecisionPending
    ? { external: 'External MCP (requested; depends on the external.md overwrite decision)', allow: 'MCP allow rules (requested)' }
    : { external: 'External MCP (normalized)', allow: 'MCP allow rules (permissions.allow)' });
  if (profile !== 'solo') {
    output(`\n${externalMcpLine}`);
    output(allowRulesLine);
  }

  if (scope === 'project' && !existsSync(join(project!, 'AGENTS.md'))) {
    output('Warning: AGENTS.md was not found in this project. The @AGENTS.md reference in CLAUDE.md will add nothing until it exists.');
  }

  const selectedFilesToWrite: ClaudeCodeDeploymentItem[] = [];
  const selectedSkills = new Set<string>();
  let externalKept = false;
  output('\nFiles to deploy:');
  for (const f of plan.files) {
    output(`  ${f.relativePath} (${deployStatusLabel(f.status)})`);

    if (f.status === 'new' || f.status === 'outdated') {
      selectedFilesToWrite.push(f);
    } else if (f.status === 'customized') {
      const answer = (await ask(`Overwrite customized/unowned file ${f.relativePath}? (yes/no)`, 'no')).trim().toLowerCase();
      if (answer === 'yes' || answer === 'y') {
        selectedFilesToWrite.push(f);
      } else {
        output(`  Preserving customized file: ${f.relativePath}${f.kind === 'rules' ? '; the model entered for it was not applied' : ''}`);
        if (canonical(f.absolutePath) === externalPath && mcpChanged) {
          externalKept = true;
          output('  MCP selection was not applied because external.md was kept: settings.json, CLAUDE.md, and the receipt keep the previously installed MCP selection.');
        }
      }
    }
  }
  if (externalKept) {
    // External's tools live in the kept file, so the new selection must not reach any other file or the receipt.
    mcpSelection = installedMcp;
    plan = planClaudeDeployment(target, agentsDir, commandsDir, priorManagedFiles, models, installedMcp, settingsPrior, preflightRuntime.command, effectiveModules, profile);
    const acceptedCustomized = new Set(selectedFilesToWrite.filter(f => f.status === 'customized').map(f => canonical(f.absolutePath)));
    selectedFilesToWrite.length = 0;
    for (const f of plan.files) {
      if (f.status === 'new' || f.status === 'outdated' || (f.status === 'customized' && acceptedCustomized.has(canonical(f.absolutePath)))) selectedFilesToWrite.push(f);
    }
  }
  if (mcpDecisionPending) {
    // The early lines were labelled requested; show what is applied now that the external.md decision is made (#292).
    const [appliedMcpLine, appliedAllowLine] = claudeMcpSummaryLines(mcpSelection, {
      external: 'External MCP applied (normalized)',
      allow: 'MCP allow rules applied (permissions.allow)',
    });
    output(`\n${appliedMcpLine}`);
    output(appliedAllowLine);
    if (externalKept) {
      output('\nFiles to deploy (revised after keeping external.md):');
      for (const f of plan.files) output(`  ${f.relativePath} (${deployStatusLabel(f.status)})`);
    }
  }
  output('\nReusable procedure skills:');
  for (const f of plan.skills) {
    output(`  ${f.path}: ${f.status}${f.status === 'customized' ? ' (preserved unless explicitly replaced)' : ''}`);
    if (f.status === 'new' || f.status === 'outdated') selectedSkills.add(canonical(f.path));
    else if (f.status === 'customized' && /^(yes|y)$/i.test((await ask(`Overwrite customized/unowned procedure skill ${f.path}? (yes/no)`, 'no')).trim())) selectedSkills.add(canonical(f.path));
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

  const targetInitial = readIfExists(plan.settingsPath);
  const targetFinal = plan.files.find(f => f.absolutePath === plan.settingsPath)?.content ?? (targetInitial ?? '');
  const configChanged = targetFinal !== (targetInitial ?? '');
  // A receipt that still needs its settings ownership recorded (migration, or a reinstall after a restore) is a change, so
  // the record is written after confirmation even when the file already matches (#295 F7).
  const ownershipRecordNeeded = settingsPrior.kind === 'migrate'
    || (snapshot.head !== undefined && isLineageReceipt(snapshot.head.receipt) && snapshot.head.receipt.claudeSettingsRestored === true);
  // A user-level install has no project whose Git exclude could hold harness scratch state.
  // Retry git exclude / hook retirement whenever `git` is disabled so prior drift/failure is cleaned up on the next update (P4).
  const exclude = scope === 'project' && gitModuleEnabled
    ? previewGitExclude(project, 'claude-code', output)
    : (scope === 'project' ? previewGitExclude(project, 'claude-code', output, { remove: true }) : undefined);
  const canonicalHook = scope === 'project' && gitModuleEnabled
    ? await promptCanonicalHook(project, 'claude-code', ask, output)
    : (scope === 'project' ? previewCanonicalHookRemoval(project, 'claude-code', output) : undefined);
  const filesChanged = selectedFilesToWrite.length > 0 || configChanged || selectedSkills.size > 0 || runtimeChanged || ownershipRecordNeeded || removalPlan.toRemove.length > 0 || selectionChanged;
  if (!filesChanged && exclude?.status !== 'change' && canonicalHook?.status !== 'change' && !options.hasPendingSharedLocations && !deferredSharedPending) {
    output('No selected file needs changes; no files, backups, or receipts were modified.');
    return 0;
  }

  if (profile === 'solo') {
    output('Solo profile: settings.json and CLAUDE.md are merged; unrelated content is preserved. Enforced for the session:');
    for (const line of soloEnforcedLines) output(`  - ${line}`);
  } else {
    output('Settings and CLAUDE.md are merged: unrelated content is preserved. Unsupported mappings are withheld, not approximated:');
    for (const line of claudeDisclosures(plan.mappings)) output(`  - ${line}`);
  }
  const advisories = profile === 'solo' ? [...soloInstructionOnlyLines] : claudeAdvisories(plan.mappings);
  if (advisories.length) {
    output('Advisory on Claude Code (instruction only, not enforced):');
    for (const line of advisories) output(`  - ${line}`);
  }
  if (scope === 'project' && profile !== 'solo') {
    output('Note (project scope): generated .claude/agents/ files embed an absolute path under your home directory for the installed preflight runtime, which is machine-specific if committed for teammates or CI (ADR-014).');
  }
  if (scope === 'global') {
    output('Global scope writes your Claude Code user settings (CLI and Desktop): Lead becomes the default agent in every');
    output("session unless a project's .claude/settings.json selects another, and the deny/ask rules apply everywhere.");
    output("~/.claude/CLAUDE.md cannot import a project AGENTS.md; Lead is told to read the current project's AGENTS.md instead.");
    output('Global MCP allow rules (permissions.allow) and deny/ask rules written to ~/.claude/settings.json apply to every Claude Code session on this machine, not only harness roles.');
    output('Reversal: choose none for MCP to remove the harness MCP rules. Uninstall removes only the settings.json entries the harness added and keeps your other edits.');
  }
  // Owned settings entries this change retires are listed before the final confirmation (#295); nothing is written on No.
  for (const entry of plan.settings.retired) output(`Retired harness settings entry (removed on confirm): ${entry}`);
  for (const entry of plan.settings.tidied) output(`Tidied settings.json allow rule (repeated or padded copies replaced by one clean copy on confirm): ${entry}`);
  for (const entry of plan.settings.notAttributed) output(`settings.json: not attributed; kept: ${entry}`);

  if (removalPlan.toRemove.length > 0 || removalPlan.keptCustomized.length > 0) {
    output('\nModule removal preview:');
    for (const item of removalPlan.toRemove) output(`  - remove owned file (${item.kind}): ${item.path}`);
    for (const kept of removalPlan.keptCustomized) output(`  = keep customized/modified file: ${kept}`);
  }
  if (options.harnessVersion) output(`Harness version: ${formatVersionStamp(options.harnessVersion)}`);
  // Enter does not apply a default here: only an explicit yes writes files.
  const confirm = (await ask('Type yes to install the Claude Code harness configuration listed above (yes/no)', 'no')).trim().toLowerCase();
  if (confirm !== 'yes' && confirm !== 'y') {
    output('Installation canceled by user. No files written.');
    return 1;
  }
  options.onBeforeApply?.();
  if (!filesChanged) {
    output('Harness files already match; no files, backups, or receipts were modified.');
    finishGitExclude(exclude, output, error);
    if (!finishCanonicalHook(canonicalHook, output, error)) return 1;
    if (options.onConfirmed?.() === false) return 1;
    return 0;
  }

  assertNoForeignManagedFileClaims(backupParent, 'claude-code', [...selectedSkills]);
  for (const f of plan.files) assertSafeFilesystemPath(f.absolutePath, 'file');
  const preflight = () => {
    for (const f of plan.files) {
      const currentOnDisk = readIfExists(f.absolutePath);
      if (currentOnDisk !== f.currentContent) {
        throw new Error(`Configuration or artifact changed while confirmation was open: ${f.relativePath}. Rerun the installer; nothing was overwritten.`);
      }
    }
  };
  preflight();
  preflightProcedureFiles(plan.skills.filter(file => selectedSkills.has(canonical(file.path))));

  const newManagedEvidence: ManagedFileEvidence[] = selectedFilesToWrite.map(f => ({
    path: f.absolutePath,
    kind: f.kind,
    before: f.currentContent === undefined
      ? { absent: true }
      : { content: f.currentContent, digest: hash(f.currentContent) },
    after: { content: f.content, digest: hash(f.content) },
  }));

  const combinedManagedFiles = structuredClone(priorManagedFiles);
  for (const ev of procedureManagedEvidence(plan.skills, selectedSkills)) {
    const existing = combinedManagedFiles.find(m => canonical(m.path) === canonical(ev.path));
    if (existing) existing.after = structuredClone(ev.after); else combinedManagedFiles.push(ev);
  }
  for (const ev of newManagedEvidence) {
    const existing = combinedManagedFiles.find(m => canonical(m.path) === canonical(ev.path));
    if (existing) {
      existing.after = structuredClone(ev.after);
    } else {
      combinedManagedFiles.push(ev);
    }
  }
  // Runtime entries keep the earliest before-state; only the latest after-state changes (ADR-014 D3).
  if (preflightEnabled) {
    for (const ev of runtimeDeployment.evidence) {
      const existing = combinedManagedFiles.find(m => canonical(m.path) === canonical(ev.path));
      if (existing) existing.after = structuredClone(ev.after); else combinedManagedFiles.push(structuredClone(ev));
    }
  }

  // The settings entry always records the installed text, even when the file is already current (#295): owned entries
  // must be present in the recorded after state for the receipt to validate.
  const settingsEvidence = combinedManagedFiles.find(m => m.kind === 'config' && canonical(m.path) === canonical(settingsPath));
  // After a restore, a reinstall starts settings ownership from the current file, so its before state is that file (#295, ADR-016).
  // Other managed files keep their earliest before state.
  if (settingsEvidence && snapshot.head && isLineageReceipt(snapshot.head.receipt) && snapshot.head.receipt.claudeSettingsRestored) {
    settingsEvidence.before = targetInitial === undefined ? { absent: true } : { content: targetInitial, digest: hash(targetInitial) };
  }
  if (settingsEvidence) settingsEvidence.after = { content: targetFinal, digest: hash(targetFinal) };
  const claudeSettings: ClaudeSettingsOwnership | undefined = settingsEvidence ? plan.settings.ownership : undefined;

  for (const ev of removalPlan.toRemove) {
    const existing = combinedManagedFiles.find(m => canonical(m.path) === canonical(ev.path));
    if (existing) existing.after = { absent: true };
  }
  const successor = createSuccessorReceipt(
    snapshot,
    targetInitial,
    targetFinal,
    {},
    options.harnessVersion,
    { host: 'claude-code', managedFiles: combinedManagedFiles, claudeMcp: mcpSelection, modules: effectiveModules, profile, ...(claudeSettings ? { claudeSettings } : {}) }
  );
  const pending = writePendingSuccessor(snapshot, successor);
  const receiptPath = pending.path;
  let runtimeWriteStarted = false;
  let runtimeWrittenCount = 0;
  let moduleRemovalStarted = false;

  try {
    revalidatePendingSuccessor(pending);
    assertNoForeignManagedFileClaims(backupParent, 'claude-code', [...selectedSkills]);
    preflight();
    preflightProcedureFiles(plan.skills.filter(file => selectedSkills.has(canonical(file.path))));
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
    const runtimeFilesUnchanged = isPreflightRuntimeUnchanged(runtimeDeployment, runtimeWriteStarted);
    const allUnchanged = runtimeFilesUnchanged && !moduleRemovalStarted && plan.files.every(f => readIfExists(f.absolutePath) === f.currentContent || !selectedFilesToWrite.includes(f)) && plan.skills.every(file => {
      const now = existsSync(file.path) ? readFileSync(file.path) : undefined;
      return !selectedSkills.has(canonical(file.path)) || (now === undefined ? file.current === undefined : file.current !== undefined && now.equals(file.current));
    });
    if (allUnchanged && !(err instanceof Error && err.message.includes('Procedure skill deployment may be partial'))) {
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

  output('\nClaude Code harness deployment complete (runtime not verified).');
  if (selectedSkills.size) output('Reusable procedure skills deployed.');
  if (profile === 'solo') {
    output(`• ${memoryLabel(target)} solo block and ${target.label}settings.json (deny rules; no agent key; gh pr merge denied) are configured.`);
    output('• Subagents: none (solo profile: 1 session agent, 0 child roles); no role files or Lead block are written.');
    if (hasModule(effectiveModules, 'workflows')) output(`• Workflow commands: ${profileCommandIds(profile).join(', ')} in ${target.label}commands.`);
    output('Enforced for the session on Claude Code:');
    for (const line of soloEnforcedLines) output(`  - ${line}`);
  } else {
    output(`• ${memoryLabel(target)} Lead block and ${target.label}settings.json (agent: lead, gh pr merge denied) are configured.`);
    output(`• Subagents: ${claudeChildRoles.join(', ')} plus lead in ${target.label}agents.`);
    output(`• Workflow commands: ${workflowCommandIds.join(', ')} in ${target.label}commands.`);
    output(`• External MCP: ${mcpSelection.servers.length ? mcpSelection.servers.map(claudeMcpToolEntry).join(', ') : 'none selected'}; read-only allow rules: ${mcpSelection.allow.length ? mcpSelection.allow.join(', ') : 'none'}. Every other role denies mcp__*.`);
    output('Withheld or unsupported on Claude Code:');
    for (const line of claudeDisclosures(plan.mappings)) output(`  - ${line}`);
  }
  if (advisories.length) {
    output('Advisory on Claude Code (instruction only, not enforced):');
    for (const line of advisories) output(`  - ${line}`);
  }
  output(`Verify in a NEW Claude Code session with /agents and by running npm run harness:doctor -- --host claude-code${scope === 'global' ? ' from a directory without a project-level install' : ''}.\n`);
  return 0;
}

function frontmatterOf(text: string): Record<string, unknown> | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!match) return undefined;
  const document = parseDocument(match[1]!);
  if (document.errors.length) return undefined;
  const value: unknown = document.toJSON();
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function listOf(value: unknown): string[] {
  return typeof value === 'string' ? value.split(/,(?![^(]*\))/).map(item => item.trim()).filter(Boolean) : [];
}

export async function diagnoseClaudeCode(options: ClaudeCodeDoctorOptions): Promise<ClaudeCodeDoctorResult> {
  const issues: string[] = [];
  const notes: string[] = [];
  const warnings: string[] = [];
  const project = options.project ? resolve(options.project) : undefined;
  const markers = ['CLAUDE.md', join('.claude', 'settings.json'), join('.claude', 'agents', 'lead.md')];
  // A plain CLAUDE.md or settings.json is common without the harness, so only harness-owned markers
  // (Lead agent file or Lead block) decide between a project and a global install.
  const hasHarnessMarker = (target: ClaudeTarget) => existsSync(join(target.claudeDirectory, 'agents', 'lead.md'))
    || (readIfExists(join(target.memoryDirectory, 'CLAUDE.md'))?.includes(claudeMarkers.start) ?? false)
    || (readIfExists(join(target.memoryDirectory, 'CLAUDE.md'))?.includes(claudeSoloMarkers.start) ?? false);
  const projectHarness = project !== undefined && hasHarnessMarker(claudeTarget('project', project));
  const global = options.home ? claudeTarget('global', resolve(options.home)) : undefined;
  // Receipts (F1, F5): a restored head is an uninstalled install and counts as none; an active project receipt is a project install.
  const recoveryDirectory = options.recoveryDirectory ?? process.env.ADVANCED_HARNESS_RECOVERY_DIR ?? join(options.home ?? homedir(), 'Projects', 'advanced-harness-backups');
  let receiptError: string | undefined;
  const headOf = (target: ClaudeTarget): ReceiptSnapshot['head'] => {
    try {
      return discoverReceiptChain(recoveryDirectory, join(target.claudeDirectory, 'settings.json'), 'claude-code').head;
    } catch (err) {
      receiptError ??= err instanceof Error ? err.message : String(err);
      return undefined;
    }
  };
  const projectTarget = project !== undefined ? claudeTarget('project', project) : undefined;
  const projectHead = projectTarget ? headOf(projectTarget) : undefined;
  const projectReceiptActive = projectHead !== undefined && !isRestoredReceipt(projectHead.receipt);
  const globalHead = global ? headOf(global) : undefined;
  const globalReceiptActive = globalHead !== undefined && !isRestoredReceipt(globalHead.receipt);
  const globalInstalled = global !== undefined && (hasHarnessMarker(global) || globalReceiptActive);
  // Without a global install, generic project files still get a detailed (incomplete) project report.
  const projectInstalled = projectHarness || projectReceiptActive || (!globalInstalled && project !== undefined && markers.some(rel => existsSync(join(project, rel))));
  if (!projectInstalled && !globalInstalled) {
    issues.push(project
      ? 'Claude Code harness is not installed in this project (no CLAUDE.md, .claude/settings.json, or .claude/agents/lead.md) or in ~/.claude.'
      : 'Claude Code harness is not installed in ~/.claude (no agents/lead.md or Lead block in CLAUDE.md).');
    return { ok: false, issues, warnings, notes };
  }
  const target = projectInstalled ? projectTarget! : global!;
  if (target.scope === 'global') notes.push(`Inspecting the global Claude Code install in ${target.claudeDirectory}.`);
  const settingsLabel = `${target.label}settings.json`;

  // The installed MCP selection comes from the active receipt; installs from before #279 fall back to External's files.
  const head = projectInstalled ? projectHead : globalHead;
  if (receiptError !== undefined) notes.push(`Recovery receipts could not be read; the MCP selection falls back to installed External files (${receiptError}).`);
  const mcp = installedClaudeMcp(target, head);
  notes.push(`External MCP selection: ${mcp.servers.length ? mcp.servers.map(claudeMcpToolEntry).join(', ') : 'none'}; allow rules: ${mcp.allow.length ? mcp.allow.join(', ') : 'none'}.`);
  // Profile (#281, ADR-0021 D2): the active receipt decides; a solo block in CLAUDE.md is the fallback when no installed profile is recorded.
  const activeHead = head && !isRestoredReceipt(head.receipt) ? head : undefined;
  const profile: ReceiptProfile = activeHead
    ? profileOfReceipt(activeHead.receipt)
    : (readIfExists(join(target.memoryDirectory, 'CLAUDE.md'))?.includes(claudeSoloMarkers.start) ? 'solo' : '8-role');
  const headReceipt = activeHead && isLineageReceipt(activeHead.receipt) ? activeHead.receipt : undefined;
  const soloModules: InstallModuleSelection | undefined = profile === 'solo' ? headReceipt?.modules : undefined;
  notes.push(profile === 'solo' ? 'Profile: solo (1 session agent, 0 child roles).' : 'Profile: 8-role (8 agents: Lead + 7 child roles).');
  // The settings.json agent key is reported below with the other solo findings (F8): it no longer stops the check.
  const settingsPath = join(target.claudeDirectory, 'settings.json');
  if (profile === 'solo') {
    notes.push(...soloEnforcedLines.map(line => `Enforced: ${line}`));
    notes.push(...soloInstructionOnlyLines.map(line => `Instruction only (not enforced): ${line}`));
    // F2: a global harness install is a problem for the project solo install, whenever it appears.
    const globalFound = target.scope === 'project' && options.home !== undefined ? globalClaudeHarnessInstall(options.home, recoveryDirectory) : undefined;
    if (globalFound !== undefined) issues.push(`A global Claude Code harness install was found (${globalFound}). Solo is project scope only, and the global Lead rules also apply to this project. Remove the global install with npm run harness:uninstall -- --host claude-code --scope global.`);
    const localAgent = localSettingsAgentKey(target);
    if (localAgent === 'agent-key') issues.push(`${target.label}settings.local.json has an agent key; the solo profile writes none and Claude Code reads this file too. Remove it by hand, then rerun the doctor.`);
    else if (localAgent === 'unreadable') issues.push(`${target.label}settings.local.json could not be read or parsed; the solo profile cannot confirm that it sets no agent key. Fix it by hand, then rerun the doctor.`);
  }

  let plan: ReturnType<typeof planClaudeDeployment>;
  try {
    // The expected Operator prompt names the installed runtime command for this scope (ADR-014 D7). Read-only.
    const preflightCommand = resolvePreflightCommand({
      host: 'claude-code',
      home: options.home ?? homedir(),
      scope: target.scope,
      ...(target.scope === 'project' ? { project: project! } : {}),
    }).command;
    // A stray agent key is planned around (the merge would refuse it); the settings checks below still report it.
    const settingsForPlan = profile === 'solo' ? settingsTextWithoutAgentKey(readIfExists(settingsPath)) : undefined;
    plan = planClaudeDeployment(target, options.agentsDirectory ?? defaultAgentsDirectory(), options.commandsDirectory ?? defaultCommandsDirectory(), [], undefined, mcp, { kind: 'fresh' }, preflightCommand, soloModules, profile, settingsForPlan);
  } catch (err) {
    issues.push(`Cannot compile the expected Claude Code files: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, issues, warnings, notes, profile };
  }

  for (const f of plan.files) {
    if (f.merged) continue;
    if (f.status === 'new') issues.push(`Missing ${f.relativePath}.`);
    else if (f.status !== 'current') issues.push(`${f.relativePath} is ${f.status === 'customized' ? 'customized or unowned' : 'outdated'}; rerun the installer or review the customization.`);
  }

  const memory = plan.files.find(f => f.kind === 'instructions')!;
  if (target.scope === 'global') {
    if (memory.status !== 'current') issues.push('~/.claude/CLAUDE.md Lead orchestration block is missing or outdated.');
    else notes.push('~/.claude/CLAUDE.md contains the Lead orchestration block.');
  } else if (memory.status !== 'current') issues.push(profile === 'solo'
    ? 'CLAUDE.md solo harness block or @AGENTS.md reference is missing or outdated.'
    : 'CLAUDE.md Lead orchestration block or @AGENTS.md reference is missing or outdated.');
  else notes.push(profile === 'solo'
    ? 'CLAUDE.md contains the solo harness block and @AGENTS.md reference.'
    : 'CLAUDE.md contains the Lead orchestration block and @AGENTS.md reference.');

  if (profile === 'solo') {
    // The solo profile deploys no role files (ADR-0021 D3). Claude Code loads any file at a role path as a child agent. A file is
    // a harness file only on the harness preface marker or in the active receipt's managed files (F4); its removal is advised only
    // then. Any other file at a role path is a non-blocking warning, and the user's own file is left alone.
    const receiptManaged = activeHead && isLineageReceipt(activeHead.receipt) ? activeHead.receipt.managedFiles ?? [] : [];
    for (const role of nativeRoles) {
      const path = join(target.claudeDirectory, 'agents', `${role}.md`);
      if (!existsSync(path)) continue;
      const harnessFile = harnessPrefacePattern.test(readFileSync(path, 'utf8')) || receiptManaged.some(m => canonical(m.path) === canonical(path));
      if (harnessFile) {
        issues.push(`${target.label}agents/${role}.md is a harness role file; the solo profile deploys none. Remove it by hand.`);
      } else {
        warnings.push(`${target.label}agents/${role}.md exists but is not a harness file (no harness marker in it); the solo profile deploys no role agents, and Claude Code loads it as a child agent. It is left alone.`);
      }
    }
  }
  for (const role of profile === 'solo' ? [] : nativeRoles) {
    const path = join(target.claudeDirectory, 'agents', `${role}.md`);
    if (!existsSync(path)) continue;
    const meta = frontmatterOf(readFileSync(path, 'utf8'));
    if (!meta) { issues.push(`${role}.md has invalid YAML frontmatter.`); continue; }
    if (meta.name !== role) issues.push(`${role}.md name must be "${role}".`);
    if (typeof meta.description !== 'string' || !meta.description.trim()) issues.push(`${role}.md is missing a description.`);
    if (!isClaudeModelValue(meta.model)) issues.push(`${role}.md model ${JSON.stringify(meta.model ?? null)} is missing or invalid; rerun the installer to choose one explicitly.`);
    const tools = listOf(meta.tools);
    const disallowed = listOf(meta.disallowedTools);
    if (!tools.length) issues.push(`${role}.md must declare a tools allowlist.`);
    const delegates = tools.filter(tool => tool.startsWith('Agent('));
    if (role === 'lead') {
      const names = delegates.flatMap(tool => tool.slice(6, -1).split(',').map(name => name.trim())).sort();
      if (JSON.stringify(names) !== JSON.stringify([...claudeChildRoles].sort())) issues.push('lead.md must delegate to exactly the seven child agents.');
    } else if (delegates.length || tools.includes('Agent')) {
      issues.push(`${role}.md must not be able to spawn subagents.`);
    }
    if (role !== 'lead' && !disallowed.includes('Agent')) issues.push(`${role}.md must disallow Agent.`);
    // #279: MCP tools are External-only. Any MCP entry in another role's tools allowlist is a leak, and every other role must deny mcp__*.
    if (role !== 'external' && tools.some(tool => tool.startsWith('mcp__'))) issues.push(`${role}.md can see MCP tools; only External may have MCP access (ADR-013).`);
    if (role !== 'external' && !disallowed.includes('mcp__*')) issues.push(`${role}.md must deny mcp__* in disallowedTools; only External may have MCP access (ADR-013).`);
    if (role === 'external') {
      for (const prefix of tools.filter(tool => tool.startsWith('mcp__'))) {
        if (claudeMcpServerOfToolEntry(prefix) === undefined) warnings.push(`External tool entry "${prefix}" is a malformed MCP prefix; expected mcp__<server>__*.`);
      }
      for (const server of mcp.servers) {
        if (!tools.includes(claudeMcpToolEntry(server))) warnings.push(`External has no MCP server prefix although MCP servers are recorded (${server}): ${claudeMcpToolEntry(server)} is missing from its tools; rerun the installer to apply the selection.`);
      }
    }
  }

  if (existsSync(settingsPath)) {
    let settings: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(readFileSync(settingsPath, 'utf8'));
      settings = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
    } catch {
      issues.push(`${settingsLabel} is not valid JSON.`);
    }
    if (settings) {
      if (profile === 'solo') {
        if (settings.agent !== undefined) issues.push(`${settingsLabel} has an agent key; the solo profile writes none. Remove it by hand, then rerun the doctor.`);
      } else if (settings.agent !== 'lead') {
        issues.push(`${settingsLabel} does not select lead as the default agent.`);
      }
      const permissions = settings.permissions && typeof settings.permissions === 'object' ? settings.permissions as Record<string, unknown> : {};
      const deny = Array.isArray(permissions.deny) ? permissions.deny.map(String) : [];
      const ask = Array.isArray(permissions.ask) ? permissions.ask.map(String) : [];
      for (const rule of claudeSettingsDeny) if (!deny.includes(rule)) issues.push(`${settingsLabel} is missing deny rule ${rule}.`);
      for (const rule of claudeSettingsAsk) if (!ask.includes(rule)) issues.push(`${settingsLabel} is missing ask rule ${rule}.`);
      for (const entry of Array.isArray(permissions.allow) ? permissions.allow.map(String) : []) {
        // Padded entries are trimmed only for prefix and server attribution; the round-trip below compares against the raw entry so padding is reported.
        const rule = entry.trim();
        // Only mcp__ rules under a recorded server are checked; user rules for other servers are not this harness's to judge.
        if (!rule.startsWith('mcp__')) continue;
        const restOfRule = rule.slice('mcp__'.length), split = restOfRule.indexOf('__');
        if (!mcp.servers.includes(split < 0 ? restOfRule : restOfRule.slice(0, split))) continue;
        // The installer's own validator decides; a rule it would not write (or would not accept) is malformed.
        let accepted = false;
        try { accepted = validateClaudeMcpAllowRule(rule, mcp.servers) === entry; } catch { accepted = false; }
        if (!accepted) warnings.push(`${settingsLabel} permissions.allow entry "${entry}" is a malformed or server-wide MCP rule; use an exact tool or prefix glob.`);
      }
      if (!issues.some(issue => issue.startsWith(settingsLabel))) notes.push(`${settingsLabel} ${profile === 'solo' ? 'has no agent key and' : 'selects lead,'} denies gh pr merge, sensitive-path Read/Edit, destructive Git, force pushes in the listed forms (--force, -f, --force-with-lease, +refspec), and git fetch --upload-pack/-u (ADR-005), and prompts for .env reads. Bundled short force flags such as git push -uf are not matched on Claude Code.`);
    }
  } else {
    issues.push(`${settingsLabel} is missing.`);
  }

  if (profile !== 'solo') {
    notes.push(...claudeDisclosures(plan.mappings).map(line => `Withheld or unsupported: ${line}`));
    notes.push(...claudeAdvisories(plan.mappings).map(line => `Advisory (not enforced): ${line}`));
  }
  notes.push('Discovery is checked by file presence and frontmatter only; Claude Code runtime discovery, agent: lead, and Agent(...) delegation are not verified (no claude CLI or session was invoked).');
  notes.push(profile === 'solo'
    ? `Expected solo marker: ${claudeSoloMarkers.start} ... ${claudeSoloMarkers.end}`
    : `Expected Lead marker: ${claudeMarkers.start} ... ${claudeMarkers.end}`);
  return { ok: issues.length === 0, issues, warnings, notes, profile };
}

/**
 * Read-only report for the installed Claude Code preflight runtime of one scope (ADR-014 D4). The receipt is read from the
 * active head of that scope's Claude Code settings target. Writes nothing. The doctor prints it; it does not change the
 * exit status, which matches the OpenCode runtime report.
 */
export function diagnoseClaudePreflightRuntime(options: { home: string; scope: 'project' | 'global'; project?: string | undefined; recoveryDirectory?: string | undefined }): PreflightRuntimeReport {
  const project = options.project ? resolve(options.project) : undefined;
  if (options.scope === 'project' && project === undefined) throw new Error('Project-scope Claude Code runtime requires a project directory.');
  const target = claudeTarget(options.scope, options.scope === 'global' ? options.home : project!);
  const backupParent = options.recoveryDirectory ?? process.env.ADVANCED_HARNESS_RECOVERY_DIR ?? join(options.home, 'Projects', 'advanced-harness-backups');
  return diagnosePreflightRuntime({
    host: 'claude-code',
    home: options.home,
    scope: options.scope,
    ...(options.scope === 'project' && project !== undefined ? { project } : {}),
    receiptTarget: join(target.claudeDirectory, 'settings.json'),
    backupParent,
  });
}
