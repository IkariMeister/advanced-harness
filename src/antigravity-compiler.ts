import { parseDocument, stringify as stringifyYaml } from 'yaml';
import { HOST_MODEL_PRESETS, type HostRolePreset } from './host-registry.ts';
import type { NativeRole } from './native-role-types.ts';
import type { RoleDefinition } from './role-definitions.ts';
import type { WorkflowCommand, WorkflowCommandId } from './workflow-commands.ts';

/** Runtime tiers an Antigravity child subagent can be defined with; exact model binding is unsupported. */
export const antigravityTiers = ['inherit', 'flash_lite', 'flash', 'pro'] as const;
export type AntigravityTier = typeof antigravityTiers[number];
export const antigravityChildRoles: readonly NativeRole[] = ['operator', 'external', 'researcher', 'planner', 'implementer', 'reviewer', 'qa'];

export const isAntigravityTier = (value: unknown): value is AntigravityTier => (antigravityTiers as readonly unknown[]).includes(value);

const antigravityReadOnlyTools = ['read_file', 'grep_search', 'find_by_name', 'list_dir'] as const;
const antigravityCommandTools = [...antigravityReadOnlyTools, 'run_command'] as const;
const antigravityWriteAndCommandTools = [...antigravityReadOnlyTools, 'write_file', 'edit_file', 'run_command'] as const;

/**
 * Returns the explicit Antigravity `tools` allowlist for a role.
 * `external`, `reviewer`, and `qa` receive `run_command` without `write_file`/`edit_file`.
 * `operator` includes `write_file`/`edit_file` to manage shared `MEMORY.md` and instruction consolidation.
 */
export function antigravityToolsForRole(role: NativeRole): readonly string[] {
  switch (role) {
    case 'researcher':
    case 'planner':
      return [...antigravityReadOnlyTools];
    case 'external':
    case 'reviewer':
    case 'qa':
      return [...antigravityCommandTools];
    case 'operator':
    case 'implementer':
    case 'lead':
    default:
      return [...antigravityWriteAndCommandTools];
  }
}

