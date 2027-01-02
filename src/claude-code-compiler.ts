import { stringify as stringifyYaml } from 'yaml';
import { nativeRoles, type NativeRole } from './native-role-types.ts';
import type { Capability, CapabilityPolicy, CapabilityRule } from './capability-policy.ts';
import type { RoleDefinition } from './role-definitions.ts';
import type { WorkflowCommand } from './workflow-commands.ts';
import { HOST_MODEL_PRESETS } from './host-registry.ts';
import type { ReceiptProfile } from './receipt-lineage.ts';
import { claudeGuardrailDenyRules } from './security-guardrails.ts';
import { claudeMcpToolEntry, emptyClaudeMcpSelection, validateClaudeMcpSelection, type ClaudeMcpSelection } from './claude-mcp.ts';
import {
  agentBeforeOf,
  hasSettingsKey,
  migratedSettingsOwnership,
  parseSettingsText,
  ruleStringsOf,
  settingsCategories,
  settingsRuleKey,
  type ClaudeSettingsAgentBefore,
  type ClaudeSettingsOwnership,
  type OwnedSettingsRules,
  type SettingsCategory,
} from './claude-settings-ownership.ts';

/**
 * Pure Claude Code compilation. Every mapping here is fail-closed: a capability is granted
 * only when the source policy grants it for the whole role, and anything that cannot be
 * represented exactly is withheld and reported. Nothing here proves runtime enforcement.
 */

export const claudeManagedTools = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'WebFetch', 'WebSearch', 'AskUserQuestion', 'Agent'] as const;
export const claudeChildRoles: readonly NativeRole[] = ['operator', 'external', 'researcher', 'planner', 'implementer', 'reviewer', 'qa'];

export const claudeMarkers = {
  start: '<!-- advanced-harness:lead:start -->',
  end: '<!-- advanced-harness:lead:end -->',
  reference: '@AGENTS.md',
} as const;

/** A marked CLAUDE.md block (#281, ADR-0021 D3). The Lead block and the solo block never coexist in one file. */
export interface ClaudeMarkerPair { readonly start: string; readonly end: string }
export const claudeSoloMarkers: ClaudeMarkerPair = {
  start: '<!-- advanced-harness:solo:start -->',
  end: '<!-- advanced-harness:solo:end -->',
};
const isSoloMarkers = (markers: ClaudeMarkerPair): boolean => markers.start === claudeSoloMarkers.start;

export const claudeMergeDeny = ['Bash(gh pr merge)', 'Bash(gh pr merge *)', 'Bash(gh.exe pr merge)', 'Bash(gh.exe pr merge *)'] as const;
/**
 * #200 / ADR-005: the only per-role exception to withholding Bash. Operator's shell deny patterns,
 * keyed by how Claude Code can represent them. 'project-settings' patterns become project deny rules,
 * which are safe for every role. 'advisory' patterns are instruction only and are not enforced.
 * The exception applies only while Operator's shell denies exactly match this set, with a base shell
 * effect of ask: any missing or extra deny pattern, another role, or another base effect withholds Bash.
 */
export const claudeOperatorShellDenies = {
  'git fetch *--upl*': 'project-settings',
  'git fetch -u*': 'project-settings',
  'git fetch * -u*': 'project-settings',
  'git push *': 'advisory',
  'git pull *': 'advisory',
  'git clone *': 'advisory',
  'gh *': 'advisory',
} as const;
export const claudeOperatorPromotedDeny: readonly string[] = Object.entries(claudeOperatorShellDenies)
  .filter(([, mode]) => mode === 'project-settings')
  .map(([pattern]) => `Bash(${pattern})`);
/** Project-level deny rules apply to every session and subagent, so they are safe to share: merge guard, security guardrails, and the promoted Operator fetch denies. */
export const claudeSettingsDeny: readonly string[] = [...claudeMergeDeny, ...claudeGuardrailDenyRules(), ...claudeOperatorPromotedDeny];
/** Prompt (never allow) for reads of environment files, matching the source *.env / *.env.* ask rules. */
export const claudeSettingsAsk = ['Read(./.env)', 'Read(./.env.*)', 'Read(**/.env)', 'Read(**/.env.*)'] as const;

