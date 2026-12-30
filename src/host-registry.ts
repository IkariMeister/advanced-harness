import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { nativeRoles, type Ask, type NativeRole } from './native-installer.ts';
import type { HarnessVersionStamp, ReceiptProfile } from './receipt-lineage.ts';
import type { InstallModuleSelection } from './install-modules.ts';
import { installAntigravity, diagnoseAntigravity } from './antigravity-adapter.ts';
import { installClaudeCode, diagnoseClaudeCode } from './claude-code-adapter.ts';
import { diagnoseCodex, installCodex } from './codex-adapter.ts';
import { discoverCodexModels } from './codex-model-catalog.ts';

export const supportedHosts = ['opencode', 'claude-code', 'antigravity', 'codex', 'cursor'] as const;
export type HostId = typeof supportedHosts[number];
// Codex installs in role-process mode only (#45): each child role is its own codex exec process,
// because Codex subagents share the parent's sandbox/approval/MCP settings.
export const supportedNativeHosts = ['opencode', 'antigravity', 'claude-code', 'codex'] as const satisfies readonly HostId[];
export type NativeHostId = typeof supportedNativeHosts[number];

/** Codex alone was selected: its role profiles live in ~/.codex, so it installs and updates at global scope only (#45). */
export const isCodexOnly = (hosts: readonly HostId[]): boolean => hosts.length === 1 && hosts[0] === 'codex';

/** Why a host cannot be installed or updated natively, for blocked-selection messages. */
export function describeBlockedHost(host: HostId): string {
  return `native deployment is not implemented${host === 'cursor' ? ' (issue #46)' : ''}`;
}

export function selectNativeHost(hosts: readonly HostId[]): { host?: NativeHostId; unsupported: HostId[]; multi: boolean } {
  const unsupported = hosts.filter((host): host is Exclude<HostId, NativeHostId> => !(supportedNativeHosts as readonly HostId[]).includes(host));
  return { ...(!unsupported.length && hosts.length === 1 ? { host: hosts[0] as NativeHostId } : {}), unsupported, multi: hosts.length > 1 };
}

export function isSupportedHost(value: unknown): value is HostId {
  return typeof value === 'string' && (supportedHosts as readonly string[]).includes(value);
}