/** Child-role tiers recorded in a legacy compiled Lead rule's registration table. */
export function parseAntigravityLeadRuleTiers(text: string): Partial<Record<NativeRole, string>> {
  const tiers: Partial<Record<NativeRole, string>> = {};
  for (const match of text.matchAll(/^\| \*\*(\w+)\*\* \| `([^`]*)` \|/gm)) {
    const role = match[1] as NativeRole;
    if ((antigravityChildRoles as readonly string[]).includes(role)) tiers[role] = match[2]!;
  }
  return tiers;
}

export interface AntigravitySubagentFrontmatter {
  name?: string;
  description?: string;
  subagent?: boolean;
  model?: string;
  tools?: string[];
}

/** Parses YAML frontmatter from a declarative Antigravity `.agents/agents/<role>.md` file. */
export function parseAntigravitySubagentFrontmatter(text: string): AntigravitySubagentFrontmatter | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!match) return undefined;
  const document = parseDocument(match[1]!);
  if (document.errors.length) return undefined;
  const raw: unknown = document.toJSON();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const data = raw as Record<string, unknown>;
  const result: AntigravitySubagentFrontmatter = {};
  if (typeof data.name === 'string') result.name = data.name;
  if (typeof data.description === 'string') result.description = data.description;
  if (typeof data.subagent === 'boolean') result.subagent = data.subagent;
  if (typeof data.model === 'string') result.model = data.model;
  if (Array.isArray(data.tools) && data.tools.every(tool => typeof tool === 'string')) {
    result.tools = [...data.tools];
  }
  return result;
}

/** Presets with the chosen child tiers applied; Lead always runs on the session model. */
export function antigravityPresetsWithTiers(tiers: Record<NativeRole, AntigravityTier>): Record<NativeRole, HostRolePreset> {
  return Object.fromEntries(Object.entries(HOST_MODEL_PRESETS.antigravity).map(([role, preset]) =>
    [role, role === 'lead' ? preset : { ...preset, model: tiers[role as NativeRole], tier: tiers[role as NativeRole] }])) as Record<NativeRole, HostRolePreset>;
}

export interface AntigravitySubagentSpec {
  name: NativeRole;
  description: string;
  model: AntigravityTier;
  roleTitle: string;
  enableWriteTools: boolean;
  /** Role metadata only: Antigravity declarative frontmatter has no verified MCP allowlist key, so this is not emitted. */
  enableMCPTools: boolean;
  tools: readonly string[];
  /** Role metadata only: Antigravity declarative frontmatter has no emitted workspace key. */
  workspace: 'inherit' | 'branch' | 'share';
  instructionSummary: string;
}

export interface AntigravitySubagentArtifact {
  role: NativeRole;
  relativePath: string;
  content: string;
}

export interface AntigravityRuleArtifact {
  path: string;
  content: string;
}

export interface AntigravityHookConfig {
  [hookName: string]: {
    enabled?: boolean;
    PreToolUse?: Array<{
      matcher: string;
      hooks: Array<{
        type?: string;
        command: string;
        timeout?: number;
      }>;
    }>;
    [event: string]: unknown;
  };
}

export interface AntigravityMcpConfig {
  mcpServers: Record<string, {
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    url?: string;
    headers?: Record<string, string>;
    disabled?: boolean;
  }>;
}

export interface AntigravityCompilationResult {
  rules: AntigravityRuleArtifact[];
  hooks: AntigravityHookConfig;
  mcp: AntigravityMcpConfig;
  diagnostics: string[];
}

/**
 * Maps roles to declarative Antigravity subagent tool allowlists, model tiers, and workspace isolation.
 */
export function compileAntigravitySubagentSpec(
  role: NativeRole,
  definition: RoleDefinition,
  preset?: HostRolePreset
): AntigravitySubagentSpec {
  const tools = antigravityToolsForRole(role);

  switch (role) {
    case 'operator':
      return {
        name: 'operator',
        description: definition.description,
        model: (preset?.tier ?? 'flash_lite') as AntigravitySubagentSpec['model'],
        roleTitle: 'Harness Git & Memory Operator',
        enableWriteTools: true, // Needs write_file/edit_file to manage shared MEMORY.md and AGENTS.md consolidation
        enableMCPTools: false,
        tools,
        workspace: 'inherit',
        instructionSummary: `Owns local Git, worktree lifecycle, and shared MEMORY.md updates (plus approved AGENTS.md / AGENTS.personal.md consolidation). Does not edit app source. Runs preflight with \`${definition.preflightCommand} --worktree <path> --base <confirmed-base> --task <key> --json\`.`,
      };
    case 'external':
      return {
        name: 'external',
        description: definition.description,
        model: (preset?.tier ?? 'flash_lite') as AntigravitySubagentSpec['model'],
        roleTitle: 'Harness Remote & Service Integrator',
        enableWriteTools: false, // Declarative tools allowlist grants run_command without write_file/edit_file
        enableMCPTools: true,  // Exclusively owns MCP and remote services
        tools,
        workspace: 'inherit',
        instructionSummary: `Exclusively owns MCP tools, remote Git pushing, and GitHub CLI operations. Does not merge PRs or edit application source. Do not push or open/update a PR until Lead supplies the human's explicit final approval of the current implementation and Operator's preflight handoff for that state. Stop and report to Lead if evidence is missing, malformed, inconsistent, stale, blocked, or inconclusive, unless an explicit, scoped human exception, quoted with the current result/state and waived checks, covers it. A later change voids it, and final approval is still required. Preflight command: \`${definition.preflightCommand}\`.`,
      };
    case 'researcher':
      return {
        name: 'researcher',
        description: definition.description,
        model: (preset?.tier ?? 'flash') as AntigravitySubagentSpec['model'],
        roleTitle: 'Codebase Researcher',
        enableWriteTools: false, // Read-only exploration
        enableMCPTools: false,
        tools,
        workspace: 'inherit',
        instructionSummary: 'Explores codebase, reads files, and surveys architecture with read-only tools.',
      };
    case 'planner':
      return {
        name: 'planner',
        description: definition.description,
        model: (preset?.tier ?? 'pro') as AntigravitySubagentSpec['model'],
        roleTitle: 'Solution Architect & Planner',
        enableWriteTools: false, // Architectural planning only
        enableMCPTools: false,
        tools,
        workspace: 'inherit',
        instructionSummary: 'Develops scoped implementation plans, authors and maintains ADRs and design rationale (an ADR remains Proposed until accepted through the project\'s approval process, and file writes are performed by Implementer after approval), identifies documentation impact (affected artifacts and whether an ADR is needed), and defines test strategies and risk assessments. When project context sets minimumRigor, proposes conversational task rigor and rationale, identifies applicable inherited and mandatory minima, and chooses the narrowest bounded scope satisfying them. A task may raise but never silently lower or remove a minimum. If governance authority for lowering is unspecified, conflicting, or unconfirmed, preserve the minimum and ask Lead; plan approval is not authority to lower it. Does not implement.',
      };
    case 'implementer':
      return {
        name: 'implementer',
        description: definition.description,
        model: (preset?.tier ?? 'flash') as AntigravitySubagentSpec['model'],
        roleTitle: 'Software Implementer',
        enableWriteTools: true, // Writes code and unit tests
        enableMCPTools: false,
        tools,
        workspace: 'inherit',
        instructionSummary: 'Implements approved changes, unit tests, and affected implementation documentation (examples, integration notes, and developer instructions); records an explicit documentation-impact assessment when impact is uncertain or when no documentation changes are needed; escalates material deviations from an approved ADR to Lead instead of silently rewriting an approved ADR or decision. Does not touch remote Git or MCP.',
      };
    case 'reviewer':
      return {
        name: 'reviewer',
        description: definition.description,
        model: (preset?.tier ?? 'pro') as AntigravitySubagentSpec['model'],
        roleTitle: 'Code Reviewer & Quality Gate',
        enableWriteTools: false, // Declarative tools allowlist grants run_command without write_file/edit_file
        enableMCPTools: false,
        tools,
        workspace: 'inherit',
        instructionSummary: 'Runs lint/build/unit checks where available, verifies documentation accuracy, and reports risk-tiered findings with re-run versus judged-from-evidence-only status. Does not modify app or documentation source.\n\n## Risk-tiered review\n\n' + extractReviewerRubric(definition.instructions),
      };
    case 'qa':
      return {
        name: 'qa',
        description: definition.description,
        model: (preset?.tier ?? 'flash') as AntigravitySubagentSpec['model'],
        roleTitle: 'QA & Verification Specialist',
        enableWriteTools: false, // Declarative tools allowlist grants run_command without write_file/edit_file
        enableMCPTools: false,
        tools,
        workspace: 'inherit',
        instructionSummary: 'Runs runtime/E2E verifications, Roborazzi, and device checks. Reports pass/fail findings without modifying application source.',
      };
    case 'lead':
    default:
      return {
        name: 'lead',
        description: definition.description,
        model: 'inherit',
        roleTitle: 'Lead Orchestrator',
        enableWriteTools: true,
        enableMCPTools: true,
        tools,
        workspace: 'inherit',
        instructionSummary: 'Coordinates child subagents, tracks documentation requirements, documentation-impact assessments, and ADR/documentation approval states throughout the conversation and resume checklist, routes Reviewer re-run requests when needed, presents plans to human, and gates consequential actions. When project context sets minimumRigor, Lead states conversational task rigor and rationale, including applicable inherited and mandatory minima, and selects the narrowest bounded scope satisfying them. A task may raise but never silently lower or remove a minimum. If governance authority for lowering is unspecified, conflicting, or unconfirmed, preserve the minimum and ask the human; setup confirmation and task-plan approval are not authority to lower it.',
      };
  }
}