const mergePattern = /^gh(?:\.exe)? pr merge(?: \*)?$/;

/** Subagent `model` aliases documented by Claude Code; any other valid value is treated as a full model ID. */
export const claudeModelAliases = ['sonnet', 'opus', 'haiku', 'inherit'] as const;

/** Syntax check only: Claude Code exposes no model catalog here, so availability is never established. */
export function isClaudeModelValue(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 100 && /^[A-Za-z0-9][A-Za-z0-9._:@[\]-]*$/.test(value);
}

export const claudePresetModels = (): Record<NativeRole, string> =>
  Object.fromEntries(nativeRoles.map(role => [role, HOST_MODEL_PRESETS['claude-code'][role].model])) as Record<NativeRole, string>;

export interface ClaudeRoleMapping {
  role: NativeRole;
  tools: string[];
  disallowedTools: string[];
  /** Exact or stricter translations, for disclosure only. */
  mapped: string[];
  /** Source rules with no verified Claude equivalent; the affected tool or identity is withheld. */
  unsupported: string[];
  /** Source deny rules that Claude Code cannot enforce for this role; instruction only, disclosed rather than enforced. */
  advisory: string[];
}

const capabilityTools: Partial<Record<Capability, readonly string[]>> = {
  'file.read': ['Read'],
  'file.find': ['Glob'],
  'file.search': ['Grep'],
  'file.edit': ['Edit', 'Write'],
  'shell.run': ['Bash'],
  'web.fetch': ['WebFetch'],
  'web.search': ['WebSearch'],
  'user.question': ['AskUserQuestion'],
};

const unmappedCapabilities: readonly Capability[] = ['code-mode.execute'];

function isGranted(effect: string): boolean {
  return effect === 'allow' || effect === 'ask';
}

/** Ordered-last-match over whole-capability rules gives the base decision for the role. */
function baseEffect(rules: readonly CapabilityRule[], capability: Capability): 'allow' | 'ask' | 'deny' {
  let effect: 'allow' | 'ask' | 'deny' = 'deny';
  for (const rule of rules) {
    if ((rule.capability === 'all' || rule.capability === capability) && rule.resource.kind === 'all') effect = rule.effect;
  }
  return effect;
}

