import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { nativeRoles, modelReference, type NativeRole } from './native-role-types.ts';
import { lowerOpenCodePolicy, normalizeOpenCodePolicy, type Capability, type CapabilityDiagnostic, type CapabilityPolicy, type CapabilityResource, type CapabilityRule } from './capability-policy.ts';
import { gateTextForModules, type InstallModuleSelection } from './install-modules.ts';

export interface RoleDefinition {
  schemaVersion: 1;
  id: NativeRole;
  description: string;
  orchestration: 'primary' | 'subagent';
  instructions: string;
  /** The preflight command substituted for the placeholder at load time (recorded for the OpenCode installed-command check). */
  preflightCommand: string;
  deployment: { opencode: { model: string; policy: CapabilityPolicy } };
  diagnostics: readonly CapabilityDiagnostic[];
}

/** Template token in role sources standing for the whole preflight command, including its `--` separator. */
export const preflightPlaceholder = '{{harness-preflight}}';
/** Template token in role sources standing for the authoritative preflight handoff guide location. */
export const preflightGuidePlaceholder = '{{harness-preflight-guide}}';
/** Template token expanding to checkout location phrasing when using `defaultPreflightCommand`, else empty. */
export const preflightLocationPlaceholder = '{{harness-preflight-location}}';
/** Template token expanding to the installed-runtime `--version` handoff note when targeting an installed runtime, else empty. */
export const preflightVersionNotePlaceholder = '{{harness-preflight-version-note}}';
/** Preflight command used when no installed command is supplied (repository and non-OpenCode output). */
export const defaultPreflightCommand = 'npm run harness:preflight --';
/** Handoff guide location used when no installed preflight runtime command is supplied. */
export const defaultPreflightGuide = '`docs/preflight.md` in the matching confirmed harness checkout';
/** Checkout location suffix used only for the checkout-bound default npm command. */
export const defaultPreflightLocation = ' from the confirmed harness checkout';
/** Characters a supplied preflight path may never contain: quotes, OpenCode glob characters, and shell-control characters. */
const forbiddenPreflightCharacters = /[*?&`\r\n><$;|{}"]/;
const absoluteForwardSlashPath = /^(?:\/|[A-Za-z]:\/)/;

function checkPreflightPath(path: string): void {
  if (!absoluteForwardSlashPath.test(path) || path.endsWith('/') || path.includes('\\') || forbiddenPreflightCharacters.test(path)) {
    throw new Error('Unsafe preflight path: it must be an absolute forward-slash path without quotes, glob, or shell-control characters.');
  }
}

/**
 * Installed Operator command for a preflight runtime folder whose script is `<folder>/scripts/preflight.ts`. The node
 * form is the same for every host; only the folder differs (ADR-014 D2).
 */
export function installedPreflightCommand(harnessRoot: string): string {
  checkPreflightPath(harnessRoot);
  return `node "${harnessRoot}/scripts/preflight.ts"`;
}

/**
 * Installed preflight handoff guide path (`<folder>/docs/preflight.md`) when `command` targets an installed runtime,
 * or the checkout-relative guide when using the checkout command (ADR-014 D9).
 */
export function installedPreflightGuide(command: string): string {
  checkPreflightCommand(command);
  const node = /^node "([^"]+)\/scripts\/preflight\.ts"$/.exec(command);
  if (node) return `\`${node[1]}/docs/preflight.md\``;
  return defaultPreflightGuide;
}

/** Checkout location phrase when `command` is the default npm form; empty when targeting a self-contained runtime. */
export function installedPreflightLocation(command: string): string {
  checkPreflightCommand(command);
  return command === defaultPreflightCommand ? defaultPreflightLocation : '';
}

/** Installed-runtime `--version` relay note when targeting an installed runtime; empty for the checkout form. */
export function installedPreflightVersionNote(command: string, role?: NativeRole): string {
  checkPreflightCommand(command);
  if (command === defaultPreflightCommand) return '';
  if (role === 'lead' || role === 'reviewer') {
    return ` (for an installed preflight runtime, consume Operator's relayed \`${command} --version\` output and confirm it matches the active install receipt's \`harnessVersion\` from \`~/Projects/advanced-harness-backups\` or \`ADVANCED_HARNESS_RECOVERY_DIR\`, formatted as \`<version> (<commit>)\` plus \` [dirty local changes]\` if dirty—version match only, while \`harness:doctor\` checks file integrity—with no harness checkout required; never run \`--version\` yourself)`;
  }
  return ` (for an installed preflight runtime, consume Operator's relayed \`${command} --version\` output without running \`--version\` yourself; no harness checkout required)`;
}

/** Previous name of `installedPreflightCommand`, kept so existing callers keep working. Same function object. */
export const openCodePreflightCommand = installedPreflightCommand;