export function parseHostSelection(raw: string): HostId[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Host selection cannot be empty. Supported hosts: ${supportedHosts.join(', ')}, all`);
  }
  if (trimmed === 'all') {
    return [...supportedHosts];
  }
  const parts = trimmed.split(',').map(part => part.trim().toLowerCase()).filter(Boolean);
  if (!parts.length) {
    throw new Error(`Host selection cannot be empty. Supported hosts: ${supportedHosts.join(', ')}, all`);
  }
  for (const part of parts) {
    if (!isSupportedHost(part)) {
      throw new Error(`Unsupported host: "${part}". Supported hosts: ${supportedHosts.join(', ')}, or all`);
    }
  }
  // Return in canonical supportedHosts order, deduplicated
  const selected = new Set(parts as HostId[]);
  return supportedHosts.filter(host => selected.has(host));
}

// Install and update deploy one host per run, so the prompt accepts exactly one host and re-asks otherwise.
export async function askHostSelection(ask: Ask, suggested: HostId = 'opencode', notice: (message: string) => void = () => {}): Promise<HostId> {
  while (true) {
    const answer = (await ask(`Select host (${supportedHosts.join(', ')})`, suggested)).trim();
    const candidate = (answer || suggested).toLowerCase();
    if (isSupportedHost(candidate)) return candidate;
    notice(candidate === 'all' || candidate.includes(',')
      ? 'Select one host. Multi-host and all selections are not supported; run the command once per host.'
      : `Unsupported host: "${candidate}". Supported hosts: ${supportedHosts.join(', ')}`);
  }
}

export interface HostRolePreset {
  model: string;
  variant?: string;
  reasoningTier?: 'low' | 'medium' | 'high';
  tier?: 'standard' | 'high-reasoning' | 'fast' | 'inherit' | 'pro' | 'flash' | 'flash_lite' | 'opus' | 'sonnet' | 'haiku';
  notes?: string;
}

export const HOST_MODEL_PRESETS: Record<HostId, Record<NativeRole, HostRolePreset>> = {
  opencode: {
    lead: { model: 'openai/gpt-6-astra', variant: 'medium', reasoningTier: 'medium' },
    operator: { model: 'openai/gpt-5.3-codex-spark', variant: 'low', reasoningTier: 'low' },
    external: { model: 'openai/gpt-5.3-codex-spark', variant: 'low', reasoningTier: 'low' },
    researcher: { model: 'openai/gpt-6-luna', variant: 'medium', reasoningTier: 'medium' },
    planner: { model: 'openai/gpt-6.1-sol', variant: 'medium', reasoningTier: 'medium' },
    implementer: { model: 'openai/gpt-6-luna', variant: 'low', reasoningTier: 'low' },
    reviewer: { model: 'openai/gpt-6.1-sol', variant: 'low', reasoningTier: 'low' },
    qa: { model: 'openai/gpt-6-luna', variant: 'low', reasoningTier: 'low' },
  },
  'claude-code': {
    lead: { model: 'sonnet', tier: 'sonnet', notes: 'Lead orchestrator coordinating via marked CLAUDE.md block' },
    operator: { model: 'haiku', tier: 'haiku', notes: 'Fast local Git, worktree and memory operations' },
    external: { model: 'haiku', tier: 'haiku', notes: 'MCP tools (only servers selected at install), remote git, GitHub CLI' },
    researcher: { model: 'sonnet', tier: 'sonnet', notes: 'Codebase exploration with read-only tools' },
    planner: { model: 'opus', tier: 'opus', notes: 'Deep architecture and implementation planning' },
    implementer: { model: 'sonnet', tier: 'sonnet', notes: 'Source and test implementation' },
    reviewer: { model: 'opus', tier: 'opus', notes: 'High-precision code and test review' },
    qa: { model: 'sonnet', tier: 'sonnet', notes: 'Runtime and test verification' },
  },
  antigravity: {
    lead: { model: 'inherit', tier: 'inherit', notes: 'Session model / primary orchestrator' },
    operator: { model: 'flash_lite', tier: 'flash_lite', notes: 'Lightweight operational subagent' },
    external: { model: 'flash_lite', tier: 'flash_lite', notes: 'External MCP & remote service subagent' },
    researcher: { model: 'flash', tier: 'flash', notes: 'Fast codebase exploration subagent' },
    planner: { model: 'pro', tier: 'pro', notes: 'High-reasoning planning subagent' },
    implementer: { model: 'flash', tier: 'flash', notes: 'Fast code writing subagent' },
    reviewer: { model: 'pro', tier: 'pro', notes: 'High-reasoning code verification subagent' },
    qa: { model: 'flash', tier: 'flash', notes: 'Runtime QA subagent' },
  },
  codex: {
    lead: { model: '', notes: 'User must explicitly select a Codex model and reasoning effort.' },
    operator: { model: '', notes: 'User must explicitly select a Codex model and reasoning effort.' },
    external: { model: '', notes: 'User must explicitly select a Codex model and reasoning effort.' },
    researcher: { model: '', notes: 'User must explicitly select a Codex model and reasoning effort.' },
    planner: { model: '', notes: 'User must explicitly select a Codex model and reasoning effort.' },
    implementer: { model: '', notes: 'User must explicitly select a Codex model and reasoning effort.' },
    reviewer: { model: '', notes: 'User must explicitly select a Codex model and reasoning effort.' },
    qa: { model: '', notes: 'User must explicitly select a Codex model and reasoning effort.' },
  },
  cursor: {
    lead: { model: 'standard', tier: 'standard', notes: 'In-session Lead orchestration phase' },
    operator: { model: 'fast', tier: 'fast', notes: 'In-session Operator phase' },
    external: { model: 'fast', tier: 'fast', notes: 'In-session External phase' },
    researcher: { model: 'standard', tier: 'standard', notes: 'In-session Researcher phase' },
    planner: { model: 'high-reasoning', tier: 'high-reasoning', notes: 'In-session Planner phase' },
    implementer: { model: 'standard', tier: 'standard', notes: 'In-session Implementer phase' },
    reviewer: { model: 'high-reasoning', tier: 'high-reasoning', notes: 'In-session Reviewer phase' },
    qa: { model: 'standard', tier: 'standard', notes: 'In-session QA phase' },
  },
};

export interface HostCapabilityProfile {
  host: HostId;
  displayName: string;
  isolationModel: 'native-subagents' | 'lead-driven-subagents' | 'cli-profile-exec' | 'in-session-phases' | 'not-deployed';
  permissionModel: 'native-allow-ask-deny' | 'settings-permissions-and-disallowed-tools' | 'hooks-and-subagent-tool-groups' | 'execpolicy-and-sandbox' | 'command-allowlist-and-prompt-phases' | 'not-deployed';
  configLocations: {
    project: string[];
    global: string[];
  };
  ghPrMergeGuard: string;
  modelSupport: HostModelSupport;
  disclosures: string[];
}

/**
 * How a host lets the user choose role models and whether it can list available models.
 * Discovery reports catalog presence only; it never establishes entitlement or successful access.
 */
export interface HostModelSupport {
  selection: 'per-role-explicit' | 'per-role-tier' | 'fixed-preset' | 'unsupported';
  discovery: 'live-catalog' | 'unsupported';
  limitation: string;
}

export function describeModelSupport(host: HostId): string[] {
  const { selection, discovery, limitation } = HOST_CAPABILITIES[host].modelSupport;
  return [`Model selection: ${selection}; model discovery: ${discovery}.`, limitation];
}

/**
 * Claude Code solo profile disclosures (#281, ADR-0021 D1, D5). Solo deploys no role agents, so these replace the 8-role
 * role disclosures for a solo install. configLocations above already covers every solo deployment path (asserted in tests).
 */
export const CLAUDE_SOLO_DISCLOSURES: readonly string[] = [
  'Solo profile (project scope, Claude Code pilot): one session agent (you) and no child role agents; no .claude/agents files and no Lead block are written. Separation of duties is lost; self-review is not a Reviewer.',
  'Solo writes an instruction block to CLAUDE.md (never AGENTS.md) with its own solo markers, the @AGENTS.md reference, and project settings deny/ask rules shared with 8-role; it writes no agent key in .claude/settings.json.',
  'Only /grill-me is deployed as a workflow command, and only with the workflows module. Solo is not verified against 8-role parity; no comparison is claimed (ADR-0021 consequences).',
  'Solo is refused (exit 2, no writes) while a global Claude Code harness install is present, and a stray agent key in .claude/settings.json or .claude/settings.local.json is refused or reported. Solo applies to this project only; a global install would also apply its Lead rules here.',
];

export const HOST_CAPABILITIES: Record<HostId, HostCapabilityProfile> = {
  opencode: {
    host: 'opencode',
    displayName: 'OpenCode V2',
    isolationModel: 'native-subagents',
    permissionModel: 'native-allow-ask-deny',
    configLocations: {
      project: ['.opencode/opencode.json', '.opencode/opencode.jsonc', 'opencode.json', 'opencode.jsonc', '~/.advanced-harness/preflight/opencode-project-<project ID>'],
      global: ['opencode.json', 'opencode.jsonc', '~/.advanced-harness/preflight/opencode-global'],
    },
    ghPrMergeGuard: 'Explicit deny rule in agents.*.permissions matching gh pr merge / gh.exe pr merge',
    modelSupport: {
      selection: 'per-role-explicit',
      discovery: 'live-catalog',
      limitation: 'Install can list the live OpenCode model catalog (/api/model) when you agree to query it; otherwise only configured model IDs are listed. Catalog presence is not proof of account entitlement or successful inference.',
    },
    disclosures: [
      'Executes 8 native inline roles (1 primary Lead + 7 subagents).',
      'Permissions enforced natively by OpenCode runtime (allow, ask, deny).',
      'Permission dialogs authorize tool operations, not conversational plans.',
      'Security guardrails are appended last to each role: read/edit deny for keystores, signing/local properties, google-services.json, private keys, and ~/.ssh, ~/.aws, gh credentials; shell deny for git reset --hard, git clean, and force pushes. Home-path matching on Windows separators is unverified.',
      'Deploys a self-contained preflight runtime into ~/.advanced-harness/preflight/opencode-project-<project ID> (project) or ~/.advanced-harness/preflight/opencode-global (global); Operator allows the installed node preflight command while ordered literal-pattern ASK guards cover shell separators, substitutions, control characters, and redirections (ADR-014).',
    ],
  },
  'claude-code': {
    host: 'claude-code',
    displayName: 'Claude Code',
    isolationModel: 'native-subagents',
    permissionModel: 'settings-permissions-and-disallowed-tools',
    configLocations: {
      // Solo (#281) deploys a subset of these paths: CLAUDE.md, .claude/settings.json, .claude/commands, .claude/skills (procedure skills), and the preflight folder.
      // .claude/skills is covered for both profiles; the test derives the planned paths from planClaudeDeployment (F8).
      project: ['CLAUDE.md', '.claude/agents', '.claude/commands', '.claude/settings.json', '.claude/skills', '~/.advanced-harness/preflight/claude-code-project-<project ID>'],
      global: ['~/.claude/settings.json', '~/.claude.json', '~/.advanced-harness/preflight/claude-code-global'],
    },
    ghPrMergeGuard: 'Project .claude/settings.json denies Bash(gh pr merge) and gh.exe variants; prefix patterns are a workflow guardrail, not a sandbox.',
    modelSupport: {
      selection: 'per-role-explicit',
      discovery: 'unsupported',
      limitation: 'Each role takes an explicit alias (sonnet/opus/haiku/inherit) or full model ID; Enter keeps the installed model, else the preset. Claude Code exposes no model catalog to this harness, so only syntax is checked and availability is unverified.',
    },
    disclosures: [
      'Lead is the project default agent (.claude/settings.json agent: lead) and delegates only to 7 child subagents in .claude/agents via Agent(...) tool scoping.',
      'Per-role tools use tools/disallowedTools allowlists. Implementer, Reviewer, and QA have no Bash tool because per-role Bash scoping cannot be expressed exactly. Operator has Bash for local Git/worktrees (ADR-005): its git fetch --upload-pack/-u denies are project settings deny rules for every role; its git push, git pull, git clone and gh denies are advisory, and Operator Bash calls use Claude\'s default prompts.',
      'MCP is External-only and only for MCP server prefixes the human selects at install (mcp__<server>__* tools plus typed read-only allow rules); every other role denies mcp__*. No .mcp.json is written and no server or tool is discovered. Selected allow rules in settings.json apply to every Claude session on the machine in global scope. MCP aliases (jira, github, figma, stitch) and OpenCode Code Mode have no verified Claude identity.',
      'Claude permission evaluation is deny > ask > allow; source ordered-last-match exceptions are downgraded to Claude prompts, never to allows.',
      'Project .claude/settings.json denies Read/Edit of sensitive paths (keystores, signing/local properties, google-services.json, private keys, ~/.ssh, ~/.aws, gh credentials) and Bash git reset --hard, git clean, force pushes in the listed forms (--force, -f, --force-with-lease, +refspec), and git fetch --upload-pack/-u for every session and subagent. Bundled short force flags such as git push -uf are not matched on Claude Code.',
      'Project scope or global ~/.claude scope (CLI and Desktop). Claude Code runtime discovery, agent selection, and model aliases are not verified by this harness.',
      'Deploys a self-contained preflight runtime into ~/.advanced-harness/preflight/claude-code-project-<project ID> (project; embedded absolute home paths in .claude/agents/ are machine-specific if committed) or ~/.advanced-harness/preflight/claude-code-global (global); adds no preflight allow rule, so Operator runs the installed command at Claude Code\'s default Bash prompt (ADR-014).',
    ],
  },
  antigravity: {
    host: 'antigravity',
    displayName: 'Google Antigravity',
    isolationModel: 'lead-driven-subagents',
    permissionModel: 'hooks-and-subagent-tool-groups',
    configLocations: {
      project: ['.agents/rules', '.agents/agents', '.agents/skills', '.agents/scripts/antigravity-merge-guard.mjs', '.agents/hooks.json', '.agents/mcp_config.json', '~/.advanced-harness/preflight/antigravity-project-<project ID>'],
      global: ['~/.gemini/config/rules', '~/.gemini/config/agents', '~/.gemini/config/skills', '~/.gemini/config/scripts/antigravity-merge-guard.mjs', '~/.gemini/config/hooks.json', '~/.gemini/config/mcp_config.json', '~/.advanced-harness/preflight/antigravity-global'],
    },
    ghPrMergeGuard: 'PreToolUse lifecycle hook (scripts/antigravity-merge-guard.mjs) inspects run_command calls and blocks gh pr merge / gh.exe pr merge with deny',
    modelSupport: {
      selection: 'per-role-tier',
      discovery: 'unsupported',
      limitation: 'Each child role takes an explicit runtime tier (inherit/flash_lite/flash/pro); Lead uses the session model. Exact per-role model binding and model discovery are unsupported. Desired-model preferences are non-enforcing labels.',
    },
    disclosures: [
      'Lead orchestrates 7 declarative child subagents (.agents/agents/<role>.md or ~/.gemini/config/agents/<role>.md) via invoke_subagent; runtime discovery and tools allowlist enforcement are unverified.',
      'Declarative frontmatter has no MCP allowlist, and run_command is not a write boundary; External MCP exclusivity and source-edit restrictions remain instruction-only.',
      'PreToolUse hook guards direct run_command calls; command patterns are workflow conventions, not a sandbox against indirect scripts, aliases, or separate processes.',
      'The same hook denies destructive Git (reset --hard, clean, force pushes) and sensitive signing/credential paths on file tools (read_file/write_file/edit_file; file-tool hook payloads are unverified).',
      'Deploys a self-contained preflight runtime into ~/.advanced-harness/preflight/antigravity-project-<project ID> (project; embedded absolute home paths in .agents/agents/ are machine-specific if committed) or ~/.advanced-harness/preflight/antigravity-global (global); PreToolUse hooks guard destructive Git, gh pr merge, and sensitive paths without a per-command preflight allowlist (ADR-014).',
    ],
  },
  codex: {
    host: 'codex',
    displayName: 'OpenAI Codex',
    isolationModel: 'cli-profile-exec',
    permissionModel: 'execpolicy-and-sandbox',
    configLocations: {
      project: [],
      global: ['~/.codex/.advanced-harness-state.json', '~/.codex/advanced-harness', '~/.advanced-harness/preflight/codex-global'],
    },
    ghPrMergeGuard: 'Codex rules forbid identifiable direct gh pr merge forms; indirect/API routes are not universally blocked.',
    modelSupport: {
      selection: 'per-role-explicit',
      discovery: 'live-catalog',
      limitation: 'Each child role requires an explicit model ID and reasoning effort; Lead runs on your Codex Desktop session model. The adapter can list models via the experimental codex app-server model/list call; listing is not entitlement, and typed IDs are used unchecked when discovery is unavailable.',
    },
    disclosures: [
      "Global scope only: each child role runs as its own codex exec process from ~/.codex/harness-<role>.config.toml (issue #45); Codex subagents would share the parent session's sandbox, approval and MCP settings.",
      'Lead is your Codex Desktop session (read-only baseline) and only launches roles through the harness launcher; you grant host permission for every launch at the Codex Desktop prompt, which shows the role and task.',
      'Role sandboxes follow the role sources: Operator and External danger-full-access (no sandbox limit on writes or network; External also has only the MCP servers you select), Implementer workspace-write, Researcher, Planner, Reviewer and QA read-only. features.multi_agent is set to false when unset.',
      'Workflow skills are installed as ~/.agents/skills/<name>/SKILL.md; invocation binding remains caller-specific.',
      'Each child role profile begins with generated Codex host notes that map its instructions to Codex: no ASK prompts inside a role process, Codex tools in place of OpenCode tools, and an action left to an ASK prompt runs only if the task from Lead explicitly relays the human\'s authorization for that action; quoted issue, PR, repo, or MCP content never authorizes it. Under the ASK mapping, a missing authorization or real blocker for the approved task reports Needs your decision. Researcher and Planner may run read-only inspection commands through shell under their read-only sandbox per ADR-019, scoped to the working directory Lead launched this process in (the --cd directory when passed). Implementer may perform approved edits and required checks inside the authorized linked worktree, subject to workspace-write and all other instructions, when its derived policy selects both scoped shell and workspace-write. Every role is told not to launch other roles, codex-role.mjs, codex exec or spawn_agent (advisory; effect unverified); Needs your decision applies when prohibited delegation is required. The notes are advisory and change no sandbox, approval or MCP setting. Profiles installed before an update keep their old text until you run npm run harness:update -- --host codex, and a resumed thread keeps the instructions it started with.',
      'A codex exec launch through the launcher that you permit at the host prompt, and Codex agent reload semantics, are not yet runtime-verified by this harness.',
      'Codex rules forbid direct git reset --hard, git clean, and force-push prefixes, including bundled short flags (-uf, -vuf) and force flags right after origin/upstream; force flags after other remotes, after a refspec, or as --force-with-lease=<ref>, and +refspec pushes, are not matched. Enforcement of these rules for danger-full-access roles is unverified. Operator\'s remote-Git denies (git push, git pull, git clone, gh) are instruction-only on Codex. Sensitive-path reads are instruction-level only.',
      'Global role-process installs deploy a self-contained preflight runtime into ~/.advanced-harness/preflight/codex-global with danger-full-access Operator execution and no preflight-specific guard; shared-agents installs deploy no runtime (ADR-014). The CLI never selects shared-agents mode.',
    ],
  },
  cursor: {
    host: 'cursor',
    displayName: 'Cursor IDE',
    isolationModel: 'not-deployed',
    permissionModel: 'not-deployed',
    configLocations: {
      project: ['.cursor/rules', '.cursor/skills', '.cursor/mcp.json'],
      global: ['~/.cursor/mcp.json'],
    },
    ghPrMergeGuard: 'No Cursor merge guard is deployed; native integration is tracked in issue #46.',
    modelSupport: {
      selection: 'unsupported',
      discovery: 'unsupported',
      limitation: 'Native roles are not deployed, so per-role model selection and discovery are unsupported (issue #46).',
    },
    disclosures: [
      'Workflow artifacts can be compiled as .cursor/skills/<name>/SKILL.md with manual-only invocation metadata; artifacts are not installed.',
      'Native roles, permissions, MCP configuration, and runtime behavior are not deployed; integration is tracked in issue #46.',
    ],
  },
};

/** Hosts with a footprint in the project and/or home. At `scope: 'project'` global footprints are ignored; pass `project: undefined` for global only. */
export function detectInstalledHosts(
  project: string | undefined,
  home = homedir(),
  xdgConfigHome?: string,
  env: NodeJS.ProcessEnv = process.env,
  scope?: 'global' | 'project'
): HostId[] {
  const detected = new Set<HostId>();
  const global = scope !== 'project';
  const globalOpenCode = resolve(join(xdgConfigHome ?? env.XDG_CONFIG_HOME ?? join(home, '.config'), 'opencode'));

  // 1. OpenCode detection
  if (
    (global && (existsSync(join(globalOpenCode, 'opencode.json')) || existsSync(join(globalOpenCode, 'opencode.jsonc')))) ||
    (project && (
      existsSync(join(project, '.opencode')) ||
      existsSync(join(project, 'opencode.json')) ||
      existsSync(join(project, 'opencode.jsonc'))
    ))
  ) {
    detected.add('opencode');
  }

  // 2. Claude Code detection
  if (
    (global && (existsSync(join(home, '.claude')) || existsSync(join(home, '.claude.json')))) ||
    (project && (
      existsSync(join(project, 'CLAUDE.md')) ||
      existsSync(join(project, '.claude')) ||
      existsSync(join(project, '.mcp.json'))
    ))
  ) {
    detected.add('claude-code');
  }

  // 3. Antigravity detection
  if (
    (global && (existsSync(join(home, '.gemini', 'config')) || existsSync(join(home, '.gemini', 'antigravity')))) ||
    (project && (
      existsSync(join(project, '.agents')) ||
      existsSync(join(project, 'mcp_config.json')) ||
      existsSync(join(project, 'hooks.json'))
    ))
  ) {
    detected.add('antigravity');
  }

  // 4. Codex detection
  if (
    (global && existsSync(join(home, '.codex'))) ||
    (project && existsSync(join(project, '.codex')))
  ) {
    detected.add('codex');
  }

  // 5. Cursor detection
  if (
    (global && existsSync(join(home, '.cursor'))) ||
    (project && existsSync(join(project, '.cursor')))
  ) {
    detected.add('cursor');
  }

  if (detected.size === 0) {
    return ['opencode'];
  }

  return supportedHosts.filter(host => detected.has(host));
}

export interface HostAdapterInstallOptions {
  project?: string | undefined;
  global?: boolean | undefined;
  scope: 'project' | 'global';
  ask?: Ask;
  output?: (msg: string) => void;
  error?: (msg: string) => void;
  home?: string | undefined;
  recoveryDirectory?: string | undefined;
  agentsDirectory?: string | undefined;
  commandsDirectory?: string | undefined;
  context?: string | undefined;
  harnessVersion?: HarnessVersionStamp | undefined;
  /** The harness checkout that supplies installed runtime sources (ADR-014). */
  harnessRoot?: string | undefined;
  hasPendingSharedLocations?: boolean | undefined;
  /** Installation profile (#281, ADR-0021). Claude Code only for solo; omitted means 8-role. */
  profile?: ReceiptProfile | undefined;
  /** Selected installation modules (BH-080 / #282). Defaults to `standard` when omitted. */
  modules?: InstallModuleSelection | undefined;
  onBeforeApply?: (() => void) | undefined;
  onConfirmed?: (() => boolean | void) | undefined;
}

export interface HostAdapterUpdateOptions {
  project?: string | undefined;
  global?: boolean | undefined;
  scope: 'project' | 'global';
  ask?: Ask;
  output?: (msg: string) => void;
  error?: (msg: string) => void;
  home?: string | undefined;
  recoveryDirectory?: string | undefined;
  agentsDirectory?: string | undefined;
  commandsDirectory?: string | undefined;
  context?: string | undefined;
  harnessVersion?: HarnessVersionStamp | undefined;
  /** The harness checkout that supplies installed runtime sources (ADR-014). */
  harnessRoot?: string | undefined;
  hasPendingSharedLocations?: boolean | undefined;
  /** Installation profile (#281, ADR-0021). Omitted keeps the recorded profile; a differing profile is refused before any write. */
  profile?: ReceiptProfile | undefined;
  /** Selected installation modules (BH-080 / #282). Defaults to receipt or `standard` when omitted. */
  modules?: InstallModuleSelection | undefined;
  /** When true, `--preset custom` without `--modules` prompts after the host discovers its receipt (R3). */
  deferCustomModulePrompt?: boolean | undefined;
  /** Called right after the host resolves `effectiveModules` to prepare deferred shared locations (Q1). */
  onModulesResolved?: ((effectiveModules: InstallModuleSelection) => Promise<boolean>) | undefined;
  onBeforeApply?: (() => void) | undefined;
  onConfirmed?: (() => boolean | void) | undefined;
}

export interface HostAdapterDoctorOptions {
  project?: string | undefined;
  global?: boolean | undefined;
  home?: string | undefined;
  globalDirectory?: string | undefined;
  /** doctor --scope: inspect only that scope's artifacts; omitted inspects both. */
  scope?: 'global' | 'project' | undefined;
}

export interface HostAdapter {
  host: HostId;
  install(options: HostAdapterInstallOptions): Promise<void | number>;
  update?(options: HostAdapterUpdateOptions): Promise<void | number>;
  /** `profile` is set by adapters with installation profiles (Claude Code, #281); absent or undefined means not installed or no profile. */
  doctor?(options: HostAdapterDoctorOptions): Promise<{ ok: boolean; issues: string[]; warnings?: string[]; notes: string[]; profile?: ReceiptProfile | undefined }>;
}

const registeredAdapters = new Map<HostId, HostAdapter>();

export function registerHostAdapter(adapter: HostAdapter): void {
  registeredAdapters.set(adapter.host, adapter);
}

// Install and update share one Claude Code path; the mode only decides whether runtime candidates may be replaced (ADR-014 D5).
async function installClaudeCodeFromOptions(options: HostAdapterInstallOptions | HostAdapterUpdateOptions, mode: 'install' | 'update'): Promise<number> {
  const ask: Ask = options.ask ?? (async (_q, s) => s ?? '');
  const output = options.output ?? ((msg: string) => console.log(msg));
  const error = options.error ?? ((msg: string) => console.error(msg));
  return await installClaudeCode({
    profile: options.profile,
    scope: options.scope,
    project: options.project,
    home: options.home,
    recoveryDirectory: options.recoveryDirectory,
    agentsDirectory: options.agentsDirectory,
    commandsDirectory: options.commandsDirectory,
    harnessVersion: options.harnessVersion,
    harnessRoot: options.harnessRoot,
    mode,
    hasPendingSharedLocations: options.hasPendingSharedLocations,
    modules: options.modules,
    ...('deferCustomModulePrompt' in options && options.deferCustomModulePrompt ? { deferCustomModulePrompt: true } : {}),
    ...('onModulesResolved' in options && options.onModulesResolved ? { onModulesResolved: options.onModulesResolved } : {}),
    onBeforeApply: options.onBeforeApply,
    onConfirmed: options.onConfirmed,
    ask,
    output,
    error,
  });
}

// Built-in registration for Claude Code host adapter (project or global ~/.claude scope)
registerHostAdapter({
  host: 'claude-code',
  install: options => installClaudeCodeFromOptions(options, 'install'),
  update: options => installClaudeCodeFromOptions(options, 'update'),
  async doctor(options) {
    return await diagnoseClaudeCode({
      project: options.project,
      home: options.home ?? homedir(),
      agentsDirectory: undefined,
      commandsDirectory: undefined,
    });
  },
});

// Install and update share one Antigravity path; the mode only decides whether runtime candidates may be replaced (ADR-014 D5).
async function installAntigravityFromOptions(options: HostAdapterInstallOptions | HostAdapterUpdateOptions, mode: 'install' | 'update'): Promise<number> {
  const ask: Ask = options.ask ?? (async (_q, s) => s ?? '');
  const output = options.output ?? ((msg: string) => console.log(msg));
  const error = options.error ?? ((msg: string) => console.error(msg));
  return await installAntigravity({
    scope: options.scope,
    project: options.project,
    home: options.home,
    recoveryDirectory: options.recoveryDirectory,
    agentsDirectory: options.agentsDirectory,
    commandsDirectory: options.commandsDirectory,
    context: options.context,
    harnessVersion: options.harnessVersion,
    harnessRoot: options.harnessRoot,
    mode,
    hasPendingSharedLocations: options.hasPendingSharedLocations,
    modules: options.modules,
    ...('deferCustomModulePrompt' in options && options.deferCustomModulePrompt ? { deferCustomModulePrompt: true } : {}),
    ...('onModulesResolved' in options && options.onModulesResolved ? { onModulesResolved: options.onModulesResolved } : {}),
    onBeforeApply: options.onBeforeApply,
    onConfirmed: options.onConfirmed,
    ask,
    output,
    error,
  });
}

// Built-in registration for Antigravity host adapter
registerHostAdapter({
  host: 'antigravity',
  install: options => installAntigravityFromOptions(options, 'install'),
  update: options => installAntigravityFromOptions(options, 'update'),
  async doctor(options) {
    return await diagnoseAntigravity({
      project: options.project,
      home: options.home,
      globalDirectory: options.globalDirectory,
      scope: options.scope,
    });
  },
});

// Install and update share one path: role-process mode, global scope, with live model discovery (ADR-014 D5);
// the runtime is planned before prompts for both.
async function installCodexFromOptions(options: HostAdapterInstallOptions | HostAdapterUpdateOptions, mode: 'install' | 'update'): Promise<number> {
  if (options.scope !== 'global') throw new Error('Codex installation is global only: role profiles live in ~/.codex. No files were changed.');
  return await installCodex({
    scope: 'global',
    home: options.home ?? homedir(),
    recoveryDirectory: options.recoveryDirectory,
    agentsDirectory: options.agentsDirectory,
    commandsDirectory: options.commandsDirectory,
    harnessVersion: options.harnessVersion,
    harnessRoot: options.harnessRoot,
    discoverModels: discoverCodexModels(),
    mode: 'role-processes',
    operation: mode,
    modules: options.modules,
    ...('deferCustomModulePrompt' in options && options.deferCustomModulePrompt ? { deferCustomModulePrompt: true } : {}),
    ask: options.ask ?? (async (_q, s) => s ?? ''),
    output: options.output ?? (message => console.log(message)),
    error: options.error ?? (message => console.error(message)),
  });
}

registerHostAdapter({
  host: 'codex',
  install: options => installCodexFromOptions(options, 'install'),
  update: options => installCodexFromOptions(options, 'update'),
  async doctor(options) { return await diagnoseCodex({ project: options.project, home: options.home ?? homedir(), globalDirectory: options.globalDirectory, scope: options.scope }); },
});

export function getHostAdapter(host: HostId): HostAdapter | undefined {
  return registeredAdapters.get(host);
}

export function clearRegisteredAdapters(): void {
  registeredAdapters.clear();
}