export function mapClaudeRolePolicy(role: NativeRole, policy: CapabilityPolicy, mcp: ClaudeMcpSelection = emptyClaudeMcpSelection()): ClaudeRoleMapping {
  const rules = policy.rules;
  validateClaudeMcpSelection(mcp);
  const granted = new Set<string>();
  const mapped: string[] = [];
  const unsupported: string[] = [];
  const advisory: string[] = [];
  const deniedPatterns = new Map<Capability, string[]>();
  const unrepresentedGrants = new Map<Capability, string[]>();
  const addPatternValue = (target: Map<Capability, string[]>, capability: Capability, value: string) => {
    target.set(capability, [...(target.get(capability) ?? []), value]);
  };

  for (const capability of Object.keys(capabilityTools) as Capability[]) {
    const tools = capabilityTools[capability]!;
    const base = baseEffect(rules, capability);
    const patterns = rules.filter(rule => rule.capability === capability && rule.resource.kind === 'native-pattern');
    let withheld = false;
    // ADR-005 exception lines are held until Bash is known to be granted, so a withheld Bash never discloses them.
    const exceptionMapped: string[] = [];
    const exceptionAdvisory: string[] = [];
    const matchedOperatorDenies = new Set<string>();
    for (const pattern of patterns) {
      const value = pattern.resource.kind === 'native-pattern' ? pattern.resource.value : '';
      if (capability === 'shell.run' && pattern.effect === 'deny' && mergePattern.test(value)) {
        mapped.push(`${role}: shell "${value}" deny is enforced by project settings (${claudeMergeDeny.join(', ')}).`);
        continue;
      }
      if (capability === 'file.read' && pattern.effect === 'ask' && /^\*\.env(\.\*)?$/.test(value)) {
        mapped.push(`${role}: read "${value}" ask is enforced by project settings (prompt on Read).`);
        continue;
      }
      // ADR-005: Operator's listed shell denies, and only while its base shell effect is ask. Anything else falls through and withholds Bash.
      if (role === 'operator' && capability === 'shell.run' && pattern.effect === 'deny' && base === 'ask' && Object.prototype.hasOwnProperty.call(claudeOperatorShellDenies, value)) {
        matchedOperatorDenies.add(value);
        const mode = claudeOperatorShellDenies[value as keyof typeof claudeOperatorShellDenies];
        if (mode === 'project-settings') exceptionMapped.push(`${role}: shell "${value}" deny is enforced by project settings (Bash(${value})).`);
        else exceptionAdvisory.push(`${role}: shell "${value}" deny is instruction only; Claude Code does not enforce it.`);
        continue;
      }
      if (pattern.effect === 'deny') {
        if (isGranted(base)) {
          withheld = true;
          addPatternValue(deniedPatterns, capability, value);
        }
        continue;
      }
      // An allow or ask exception: Claude prompts for the whole tool, which is never looser than the source.
      if (isGranted(base)) {
        mapped.push(`${role}: ${capability} ${pattern.effect} "${value}" downgraded to Claude default prompt (stricter).`);
      } else {
        withheld = true;
        addPatternValue(unrepresentedGrants, capability, value);
      }
    }
    // ADR-005 fail closed: the exception needs every listed deny present; a missing listed deny withholds Bash.
    if (role === 'operator' && capability === 'shell.run' && base === 'ask') {
      const missing = Object.keys(claudeOperatorShellDenies).filter(key => !matchedOperatorDenies.has(key));
      if (missing.length) {
        withheld = true;
        unsupported.push(`${role}: shell.run deny patterns no longer match the ADR-005 exception list (missing: ${missing.join(', ')}); Bash withheld.`);
      }
    }
    if (isGranted(base) && !withheld) {
      for (const tool of tools) granted.add(tool);
      mapped.push(...exceptionMapped);
      advisory.push(...exceptionAdvisory);
    }
  }
  for (const [capability, values] of deniedPatterns) {
    unsupported.push(`${role}: ${capability} deny patterns (${values.join(', ')}) cannot be scoped per role in Claude Code; ${capabilityTools[capability]!.join('/')} withheld.`);
  }
  for (const [capability, values] of unrepresentedGrants) {
    unsupported.push(`${role}: ${capability} exception patterns (${values.join(', ')}) have no base grant and cannot be represented; ${capabilityTools[capability]!.join('/')} withheld.`);
  }

  if (rules.some(rule => rule.capability === 'directory.external' && rule.effect !== 'deny')) {
    mapped.push(`${role}: directory.external ask has no Claude binding; Claude default external-path prompting applies (unverified).`);
  }

  // #279: MCP is External-only. External needs an explicit installer selection AND a granted mcp.tool base effect.
  const mcpGranted = isGranted(baseEffect(rules, 'mcp.tool'));
  const mcpExternal = role === 'external' && mcpGranted && mcp.servers.length > 0;
  if (mcpExternal) {
    mapped.push(`${role}: mcp.tool exposed only through the selected MCP server prefixes (${mcp.servers.map(claudeMcpToolEntry).join(', ')}); read-only allow rules are written to settings.`);
  } else if (role === 'external' && mcp.servers.length > 0) {
    unsupported.push(`${role}: MCP servers selected (${mcp.servers.join(', ')}) but mcp.tool is not granted to External; no MCP access is granted.`);
  } else if (rules.some(rule => rule.capability === 'mcp.tool' && rule.effect !== 'deny')) {
    unsupported.push(role === 'external'
      ? `${role}: mcp.tool has no MCP server selected at install; no MCP access is granted.`
      : `${role}: mcp.tool is External-only; no MCP access is granted to this role.`);
  }

  for (const capability of unmappedCapabilities) {
    if (rules.some(rule => rule.capability === capability && rule.effect !== 'deny')) {
      unsupported.push(`${role}: ${capability} has no verified Claude tool identity; not mapped (no Code Mode access is granted).`);
    }
  }

  if (rules.some(rule => rule.capability === 'skill.load' && rule.effect !== 'deny')) {
    unsupported.push(`${role}: skill.load has no verified Claude per-skill binding; per-role procedure-skill scoping is not mapped (procedure skills follow Claude Code defaults, unverified).`);
  }

  const delegates = rules
    .filter(rule => rule.capability === 'agent.delegate' && rule.effect === 'allow' && rule.resource.kind === 'native-pattern')
    .map(rule => rule.resource.kind === 'native-pattern' ? rule.resource.value : '')
    .filter(value => (claudeChildRoles as readonly string[]).includes(value));
  const uniqueDelegates = [...new Set(delegates)];
  const delegateSpec = uniqueDelegates.length ? `Agent(${uniqueDelegates.join(', ')})` : undefined;
  const delegateOnlyRules = rules.filter(rule => rule.capability === 'agent.delegate' && rule.effect !== 'deny' && !(rule.resource.kind === 'native-pattern' && (claudeChildRoles as readonly string[]).includes(rule.resource.value)));
  if (delegateOnlyRules.length) unsupported.push(`${role}: agent.delegate rules naming non-child targets are not mapped.`);

  const ordered = claudeManagedTools.filter(tool => tool !== 'Agent' && granted.has(tool));
  const mcpTools = mcpExternal ? mcp.servers.map(claudeMcpToolEntry) : [];
  const tools = [...ordered, ...mcpTools, ...(delegateSpec ? [delegateSpec] : [])];
  const allowedNames = new Set(tools.map(tool => tool.replace(/\(.*$/, '')));
  const disallowedTools: string[] = claudeManagedTools.filter(tool => !allowedNames.has(tool));
  // Every non-External role is denied all MCP tools, whether or not a server is selected (ADR-013).
  if (role !== 'external') disallowedTools.push('mcp__*');
  return { role, tools, disallowedTools, mapped, unsupported, advisory };
}

export function compileClaudeSubagentFile(
  role: NativeRole,
  definition: RoleDefinition,
  mapping: ClaudeRoleMapping,
  model: string = HOST_MODEL_PRESETS['claude-code'][role].model
): string {
  if (!isClaudeModelValue(model)) throw new Error(`Invalid Claude Code model for ${role}. No files were changed.`);
  const frontmatter: Record<string, unknown> = {
    name: role,
    description: definition.description,
    tools: mapping.tools.join(', '),
  };
  if (mapping.disallowedTools.length) frontmatter.disallowedTools = mapping.disallowedTools.join(', ');
  frontmatter.model = model;
  const preface = role === 'lead'
    ? 'Lead for this Claude Code project. Delegate only to the named child agents and follow the project AGENTS.md.'
    : 'Generated advanced-harness subagent. Tool availability is limited to the frontmatter tools list; tools not listed are unavailable by design.';
  return `---\n${stringifyYaml(frontmatter, { lineWidth: 0 }).trimEnd()}\n---\n\n${preface}\n\n${definition.instructions.trim()}\n`;
}

export function compileClaudeCommandFile(command: WorkflowCommand): string {
  return `---\n${stringifyYaml({ description: command.description }, { lineWidth: 0 }).trimEnd()}\n---\n${command.body}`;
}

export function compileClaudeLeadBlock(mappings: Record<NativeRole, ClaudeRoleMapping>, models: Record<NativeRole, string> = claudePresetModels(), scope: 'project' | 'global' = 'project'): string {
  const dir = scope === 'global' ? '~/.claude/' : '.claude/';
  const lines = [
    '## Advanced Harness Lead orchestration',
    '',
    scope === 'global'
      ? 'Claude Code sessions run as Lead (`~/.claude/agents/lead.md`) unless a project selects another agent. Lead coordinates only these child subagents:'
      : 'This project session runs as Lead (`.claude/agents/lead.md`). Lead coordinates only these child subagents:',
    '',
    '| Agent | Model | Scope |',
    '| :--- | :--- | :--- |',
    ...claudeChildRoles.map(role => `| \`${role}\` | \`${models[role]}\` | ${mappings[role].tools.join(', ') || 'no tools'} |`),
    '',
    '- Present the latest plan and wait for explicit human approval in this conversation before implementation or publishing delegation.',
    ...(scope === 'global' ? ["- Read the current project's `AGENTS.md` and its referenced context before bootstrap or planning; this user-level file cannot import it."] : []),
    `- Never merge pull requests. \`gh pr merge\` is denied in \`${dir}settings.json\`.`,
    '- Do not substitute agents or models silently. Ask the human when a required child capability is missing.',
    '- MCP on Claude Code: only External may use the MCP servers the human selected at install (mcp__<server>__* tools, with read-only allow rules the human typed). Every other role denies all MCP tools. No server or tool is discovered or guessed. MCP service aliases (Jira, GitHub, Figma, Stitch) are not mapped by name, and Code Mode is withheld.',
    '- Not mapped to Claude Code (withheld, not verified): per-role shell scoping. Implementer, Reviewer, and QA have no Bash tool. Operator has Bash for local Git and worktrees; its `git push`, `git pull`, `git clone`, and `gh` denies are advisory, not enforced: route remote Git and GitHub work to External.',
    '- Per-role procedure-skill scoping (`skill.load`) is not mapped to Claude Code; the harness does not configure or restrict skill loading for any role on Claude Code (including operator, external, and researcher), and Claude Code skill enforcement is unverified.',
    '- Claude Code runtime behavior (agent discovery, `agent: lead`, `Agent(...)` delegation, model aliases, and mcp__<server>__* wildcard tool matching or the mcp__* deny) is not runtime-verified by this harness.',
  ];
  return lines.join('\n');
}

/** includeReference adds the @AGENTS.md import; a global ~/.claude/CLAUDE.md omits it (it would resolve under ~/.claude). */
/** Fail closed (#281): a CLAUDE.md that already holds the other profile's block is not merged. */
function assertOtherProfileAbsent(text: string, markers: ClaudeMarkerPair): void {
  const other = isSoloMarkers(markers) ? claudeMarkers : claudeSoloMarkers;
  if (text.includes(other.start) || text.includes(other.end)) {
    throw new Error(isSoloMarkers(markers)
      ? 'CLAUDE.md has advanced-harness Lead (8-role) markers; the solo profile does not replace them. Uninstall the 8-role install first. No files were changed.'
      : 'CLAUDE.md has advanced-harness solo markers; the 8-role profile does not replace them. Uninstall the solo install first. No files were changed.');
  }
}

export function mergeClaudeMemory(existing: string | undefined, block: string, includeReference = true, markers: ClaudeMarkerPair = claudeMarkers): string {
  const { start, end } = markers;
  const { reference } = claudeMarkers;
  const label = isSoloMarkers(markers) ? 'solo' : 'Lead';
  const fullBlock = `${start}\n${block.trimEnd()}\n${end}`;
  if (existing !== undefined) assertOtherProfileAbsent(existing, markers);
  if (existing === undefined || existing.trim() === '') return includeReference ? `${fullBlock}\n\n${reference}\n` : `${fullBlock}\n`;
  const starts = existing.split(start).length - 1;
  const ends = existing.split(end).length - 1;
  if (starts !== ends || starts > 1) throw new Error(`CLAUDE.md has malformed or duplicate advanced-harness ${label} markers; resolve them manually. No files were changed.`);
  let text: string;
  if (starts === 1) {
    const from = existing.indexOf(start), to = existing.indexOf(end);
    if (to < from) throw new Error(`CLAUDE.md advanced-harness ${label} markers are out of order; resolve them manually. No files were changed.`);
    text = existing.slice(0, from) + fullBlock + existing.slice(to + end.length);
  } else {
    text = `${existing.replace(/\s+$/, '')}\n\n${fullBlock}\n`;
  }
  if (includeReference && !text.split(/\r?\n/).some(line => line.trim() === reference)) text = `${text.replace(/\s+$/, '')}\n\n${reference}\n`;
  return text;
}

/** Trimmed text between the Lead markers, or undefined when the markers are absent or out of order. */
export function extractClaudeLeadBlock(text: string, markers: ClaudeMarkerPair = claudeMarkers): string | undefined {
  const { start, end } = markers;
  const from = text.indexOf(start);
  if (from < 0) return undefined;
  const to = text.indexOf(end, from + start.length);
  if (to < 0) return undefined;
  return text.slice(from + start.length, to).trim();
}

/** The settings prior to a merge (#295): fresh (no evidence), a receipt's ownership, or a migration from a receipt without the field. */
export type SettingsPrior =
  | { kind: 'fresh' }
  | { kind: 'receipt'; baseline: string | undefined; ownership: ClaudeSettingsOwnership }
  /** `mcpAllow` is the head receipt's recorded MCP allow rules (claudeMcp.allow), attributed when not in the baseline (F4). */
  | { kind: 'migrate'; baseline: string | undefined; firstInstalled: string | undefined; mcpAllow?: string[] };

export type SettingsMerge = {
  text: string;
  ownership: ClaudeSettingsOwnership;
  /** Owned entries removed because they are no longer desired, as "permissions.<category>: <rule>". */
  retired: string[];
  /**
   * Allow rules tidied this merge: repeated or padded copies of a desired or owned rule replaced by one clean copy,
   * as "permissions.allow: <rule> (tidied from ...)". Disclosed before confirmation (#295).
   */
  tidied: string[];
  /** Migration only: current entries the harness did not attribute, kept as user content. */
  notAttributed: string[];
};

/**
 * Merges harness-owned settings into .claude/settings.json and returns the ownership to record (#295, ADR-016).
 * Only entries the prior ownership names are retired; a desired rule is added when missing and is owned only when
 * the merge added it (not present in the current text and not in the baseline). Pre-existing entries are never
 * claimed. Allow rules compare trimmed (settingsRuleKey): every copy of a retired allow rule is removed, and the copies
 * of a desired allow rule are tidied into one clean copy (#295). Only a copy the harness owns or adds is claimed; a
 * rule the user already had, padded or not, is never claimed, and a baseline copy that differs only by whitespace
 * still counts as pre-existing.
 * The file is serialized with JSON.stringify, as before.
 */
export function mergeClaudeSettingsWithOwnership(existing: string | undefined, selection: ClaudeMcpSelection = emptyClaudeMcpSelection(), prior: SettingsPrior = { kind: 'fresh' }, profile: ReceiptProfile = '8-role'): SettingsMerge {
  const checked = validateClaudeMcpSelection(selection);
  let parsed: unknown = {};
  if (existing !== undefined && existing.trim() !== '') {
    try { parsed = JSON.parse(existing); } catch { throw new Error('.claude/settings.json is not strict JSON; resolve it manually. No files were changed.'); }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('.claude/settings.json root must be a JSON object. No files were changed.');
  const settings = parsed as Record<string, unknown>;
  // Solo (#281, ADR-0021 D3) never writes an agent key, so any existing one stops the merge before a write.
  if (profile === 'solo') {
    if (settings.agent !== undefined) throw new Error('.claude/settings.json already sets an agent key; the solo profile never writes one and will not change it. No files were changed.');
  } else if (settings.agent !== undefined && settings.agent !== 'lead') {
    throw new Error('.claude/settings.json already selects a different default agent; resolve it intentionally. No files were changed.');
  }
  const baseline: Record<string, unknown> = prior.kind === 'fresh' ? structuredClone(settings) : parseSettingsText(prior.baseline);
  const desired: OwnedSettingsRules = { deny: [...claudeSettingsDeny], ask: [...claudeSettingsAsk], allow: [...checked.allow] };

  let agentBefore: ClaudeSettingsAgentBefore;
  let previousOwned: OwnedSettingsRules;
  let previousCreated: string[];
  if (prior.kind === 'receipt') {
    agentBefore = structuredClone(prior.ownership.agentBefore);
    previousOwned = structuredClone(prior.ownership.owned);
    previousCreated = [...prior.ownership.createdKeys];
  } else if (prior.kind === 'migrate') {
    const migrated = migratedSettingsOwnership(baseline, prior.firstInstalled === undefined ? undefined : parseSettingsText(prior.firstInstalled), desired, prior.mcpAllow ?? []);
    agentBefore = agentBeforeOf(baseline);
    previousOwned = migrated.owned;
    previousCreated = migrated.createdKeys;
  } else {
    agentBefore = agentBeforeOf(baseline);
    previousOwned = { deny: [], ask: [], allow: [] };
    previousCreated = [];
  }

  if (profile === '8-role') settings.agent = 'lead';
  const permissionsAbsent = settings.permissions === undefined;
  const permissions = settings.permissions === undefined ? {} : settings.permissions;
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) throw new Error('.claude/settings.json permissions must be a JSON object. No files were changed.');
  const rules = permissions as Record<string, unknown>;
  // A non-array category cannot be merged without overwriting the user's value, so the merge stops before any write (#295 F6).
  for (const category of settingsCategories) {
    if (rules[category] !== undefined && !Array.isArray(rules[category])) throw new Error(`.claude/settings.json permissions.${category} must be a JSON array. No files were changed.`);
  }
  const absentInLive: Record<SettingsCategory, boolean> = { deny: rules.deny === undefined, ask: rules.ask === undefined, allow: rules.allow === undefined };
  const hadAllow = rules.allow !== undefined;
  const working: Record<SettingsCategory, unknown[]> = {
    deny: Array.isArray(rules.deny) ? [...rules.deny] : [],
    ask: Array.isArray(rules.ask) ? [...rules.ask] : [],
    allow: Array.isArray(rules.allow) ? [...rules.allow] : [],
  };
  const owned: OwnedSettingsRules = { deny: [], ask: [], allow: [] };
  const retired: string[] = [];
  const tidied: string[] = [];
  for (const category of settingsCategories) {
    const list = working[category];
    // Allow rules are tidied (trimmed identity, every copy); deny and ask keep their exact one-occurrence behavior (#295).
    const collapse = category === 'allow';
    const key = (rule: string) => settingsRuleKey(category, rule);
    const isCopy = (item: unknown, k: string) => typeof item === 'string' && key(item) === k;
    const baselineKeys = new Set(ruleStringsOf(baseline, category).map(key));
    const previousKeys = new Set(previousOwned[category].map(key));
    const desiredKeys = new Set(desired[category].map(key));
    // Retire owned rules that are no longer desired. Allow: every copy goes, padded or repeated. Deny and ask: one
    // exact occurrence. Hand-added rules under the same prefix are never matched.
    for (const rule of previousOwned[category]) {
      const k = key(rule);
      if (desiredKeys.has(k)) continue;
      for (let i = 0; i < list.length; ) {
        if (!isCopy(list[i], k)) { i++; continue; }
        const copy = list[i] as string;
        list.splice(i, 1);
        retired.push(`permissions.${category}: ${copy === k ? k : `${k} (copy written as ${JSON.stringify(copy)})`}`);
        if (!collapse) break;
      }
    }
    // Desired rules: one clean copy in the live list. Copies of an allow rule collapse into one; only a copy the
    // harness owns or adds is claimed, and a rule already in the baseline (trimmed) is never claimed.
    for (const rule of desired[category]) {
      const k = key(rule);
      const copies = list.flatMap((item, i) => (isCopy(item, k) ? [i] : []));
      if (!copies.length) {
        list.push(rule);
      } else if (collapse) {
        const originals = copies.map(i => list[i] as string);
        if (copies.length > 1 || originals[0] !== rule) {
          list[copies[0]!] = rule;
          for (const i of copies.slice(1).reverse()) list.splice(i, 1);
          tidied.push(`permissions.${category}: ${rule} (tidied from ${originals.map(original => JSON.stringify(original)).join(', ')})`);
        }
      }
      // Owned when the rule was already owned (kept or re-added after a user deletion), or when this merge adds it
      // (no copy was in the live text). A copy the user already had is never claimed.
      const claimed = !baselineKeys.has(k) && (previousKeys.has(k) || copies.length === 0);
      if (claimed && !owned[category].includes(k)) owned[category].push(k);
    }
  }
  rules.deny = working.deny;
  rules.ask = working.ask;
  if (working.allow.length || hadAllow) rules.allow = working.allow;
  settings.permissions = rules;

  // Created keys: earlier evidence is kept; a key is newly created only when it was absent in the live text and in the baseline.
  const createdKeys = [...previousCreated];
  const createdNow: [string, boolean][] = [
    ['permissions', permissionsAbsent],
    ['permissions.deny', absentInLive.deny],
    ['permissions.ask', absentInLive.ask],
    ['permissions.allow', absentInLive.allow && rules.allow !== undefined],
  ];
  for (const [key, wasAbsent] of createdNow) {
    if (wasAbsent && !createdKeys.includes(key) && !hasSettingsKey(baseline, key)) createdKeys.push(key);
  }

  const result: SettingsMerge = {
    text: JSON.stringify(settings, null, 2) + '\n',
    ownership: { agentBefore, owned, createdKeys },
    retired,
    tidied,
    notAttributed: [],
  };
  if (prior.kind === 'migrate') {
    for (const category of settingsCategories) {
      const baselineKeys = new Set(ruleStringsOf(baseline, category).map(rule => settingsRuleKey(category, rule)));
      for (const rule of working[category]) {
        if (typeof rule !== 'string') continue;
        const k = settingsRuleKey(category, rule);
        if (!owned[category].includes(k) && !baselineKeys.has(k)) result.notAttributed.push(`permissions.${category}: ${rule}`);
      }
    }
  }
  return result;
}

/**
 * Merges harness-owned settings into .claude/settings.json and returns only the text. The fresh form treats the
 * current text as the baseline and claims nothing it cannot prove; callers that hold receipt evidence use
 * mergeClaudeSettingsWithOwnership (#295).
 */
export function mergeClaudeSettings(existing: string | undefined, selection: ClaudeMcpSelection = emptyClaudeMcpSelection(), prior: SettingsPrior = { kind: 'fresh' }, profile: ReceiptProfile = '8-role'): string {
  return mergeClaudeSettingsWithOwnership(existing, selection, prior, profile).text;
}

export function mappingsFor(definitions: Record<NativeRole, RoleDefinition>, mcp: ClaudeMcpSelection = emptyClaudeMcpSelection()): Record<NativeRole, ClaudeRoleMapping> {
  return Object.fromEntries(nativeRoles.map(role => [role, mapClaudeRolePolicy(role, definitions[role].deployment.opencode.policy, mcp)])) as Record<NativeRole, ClaudeRoleMapping>;
}

export function claudeDisclosures(mappings: Record<NativeRole, ClaudeRoleMapping>): string[] {
  const unsupported = nativeRoles.flatMap(role => mappings[role].unsupported);
  return [...new Set(unsupported)];
}

/** Advisory lines: source deny rules expressed as instructions only. They are never presented as enforced. */
export function claudeAdvisories(mappings: Record<NativeRole, ClaudeRoleMapping>): string[] {
  const advisory = nativeRoles.flatMap(role => mappings[role].advisory);
  return [...new Set(advisory)];
}