/** STOP checks for a preflight command: non-empty; the default; the OpenCode node form with a safe path; otherwise no forbidden characters. */
export function checkPreflightCommand(command: string): void {
  if (!command.trim()) throw new Error('Preflight command must not be empty.');
  if (command === defaultPreflightCommand) return;
  const node = /^node "([^"]*)"$/.exec(command);
  if (node) {
    checkPreflightPath(node[1]!);
    return;
  }
  if (forbiddenPreflightCharacters.test(command)) throw new Error('Unsafe preflight command: it contains forbidden characters.');
}

/** Shell-control guards the previous npm preflight form placed after its base pattern (ADR-014 D7). */
const previousNpmPreflightGuards = ['&', '`', '\n', '\r', '>', '<', '$', ';', '|'];
/** The exact owned Operator rules that the previous npm preflight form generated (ADR-014 D7). */
const previousNpmPreflightRules: readonly { action: string; resource: string; effect: string }[] = [
  { action: 'shell', resource: 'npm run harness:preflight -- *', effect: 'allow' },
  ...previousNpmPreflightGuards.map(character => ({ action: 'shell', resource: `npm run harness:preflight -- *${character}*`, effect: 'ask' })),
];

/**
 * True only for an obsolete owned rule that exactly matches a rule the previous npm preflight form generated (ADR-014 D7).
 * Anything else, including a similar pattern, is not replaced automatically.
 */
export function isPreviousNpmPreflightRule(rule: { action: string; resource: string; effect: string }): boolean {
  return previousNpmPreflightRules.some(prior => prior.action === rule.action && prior.resource === rule.resource && prior.effect === rule.effect);
}

/** Substitutes the command and guide placeholders in an already-parsed value; the value is never substituted as raw text. */
export function substitutePreflightCommand(value: string, command: string, role?: NativeRole): string {
  checkPreflightCommand(command);
  return value
    .split(preflightPlaceholder).join(command)
    .split(preflightGuidePlaceholder).join(installedPreflightGuide(command))
    .split(preflightLocationPlaceholder).join(installedPreflightLocation(command))
    .split(preflightVersionNotePlaceholder).join(installedPreflightVersionNote(command, role));
}

function assertFilled(value: string, source: string): string {
  if (
    value.includes(preflightPlaceholder)
    || value.includes(preflightGuidePlaceholder)
    || value.includes(preflightLocationPlaceholder)
    || value.includes(preflightVersionNotePlaceholder)
  ) {
    throw new Error(`Unfilled preflight placeholder in ${source}`);
  }
  return value;
}

function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  return Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

function parseV2Policy(value: unknown, role: NativeRole, source: string, substitute: (value: string) => string): CapabilityPolicy {
  if (!record(value) || !exactKeys(value, ['schemaVersion', 'resolution', 'rules']) || value.schemaVersion !== 1 || value.resolution !== 'ordered-last-match' || !Array.isArray(value.rules)) {
    throw new Error(`Invalid or unsupported capability policy schema/resolution: ${source}`);
  }
  const rules = value.rules.map((entry, index): CapabilityRule => {
    if (!record(entry) || !exactKeys(entry, ['capability', 'resource', 'effect', 'binding'])) throw new Error(`Invalid capability rule fields at ${index} in ${source}`);
    if (typeof entry.capability !== 'string' || typeof entry.effect !== 'string' || !['allow', 'ask', 'deny'].includes(entry.effect)) throw new Error(`Invalid capability/effect at rule ${index} in ${source}`);
    if (!record(entry.binding) || !exactKeys(entry.binding, ['host', 'action']) || entry.binding.host !== 'opencode' || typeof entry.binding.action !== 'string' || !entry.binding.action.trim()) throw new Error(`Invalid OpenCode binding at rule ${index} in ${source}`);
    let resource: CapabilityResource;
    if (record(entry.resource) && exactKeys(entry.resource, ['kind']) && entry.resource.kind === 'all') resource = { kind: 'all' };
    else if (record(entry.resource) && exactKeys(entry.resource, ['kind', 'host', 'value']) && entry.resource.kind === 'native-pattern' && entry.resource.host === 'opencode' && typeof entry.resource.value === 'string' && entry.resource.value.length > 0) resource = { kind: 'native-pattern', host: 'opencode', value: assertFilled(substitute(entry.resource.value), source) };
    else throw new Error(`Unsupported capability resource selector at rule ${index} in ${source}`);
    return { capability: entry.capability as Capability, resource, effect: entry.effect as CapabilityRule['effect'], binding: { host: 'opencode', action: assertFilled(entry.binding.action, source) } };
  });
  const policy: CapabilityPolicy = { schemaVersion: 1, resolution: 'ordered-last-match', rules };
  const validation = lowerOpenCodePolicy(role, policy);
  if (validation.diagnostics.length) throw new Error(`Invalid capability policy in ${source}: ${validation.diagnostics.map(item => `${item.code}: ${item.message}`).join('; ')}`);
  return policy;
}