/**
 * Extracts the body of the `## Risk-tiered review` section from the Reviewer instructions.
 * Included in the declarative `reviewer.md` subagent definition.
 */
export function extractReviewerRubric(instructions: string): string {
  const match = /^## Risk-tiered review\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(instructions);
  if (!match) {
    throw new Error('Reviewer instructions are missing the "## Risk-tiered review" section required by the Antigravity Reviewer subagent.');
  }
  return match[1]!.trim();
}

/**
 * Compiles a single declarative Antigravity child subagent Markdown file with YAML frontmatter.
 */
export function compileAntigravitySubagentFile(
  role: NativeRole,
  definition: RoleDefinition,
  preset?: HostRolePreset,
  scope: 'project' | 'global' = 'project'
): AntigravitySubagentArtifact {
  const spec = compileAntigravitySubagentSpec(role, definition, preset);
  const frontmatter = {
    name: spec.name,
    description: spec.description.replace(/[\r\n]+/g, ' ').trim(),
    subagent: true,
    model: spec.model,
    tools: [...spec.tools],
  };
  const yaml = stringifyYaml(frontmatter, { lineWidth: 0 }).trimEnd();
  const content = `---\n${yaml}\n---\n\n# ${spec.roleTitle}\n\n${spec.instructionSummary.trim()}\n`;
  const relativePath = scope === 'project'
    ? `.agents/agents/${spec.name}.md`
    : `agents/${spec.name}.md`;
  return { role: spec.name, relativePath, content };
}

/**
 * Compiles declarative Markdown subagent files for all 7 child roles.
 */
export function compileAntigravitySubagents(
  roles: Record<NativeRole, RoleDefinition>,
  presets: Record<NativeRole, HostRolePreset> = HOST_MODEL_PRESETS.antigravity,
  scope: 'project' | 'global' = 'project'
): AntigravitySubagentArtifact[] {
  return antigravityChildRoles.map(role => compileAntigravitySubagentFile(role, roles[role], presets[role], scope));
}

/**
 * Compiles the Lead rule (.agents/rules/advanced-harness-lead.md)
 * Contains the orchestration contract, human approval gates, and execution constraints
 * referencing the declarative child subagent definitions under `.agents/agents/<role>.md`.
 */