export function loadRoleDefinition(text: string, id: NativeRole, source = `${id}.md`, preflightCommand: string = defaultPreflightCommand, modules?: InstallModuleSelection): RoleDefinition {
  checkPreflightCommand(preflightCommand);
  const substitute = (value: string) => substitutePreflightCommand(value, preflightCommand, id);
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  if (!match) throw new Error(`Malformed role definition frontmatter: ${source}`);
  const document = parseDocument(match[1]!);
  const header: unknown = document.toJSON();
  if (document.errors.length || !record(header)) throw new Error(`Malformed role definition frontmatter: ${source}`);
  const versioned = Object.hasOwn(header, 'schemaVersion');
  if (versioned && header.schemaVersion !== 2) throw new Error(`Unsupported role source schema version: ${source}`);
  const allowed = versioned ? ['schemaVersion', 'description', 'mode', 'model', 'policy'] : ['description', 'mode', 'model', 'permissions'];
  if (Object.keys(header).some(key => !allowed.includes(key))) throw new Error(`Unknown role definition field: ${source}`);
  if (!exactKeys(header, allowed)) throw new Error(`Incomplete role definition frontmatter: ${source}`);
  if (typeof header.description !== 'string' || !header.description.trim()) throw new Error(`Invalid role description: ${source}`);
  assertFilled(header.description, source);
  const expectedMode = id === 'lead' ? 'primary' : 'subagent';
  if (header.mode !== expectedMode) throw new Error(`Invalid role mode for ${id}: ${source}`);
  const model = modelReference(header.model);
  if (!model) throw new Error(`Invalid role model: ${source}`);
  assertFilled(model, source);
  let policy: CapabilityPolicy;
  let diagnostics: CapabilityDiagnostic[];
  if (versioned) {
    policy = parseV2Policy(header.policy, id, source, substitute);
    diagnostics = [];
  } else {
    if (!Array.isArray(header.permissions)) throw new Error(`Invalid role permissions: ${source}`);
    const permissions = header.permissions.map((entry, index) => {
      if (!record(entry) || !exactKeys(entry, ['action', 'resource', 'effect'])) throw new Error(`Invalid permission rule ${index + 1}: ${source}`);
      if (typeof entry.action !== 'string' || !entry.action.trim() || typeof entry.resource !== 'string' || !entry.resource.trim() || typeof entry.effect !== 'string' || !['allow', 'ask', 'deny'].includes(entry.effect)) throw new Error(`Invalid permission rule ${index + 1}: ${source}`);
      return { action: assertFilled(entry.action, source), resource: assertFilled(substitute(entry.resource), source), effect: entry.effect as 'allow' | 'ask' | 'deny' };
    });
    const normalized = normalizeOpenCodePolicy(id, permissions);
    policy = normalized.policy;
    diagnostics = normalized.diagnostics;
  }
  const rawInstructions = match[2]!.trim();
  if (!rawInstructions) throw new Error(`Role instructions must not be empty: ${source}`);
  const instructions = gateTextForModules(assertFilled(substitute(rawInstructions), source), modules);
  return { schemaVersion: 1, id, description: header.description, orchestration: expectedMode, instructions, preflightCommand, deployment: { opencode: { model, policy } }, diagnostics };
}

/**
 * Pilot role contract sources kept in the role-source directory but excluded from loading, compilation, and install on
 * every host: `engineer.md` (ADR-002) and `operations.md` (ADR-002, ADR-022). They are not part of the eight-role setup;
 * enabling one needs per-host evidence and a separately approved plan.
 */
export const pilotRoleSources = ['engineer.md', 'operations.md'] as const;

export function loadRoleDefinitions(directory: string, preflightCommand: string = defaultPreflightCommand, modules?: InstallModuleSelection): Record<NativeRole, RoleDefinition> {
  const names = readdirSync(directory).filter(name => name.endsWith('.md') && name !== 'README.md' && !(pilotRoleSources as readonly string[]).includes(name)).sort();
  const expected = nativeRoles.map(role => `${role}.md`).sort();
  if (JSON.stringify(names) !== JSON.stringify(expected)) throw new Error('Role source directory must contain exactly the eight canonical role files.');
  return Object.fromEntries(nativeRoles.map(role => [role, loadRoleDefinition(readFileSync(join(directory, `${role}.md`), 'utf8'), role, `${role}.md`, preflightCommand, modules)])) as Record<NativeRole, RoleDefinition>;
}