export function compileLeadOrchestrationRule(
  roles: Record<NativeRole, RoleDefinition>,
  presets: Record<NativeRole, HostRolePreset> = HOST_MODEL_PRESETS.antigravity
): AntigravityRuleArtifact {
  const specs = antigravityChildRoles.map(r => compileAntigravitySubagentSpec(r, roles[r], presets[r]));

  const lines: string[] = [
    '# Advanced Harness Lead Orchestrator Rule',
    '',
    'This rule governs the Lead agent when running in Google Antigravity.',
    '',
    '## Human Approval and Workflow Gates',
    '1. **Conversational Approval & Pre-Publication Sequence (Advisory):** Lead presents plans, findings, and publishing checkpoints to the user and waits for explicit human approval before delegating to Implementer or External. Follow this mandatory pre-publication sequence: `Implementer` → `Operator` preflight handoff → `Reviewer` (configured checks, doc review, verification basis) and applicable `QA` → present findings and obtain human accept/discard decisions → scoped fixes, refreshed Operator preflight handoff & affected rechecks → explicit final human publication approval → `External` pushes and opens the PR. Lead must not delegate pushing, or creating or updating a PR by any route (including MCP), to `External` before `Reviewer` (and applicable `QA`) have reported findings and the human has explicitly approved publication. Any later change invalidates the handoff, approval, and any exception. Missing, malformed, inconsistent, stale, blocked, or inconclusive evidence stops publication unless the human gives a quoted, scoped exception naming the current state; waived is not passed. This rule is advisory workflow guidance, not an independently enforced security gate.',
    '2. **No Merging:** Merging pull requests is strictly human-only. External may push and open PRs upon final human approval, but never merges.',
    '3. **Child Subagent Delegation:** Lead coordinates the 7 declarative child subagents (`.agents/agents/<role>.md` in project scope or `~/.gemini/config/agents/<role>.md` in global scope) via `invoke_subagent`. Do not duplicate or override their instructions or re-define them via `define_subagent`.',
    '4. **Documentation & Verification Tracking:** Lead tracks the documentation requirement, documentation-impact assessment, ADR/documentation approval state, and Reviewer check verification basis (**re-run** versus **judged from evidence only**, routing Reviewer re-run requests to an authorized command-running role when Reviewer cannot execute commands) throughout the conversation and in the resume checklist on interruption or lost context.',
    '5. **Project Minimum Rigor:** When project context sets `minimumRigor`, state conversational task rigor and rationale, identify applicable inherited and mandatory minima, and choose the narrowest bounded scope satisfying them. A task may raise but never silently lower or remove a minimum. If governance authority for lowering is unspecified, conflicting, or unconfirmed, preserve the minimum and ask the human. Setup confirmation and task-plan approval are not authority to lower it.',
    '',
    '## Declarative Child Subagents',
    'Delegate only to these declarative child roles:',
    '',
  ];

  for (const s of specs) {
    lines.push(`- **${s.name}**: ${s.description.replace(/[\r\n]+/g, ' ').trim()}`);
  }

  lines.push('');
  lines.push('## Subagent Execution Constraints');
  lines.push('- **Tool Allowlists (Not Verified at Runtime):** Declarative subagent frontmatter configures `tools` per role (`researcher` and `planner`: read-only tools; `external`, `reviewer`, and `qa`: read-only tools plus `run_command` without `write_file`/`edit_file`; `operator` and `implementer`: `write_file`/`edit_file` and `run_command`). Antigravity runtime discovery and `tools` allowlist enforcement are **not verified at runtime**. Furthermore, `run_command` can still modify files (for example via redirects, `sed -i`, or `git checkout`) and is **not a write boundary**; `external`, `reviewer`, and `qa` must never modify application, test, or configuration source.');
  lines.push('- **External:** The ONLY subagent permitted to access MCP tools, GitHub CLI (`gh`), or remote Git pushing. Declarative subagent frontmatter does not express an MCP server/tool allowlist, so External\'s `tools` list contains built-in tools only and MCP exclusivity remains instruction-only.');
  lines.push('- **Operator:** Owns local Git branches, worktrees, and shared `MEMORY.md` (plus approved `AGENTS.md` / `AGENTS.personal.md` consolidation, which requires `write_file`/`edit_file`). Does not edit application code.');
  lines.push('- **Shared locations:** Task worktrees go under `worktreeDirectory` and shared memory is the file at `memoryPath`, both read from the Advanced Harness `project` (or interim `paths`) settings section in `AGENTS.md` or the context file it links. `$HOME/` means the current user\'s home directory on this machine. They are outside the workspace by design: never search the workspace for `MEMORY.md` or create one there. Do not ask about valid configured values. If a location is missing, invalid, or conflicting, stop and ask the human to run `harness:update` or `harness:setup`.');
  lines.push('- **Implementer:** The ONLY subagent permitted to write application, test, and approved documentation source files; records an explicit documentation-impact assessment when impact is uncertain or when no documentation changes are needed, and escalates material deviations from an approved ADR to Lead.');
  lines.push('- **Reviewer / QA:** Execute test and build commands where available to report findings (stating **re-run** versus **judged from evidence only** for each check and verifying documentation accuracy); never modify application or documentation source directly.');
  lines.push('- **Precedence:** Current Human Decision > `AGENTS.md` > `MEMORY.md`.');
  lines.push('');
  const content = lines.join('\n');
  const byteLength = Buffer.byteLength(content, 'utf8');

  if (byteLength > 24000) {
    throw new Error(`Compiled Antigravity Lead rule exceeds 24,000 bytes (${byteLength} bytes).`);
  }

  return {
    path: '.agents/rules/advanced-harness-lead.md',
    content,
  };
}

/**
 * Builds the merge-guard hook command. Antigravity on Windows passes hook command
 * arguments to Node without stripping quotes, so a quoted path resolves as
 * `<cwd>\"<path>"` and every run_command fails (#94). On Windows the path is
 * therefore left unquoted, and a path containing whitespace cannot be expressed
 * safely. Other platforms keep the quoted form, which is unaffected.
 */
export function antigravityMergeGuardCommand(guardScriptPath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') {
    return `node "${guardScriptPath}"`;
  }
  if (/\s/.test(guardScriptPath)) {
    throw new Error(
      `Antigravity merge-guard path contains whitespace: ${guardScriptPath}. ` +
      'Antigravity on Windows does not accept a quoted hook path, so the guard would block every run_command. ' +
      'Install from a location whose path has no spaces.'
    );
  }
  return `node ${guardScriptPath}`;
}

/**
 * Compiles hooks.json with the pre-tool merge guard.
 */
export function compileAntigravityHooks(
  guardScriptPath: string = 'scripts/antigravity-merge-guard.mjs',
  platform: NodeJS.Platform = process.platform
): AntigravityHookConfig {
  return buildAntigravityGuardHooks(antigravityMergeGuardCommand(guardScriptPath, platform));
}

/**
 * The quoted hook command written by earlier harness versions; treated as owned on update.
 */
function compileLegacyAntigravityHooks(guardScriptPath: string, command = `node "${guardScriptPath}"`): AntigravityHookConfig {
  return {
    'gh-pr-merge-guard': {
      enabled: true,
      PreToolUse: [
        {
          matcher: 'run_command',
          hooks: [
            {
              type: 'command',
              command,
              timeout: 10,
            },
          ],
        },
      ],
    },
  };
}

function buildAntigravityGuardHooks(command: string): AntigravityHookConfig {
  return {
    'gh-pr-merge-guard': {
      enabled: true,
      PreToolUse: [
        {
          matcher: 'run_command',
          hooks: [
            {
              type: 'command',
              command,
              timeout: 10,
            },
          ],
        },
        {
          matcher: 'read_file|write_file|edit_file',
          hooks: [
            {
              type: 'command',
              command,
              timeout: 10,
            },
          ],
        },
      ],
    },
  };
}

/**
 * Compiles mcp_config.json from project/global integration selections.
 */
export function compileAntigravityMcpConfig(
  servers: Record<string, { command?: string; args?: string[]; env?: Record<string, string>; url?: string; disabled?: boolean }> = {}
): AntigravityMcpConfig {
  const mcpServers: AntigravityMcpConfig['mcpServers'] = {};

  for (const [id, s] of Object.entries(servers)) {
    mcpServers[id] = {
      ...(s.command ? { command: s.command } : {}),
      ...(s.args ? { args: s.args } : {}),
      ...(s.env ? { env: s.env } : {}),
      ...(s.url ? { url: s.url } : {}),
      disabled: s.disabled ?? false,
    };
  }

  return { mcpServers };
}

/**
 * Compiles a reusable Antigravity workflow skill (SKILL.md) that accepts context
 * from the user's current invocation prompt and asks when required parameters are missing.
 */
export function compileAntigravitySkill(
  id: WorkflowCommandId,
  command: WorkflowCommand,
  scope: 'project' | 'global' = 'project'
): { relativePath: string; content: string } {
  let body = command.body;

  if (command.arguments.mode === 'full') {
    body = body.replace(
      /\$ARGUMENTS/g,
      '<provided in the user\'s current chat invocation prompt; if missing or ambiguous, stop and ask the user before taking action>'
    );
  } else if (id === 'report-defect') {
    body = body.replace(
      /\$1/g,
      '<parent issue key/URL from the user\'s current chat invocation prompt; if missing or ambiguous, stop and ask the user before taking action>'
    );
    body = body.replace(
      /\$2/g,
      '<defect description from the user\'s current chat invocation prompt; if missing or ambiguous, stop and ask the user before taking action>'
    );
  }

  const frontmatter = [
    '---',
    `name: ${id}`,
    `description: ${command.description}`,
    '---',
  ].join('\n');

  const content = `${frontmatter}\n${body.startsWith('\n') ? body.slice(1) : body}`;
  const relativePath = scope === 'project'
    ? `.agents/skills/${id}/SKILL.md`
    : `skills/${id}/SKILL.md`;

  return { relativePath, content };
}

/**
 * Deep equality comparison for JSON-compatible values independent of object key order.
 */
export function isDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!isDeepEqual(a[i], b[i])) return false;
    }
    return true;
  }

  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;

  for (const key of keysA) {
    if (!Object.hasOwn(b as Record<string, unknown>, key)) return false;
    if (!isDeepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false;
  }

  return true;
}

/**
 * A merged Antigravity config file that cannot be planned without overwriting
 * content the harness does not own. Planners attach the file path; installers
 * report it as an actionable message instead of a crash.
 */
export class AntigravityConfigMergeError extends Error {
  path?: string;
  readonly reason: 'malformed' | 'conflict';
  readonly entry: { kind: 'hook' | 'mcp-server'; id: string } | undefined;
  constructor(message: string, reason: 'malformed' | 'conflict', entry?: { kind: 'hook' | 'mcp-server'; id: string }) {
    super(message);
    this.name = 'AntigravityConfigMergeError';
    this.reason = reason;
    this.entry = entry;
  }
}

/**
 * Merges hooks.json while strictly preserving all unrelated hooks and top-level properties.
 * Rejects ambiguous conflicts or malformed JSON before writing.
 */
export function mergeAntigravityHooksConfig(
  existingText: string | undefined,
  guardScriptPath: string,
  priorOwnedContent?: string,
  platform: NodeJS.Platform = process.platform
): AntigravityHookConfig {
  const desiredHook = compileAntigravityHooks(guardScriptPath, platform);

  if (existingText === undefined || !existingText.trim()) {
    return desiredHook;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(existingText);
  } catch (err) {
    throw new AntigravityConfigMergeError(`Malformed existing hooks.json: ${err instanceof Error ? err.message : String(err)}`, 'malformed');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AntigravityConfigMergeError('Invalid hooks.json: top-level value must be a JSON object.', 'malformed');
  }

  const existing = parsed as Record<string, unknown>;

  // Check if gh-pr-merge-guard already exists and conflicts
  if (Object.hasOwn(existing, 'gh-pr-merge-guard')) {
    const existingHook = existing['gh-pr-merge-guard'];
    const matchesDesired = isDeepEqual(existingHook, desiredHook['gh-pr-merge-guard']);

    let priorOwnedGuard: unknown;
    if (priorOwnedContent !== undefined && priorOwnedContent.trim()) {
      try {
        const priorParsed = JSON.parse(priorOwnedContent);
        if (priorParsed && typeof priorParsed === 'object' && !Array.isArray(priorParsed)) {
          priorOwnedGuard = (priorParsed as Record<string, unknown>)['gh-pr-merge-guard'];
        }
      } catch {
        // Ignore unparseable prior evidence
      }
    }
    const matchesPrior = priorOwnedGuard !== undefined && isDeepEqual(existingHook, priorOwnedGuard);
    const matchesLegacy =
      isDeepEqual(existingHook, compileLegacyAntigravityHooks(guardScriptPath)['gh-pr-merge-guard']) ||
      isDeepEqual(existingHook, compileLegacyAntigravityHooks(guardScriptPath, `node ${guardScriptPath}`)['gh-pr-merge-guard']);

    if (!matchesDesired && !matchesPrior && !matchesLegacy) {
      throw new AntigravityConfigMergeError('Conflicting unowned "gh-pr-merge-guard" definition in existing hooks.json; resolve conflict before installation.', 'conflict', { kind: 'hook', id: 'gh-pr-merge-guard' });
    }
  }

  // Preserve all existing keys and set gh-pr-merge-guard
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(existing)) {
    if (k !== 'gh-pr-merge-guard') {
      result[k] = v;
    }
  }
  result['gh-pr-merge-guard'] = desiredHook['gh-pr-merge-guard'];

  return result as AntigravityHookConfig;
}

/**
 * Merges mcp_config.json while strictly preserving all unrelated servers and top-level properties.
 * Rejects ambiguous conflicts or malformed JSON before writing.
 */
export function mergeAntigravityMcpConfig(
  existingText: string | undefined,
  desiredServers: AntigravityMcpConfig['mcpServers'] = {},
  priorOwnedContent?: string
): AntigravityMcpConfig {
  if (existingText === undefined || !existingText.trim()) {
    return compileAntigravityMcpConfig(desiredServers);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(existingText);
  } catch (err) {
    throw new AntigravityConfigMergeError(`Malformed existing mcp_config.json: ${err instanceof Error ? err.message : String(err)}`, 'malformed');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AntigravityConfigMergeError('Invalid mcp_config.json: top-level value must be a JSON object.', 'malformed');
  }

  const existing = parsed as Record<string, unknown>;
  let existingServers: Record<string, unknown> = {};

  if (Object.hasOwn(existing, 'mcpServers')) {
    if (!existing.mcpServers || typeof existing.mcpServers !== 'object' || Array.isArray(existing.mcpServers)) {
      throw new AntigravityConfigMergeError('Invalid mcp_config.json: "mcpServers" property must be a JSON object.', 'malformed');
    }
    existingServers = { ...(existing.mcpServers as Record<string, unknown>) };
  }

  let priorOwnedServers: Record<string, unknown> | undefined;
  if (priorOwnedContent !== undefined && priorOwnedContent.trim()) {
    try {
      const priorParsed = JSON.parse(priorOwnedContent);
      if (priorParsed && typeof priorParsed === 'object' && !Array.isArray(priorParsed) &&
          priorParsed.mcpServers && typeof priorParsed.mcpServers === 'object' && !Array.isArray(priorParsed.mcpServers)) {
        priorOwnedServers = priorParsed.mcpServers as Record<string, unknown>;
      }
    } catch {
      // Ignore unparseable prior evidence
    }
  }

  for (const [id, desired] of Object.entries(desiredServers)) {
    if (Object.hasOwn(existingServers, id)) {
      const current = existingServers[id];
      const matchesDesired = isDeepEqual(current, desired);
      const matchesPrior = priorOwnedServers !== undefined && Object.hasOwn(priorOwnedServers, id) && isDeepEqual(current, priorOwnedServers[id]);
      if (!matchesDesired && !matchesPrior) {
        throw new AntigravityConfigMergeError(`Conflicting unowned MCP server "${id}" in existing mcp_config.json; resolve conflict before installation.`, 'conflict', { kind: 'mcp-server', id });
      }
    }
    existingServers[id] = desired;
  }

  return {
    ...existing,
    mcpServers: existingServers as AntigravityMcpConfig['mcpServers'],
  };
}

/**
 * Returns the source code for the standalone executable antigravity-merge-guard.mjs
 */
export function getAntigravityMergeGuardMjsSource(): string {
  return `#!/usr/bin/env node

/**
 * Antigravity PreToolUse Lifecycle Hook: gh pr merge and destructive Git guard
 *
 * Reads PreToolUse JSON payload from stdin.
 * If the tool is run_command and attempts gh pr merge (or gh.exe pr merge),
 * git reset --hard, git clean, or a force push, responds with a hard DENY decision.
 * Otherwise responds with ALLOW.
 */

import { readFileSync } from 'node:fs';

export function splitCommandSegments(commandLine) {
  const segments = [];
  let current = '';
  let inSingleQuote = false;
  let inDoubleQuote = false;

  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i];

    if (ch === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      current += ch;
      continue;
    }

    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      current += ch;
      continue;
    }

    if (!inSingleQuote && !inDoubleQuote) {
      if (ch === '\\n' || ch === '\\r' || ch === ';') {
        if (current.trim()) segments.push(current.trim());
        current = '';
        continue;
      }
      if (ch === '&' && commandLine[i + 1] === '&') {
        if (current.trim()) segments.push(current.trim());
        current = '';
        i++;
        continue;
      }
      if (ch === '|' && commandLine[i + 1] === '|') {
        if (current.trim()) segments.push(current.trim());
        current = '';
        i++;
        continue;
      }
      if (ch === '|') {
        if (current.trim()) segments.push(current.trim());
        current = '';
        continue;
      }
    }

    current += ch;
  }

  if (current.trim()) segments.push(current.trim());
  return segments;
}

export function tokenizeCommand(segment) {
  const tokens = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let tokenHasContent = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      tokenHasContent = true;
      continue;
    }

    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      tokenHasContent = true;
      continue;
    }

    if (!inSingle && !inDouble && /\\s/.test(ch)) {
      if (tokenHasContent || current.length > 0) {
        tokens.push(current);
        current = '';
        tokenHasContent = false;
      }
      continue;
    }

    if (inDouble && ch === '\\\\' && i + 1 < segment.length) {
      const next = segment[i + 1];
      if (next === '"' || next === '\\\\') {
        current += next;
        i++;
        tokenHasContent = true;
        continue;
      }
    }

    if (!inSingle && !inDouble && ch === '\\\\' && i + 1 < segment.length) {
      const next = segment[i + 1];
      if (/\\s|['"]/.test(next)) {
        current += next;
        i++;
        tokenHasContent = true;
        continue;
      }
    }

    current += ch;
    tokenHasContent = true;
  }

  if (tokenHasContent || current.length > 0) {
    tokens.push(current);
  }

  return tokens;
}

export function commandInvocations(commandLine) {
  const invocations = [];
  for (const segment of splitCommandSegments(commandLine)) {
    let tokens = tokenizeCommand(segment);
    if (!tokens.length) continue;
    if (tokens[0].startsWith('(')) {
      tokens[0] = tokens[0].slice(1);
      if (!tokens[0]) tokens.shift();
    }
    if (tokens.length && tokens[tokens.length - 1].endsWith(')')) {
      tokens[tokens.length - 1] = tokens[tokens.length - 1].slice(0, -1);
      if (!tokens[tokens.length - 1]) tokens.pop();
    }
    let startIdx = 0;
    while (startIdx < tokens.length) {
      const t = tokens[startIdx];
      if (t === '&' || t === '.' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || ['env', 'command', 'nohup', 'exec'].includes(t.toLowerCase())) {
        startIdx++;
        continue;
      }
      break;
    }
    if (startIdx < tokens.length) invocations.push(tokens.slice(startIdx));
  }
  return invocations;
}

const gitOptionsWithValue = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env'];

export function isDestructiveGitInvocation(tokens) {
  const base = (tokens[0] || '').toLowerCase().replace(/\\\\/g, '/').split('/').pop() || '';
  if (base !== 'git' && base !== 'git.exe') return false;
  let index = 1;
  while (index < tokens.length && tokens[index].startsWith('-')) {
    index += gitOptionsWithValue.includes(tokens[index]) ? 2 : 1;
  }
  const subcommand = (tokens[index] || '').toLowerCase();
  const args = tokens.slice(index + 1);
  if (subcommand === 'clean') return true;
  if (subcommand === 'reset') return args.includes('--hard');
  if (subcommand === 'push') {
    return args.some(arg => arg === '--force' || arg.startsWith('--force-with-lease') || arg === '--force-if-includes'
      || /^-[A-Za-z]*f[A-Za-z]*$/.test(arg) || (arg.startsWith('+') && arg.length > 1));
  }
  return false;
}

export function isDestructiveGitCommand(commandLine) {
  if (!commandLine || typeof commandLine !== 'string') return false;
  return commandInvocations(commandLine).some(isDestructiveGitInvocation);
}

function isGhExecutable(token) {
  const normalized = token.toLowerCase().replace(/\\\\/g, '/');
  const base = normalized.split('/').pop() || '';
  return base === 'gh' || base === 'gh.exe';
}

export function isGhPrMergeCommand(commandLine) {
  if (!commandLine || typeof commandLine !== 'string') {
    return false;
  }

  const segments = splitCommandSegments(commandLine);

  for (const segment of segments) {
    let tokens = tokenizeCommand(segment);
    if (!tokens.length) continue;

    if (tokens[0].startsWith('(')) {
      tokens[0] = tokens[0].slice(1);
      if (!tokens[0]) tokens.shift();
    }
    if (tokens.length && tokens[tokens.length - 1].endsWith(')')) {
      tokens[tokens.length - 1] = tokens[tokens.length - 1].slice(0, -1);
      if (!tokens[tokens.length - 1]) tokens.pop();
    }
    if (!tokens.length) continue;

    let startIdx = 0;
    while (startIdx < tokens.length) {
      const t = tokens[startIdx];
      if (t === '&' || t === '.') {
        startIdx++;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
        startIdx++;
        continue;
      }
      const lower = t.toLowerCase();
      if (['env', 'command', 'nohup', 'exec'].includes(lower)) {
        startIdx++;
        continue;
      }
      break;
    }

    if (startIdx >= tokens.length) continue;

    const exeToken = tokens[startIdx];
    if (!isGhExecutable(exeToken)) {
      continue;
    }

    const verbs = [];
    let skipNext = false;

    for (let i = startIdx + 1; i < tokens.length; i++) {
      const tok = tokens[i];

      if (skipNext) {
        skipNext = false;
        continue;
      }

      if (['-R', '--repo', '-h', '--hostname'].includes(tok)) {
        skipNext = true;
        continue;
      }

      if (tok.startsWith('-')) {
        continue;
      }

      verbs.push(tok.toLowerCase());
    }

    if (verbs.length >= 2 && verbs[0] === 'pr' && verbs[1] === 'merge') {
      return true;
    }
  }

  return false;
}

export function isSensitivePath(filePath) {
  const normalized = filePath.replace(/\\\\/g, '/').trim();
  if (!normalized) return false;
  return [
    /\\.jks$/i,
    /\\.keystore$/i,
    /(?:^|\\/)(?:[^/]*[-._])?local\\.properties$/i,
    /(?:^|\\/)(?:[^/]*[-._])?google-services\\.json$/i,
    /(?:^|\\/)(?:[^/]*[-._])?signing\\.properties$/i,
    /\\.pem$/i,
    /\\.key$/i,
    /(?:^|\\/)\\.ssh\\//i,
    /(?:^|\\/)\\.aws\\/credentials$/i,
    /(?:^|\\/)\\.config\\/gh\\/hosts\\.yml$/i,
  ].some(pattern => pattern.test(normalized));
}

export function evaluatePreToolUse(payload) {
  const toolName = payload?.toolCall?.name;
  const cmd = payload?.toolCall?.args?.CommandLine;

  if (toolName === 'run_command' && typeof cmd === 'string') {
    if (isGhPrMergeCommand(cmd)) {
      return {
        decision: 'deny',
        reason: 'Direct merge via "gh pr merge" is denied by policy. A human must merge on GitHub.',
      };
    }
    if (isDestructiveGitCommand(cmd)) {
      return {
        decision: 'deny',
        reason: 'Destructive Git (reset --hard, clean, force push) is denied by policy. A human must run it.',
      };
    }
  }

  if (toolName === 'read_file' || toolName === 'write_file' || toolName === 'edit_file') {
    const args = payload?.toolCall?.args;
    const targetPath = args?.Path ?? args?.path ?? args?.filePath;
    if (typeof targetPath === 'string' && isSensitivePath(targetPath)) {
      return {
        decision: 'deny',
        reason: 'Access to sensitive signing or credential path is denied by policy.',
      };
    }
  }

  return { decision: 'allow' };
}

// CLI execution when run directly
try {
  const input = readFileSync(0, 'utf8');
  const payload = JSON.parse(input);
  const result = evaluatePreToolUse(payload);
  process.stdout.write(JSON.stringify(result) + '\\n');
} catch {
  process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\\n');
}
`;
}
