import type { HostId } from './host-registry.ts';

type ModuleAsk = (question: string, suggested?: string) => Promise<string>;

/**
 * Selectable installation modules (BH-080 / #282).
 * Core (guardrails, project context, version stamp, receipts) is always installed
 * and is never selectable or removable through module selection.
 */
export const installModuleIds = ['memory', 'git', 'preflight', 'skills', 'workflows'] as const;
export type InstallModuleId = typeof installModuleIds[number];

export const installPresetIds = ['minimal', 'standard', 'custom'] as const;
export type InstallPresetId = typeof installPresetIds[number];

/** Installation profile options referenced by #281 / #282 (orthogonally validated). */
export const installProfileIds = ['solo', '5-role', '8-role'] as const;
export type InstallProfileId = typeof installProfileIds[number];

export interface ModuleManifestEntry {
  readonly id: InstallModuleId;
  readonly summary: string;
  readonly contents: readonly string[];
  /** Modules that must be installed whenever this module is installed. */
  readonly requires: readonly InstallModuleId[];
  /** Modules recommended alongside this module (warning only when omitted). */
  readonly recommends: readonly InstallModuleId[];
  /** Optional modules that integrate with this module when present. */
  readonly optional: readonly InstallModuleId[];
  /** Regex patterns (source strings) identifying references to this module in prompts/commands. */
  readonly referencePatterns: readonly string[];
}

/** Machine-readable module manifest used by the compiler, installer, updater, and doctor. */
export const MODULE_MANIFEST: Record<InstallModuleId, ModuleManifestEntry> = {
  memory: {
    id: 'memory',
    summary: 'Shared MEMORY.md and worktreeDirectory locations, learning review and pruning',
    contents: ['MEMORY.md location and initialization', 'worktreeDirectory location', 'learning review and pruning workflow'],
    requires: [],
    recommends: [],
    optional: [],
    referencePatterns: ['\\bMEMORY\\.md\\b', '\\bworktreeDirectory\\b'],
  },
  git: {
    id: 'git',
    summary: 'Local Git exclude block and opt-in canonical-checkout hook',
    contents: ['local Git exclude block (.git/info/exclude)', 'opt-in canonical-checkout pre-commit hook'],
    requires: [],
    recommends: [],
    optional: [],
    referencePatterns: ['\\.git/info/exclude', '\\bcanonical-checkout hook\\b', '\\bcanonical-checkout pre-commit hook\\b'],
  },
  preflight: {
    id: 'preflight',
    summary: 'Installed self-contained preflight runtime and trusted policy',
    contents: ['self-contained preflight runtime', 'preflight handoff guide', 'trusted .harness/preflight.json policy'],
    requires: ['memory'],
    recommends: ['git'],
    optional: [],
    referencePatterns: ['\\{\\{harness-preflight[^}]*\\}\\}', '\\bharness:preflight\\b', '\\bscripts/preflight\\.ts\\b', '\\bdocs/preflight\\.md\\b'],
  },
  skills: {
    id: 'skills',
    summary: 'Reusable procedure skills (intendedRoles advisory metadata)',
    contents: ['canonical procedure skills (harness-procedure-*)'],
    requires: [],
    recommends: [],
    optional: [],
    referencePatterns: ['\\bharness-procedure-[a-z0-9-]+\\b'],
  },
  workflows: {
    id: 'workflows',
    summary: 'Workflow commands (/start-issue, /review-pr, ...)',
    contents: ['workflow command templates (/start-issue, /review-pr, /address-pr-feedback, /report-defect, /assess-debt, /grill-me, /document-agents, /pr-merged)'],
    requires: ['memory', 'git', 'preflight'],
    recommends: [],
    optional: ['skills'],
    referencePatterns: ['/(?:start-issue|review-pr|address-pr-feedback|report-defect|assess-debt|grill-me|document-agents|pr-merged)\\b'],
  },
};

/** Built-in module presets. Core is always installed alongside every preset. */
export const MODULE_PRESETS: Record<Exclude<InstallPresetId, 'custom'>, readonly InstallModuleId[]> = {
  minimal: ['skills'],
  standard: [...installModuleIds],
};

export interface InstallModuleSelection {
  preset: InstallPresetId;
  modules: InstallModuleId[];
}

export interface ModuleValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export interface ModuleReferenceFinding {
  module: InstallModuleId;
  line: number;
  match: string;
}

const moduleSet = new Set<string>(installModuleIds);
const presetSet = new Set<string>(installPresetIds);
const profileSet = new Set<string>(installProfileIds);

export const isInstallModuleId = (value: unknown): value is InstallModuleId =>
  typeof value === 'string' && moduleSet.has(value);

export const isInstallPresetId = (value: unknown): value is InstallPresetId =>
  typeof value === 'string' && presetSet.has(value);

export const isInstallProfileId = (value: unknown): value is InstallProfileId =>
  typeof value === 'string' && profileSet.has(value);

/** Profiles the installer can deploy (#281). `5-role` is named but never available (ADR-0021 D6). */
export type SupportedInstallProfileId = Exclude<InstallProfileId, '5-role'>;
export type InstallScope = 'project' | 'global';

export const FIVE_ROLE_UNAVAILABLE = 'Profile "5-role" is not available on any host: needs #128, #129, #228.';

export interface ProfileAvailability {
  id: InstallProfileId;
  available: boolean;
  /** Agents the profile deploys, counted as shown to the human. Undefined for 5-role, which is not available. */
  agentCount?: number | undefined;
  /** Why the profile is blocked for this host and scope; undefined when available. */
  reason?: string | undefined;
}

/**
 * Availability of every profile for one host and scope (ADR-0021 D1, D6). Solo is the Claude Code pilot at project
 * scope only; 5-role is never available. 8-role stays available on every host and scope.
 */
export function profileAvailability(host: HostId, scope: InstallScope): ProfileAvailability[] {
  const solo: ProfileAvailability = host !== 'claude-code'
    ? { id: 'solo', available: false, agentCount: 1, reason: `Profile "solo" is available only for Claude Code (pilot, #281); host "${host}" keeps 8-role.` }
    : scope !== 'project'
      ? { id: 'solo', available: false, agentCount: 1, reason: 'Profile "solo" is available only at project scope (pilot, #281); global solo is deferred.' }
      : { id: 'solo', available: true, agentCount: 1 };
  return [
    solo,
    { id: '5-role', available: false, reason: FIVE_ROLE_UNAVAILABLE },
    { id: '8-role', available: true, agentCount: 8 },
  ];
}

/** The reason a profile cannot be installed for this host and scope, or undefined when it can. */
export function profileBlockReason(profile: InstallProfileId, host: HostId, scope: InstallScope): string | undefined {
  const entry = profileAvailability(host, scope).find(item => item.id === profile);
  return entry?.available ? undefined : (entry?.reason ?? `Profile "${profile}" is not available.`);
}

/** Parses a `--profile` value. 5-role is refused by name; unknown values are refused. Throws before any write. */
export function parseInstallProfile(raw: string): InstallProfileId {
  const value = raw.trim().toLowerCase();
  if (value === '5-role') throw new Error(FIVE_ROLE_UNAVAILABLE);
  if (!isInstallProfileId(value)) throw new Error(`Invalid --profile "${raw}". Valid profiles: solo, 8-role.`);
  return value;
}

/** Summary with the real agent counts (ADR-0021 D4): "8-role: 8 agents (Lead + 7 child roles)" and "solo: 1 session agent, 0 child roles". */
export function formatProfileSummary(profile: InstallProfileId): string {
  if (profile === 'solo') return 'solo: 1 session agent, 0 child roles';
  if (profile === '8-role') return '8-role: 8 agents (Lead + 7 child roles)';
  return `5-role: ${FIVE_ROLE_UNAVAILABLE}`;
}

/**
 * The install-time profile prompt (ADR-0021 D4). Asked only when --profile is omitted and solo is offered for the host and
 * scope. Enter keeps 8-role; an invalid answer is re-asked.
 */
export async function askInstallProfile(
  ask: ModuleAsk,
  notice: (message: string) => void = () => {}
): Promise<SupportedInstallProfileId> {
  while (true) {
    const answer = (await ask('Install profile (solo: 1 session agent, 0 child roles; 8-role: 8 agents)', '8-role')).trim().toLowerCase();
    if (answer === '' || answer === '8-role') return '8-role';
    if (answer === 'solo') return 'solo';
    notice(`Invalid profile "${answer}". Choose solo or 8-role (5-role is not available on any host).`);
  }
}

/** Canonical module order matching `installModuleIds`, deduplicated. */
export function normalizeModuleIds(ids: readonly InstallModuleId[]): InstallModuleId[] {
  const chosen = new Set(ids);
  return installModuleIds.filter(id => chosen.has(id));
}

export function defaultModuleSelection(): InstallModuleSelection {
  return { preset: 'standard', modules: [...installModuleIds] };
}

export function presetModuleSelection(preset: Exclude<InstallPresetId, 'custom'>): InstallModuleSelection {
  return { preset, modules: [...MODULE_PRESETS[preset]] };
}

/** Validate a persisted/in-memory `InstallModuleSelection` object (used by receipts). */
export function isInstallModuleSelection(value: unknown): value is InstallModuleSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2 || !keys.includes('preset') || !keys.includes('modules')) return false;
  if (!isInstallPresetId(record.preset)) return false;
  if (!Array.isArray(record.modules) || !record.modules.every(isInstallModuleId)) return false;
  const rawModules = record.modules as InstallModuleId[];
  const normalized = normalizeModuleIds(rawModules);
  if (normalized.length !== rawModules.length) return false;
  if (normalized.some((id, index) => id !== rawModules[index])) return false;
  if (record.preset !== 'custom') {
    const expected = MODULE_PRESETS[record.preset];
    if (normalized.length !== expected.length || expected.some((id, index) => id !== normalized[index])) return false;
  }
  return true;
}

/** Check whether a module is included. An omitted selection defaults to `standard` (all modules). */
export function hasModule(
  selection: InstallModuleSelection | readonly InstallModuleId[] | undefined,
  id: InstallModuleId
): boolean {
  if (selection === undefined) return true;
  if (Array.isArray(selection)) return selection.includes(id);
  return (selection as InstallModuleSelection).modules.includes(id);
}

/** Parse a comma-separated `--modules` argument. Empty string or `none` selects zero optional modules (core only). */
export function parseModuleList(raw: string): InstallModuleId[] {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'none') return [];
  const parts = trimmed.split(',').map(part => part.trim()).filter(Boolean);
  const invalid = parts.filter(part => !isInstallModuleId(part));
  if (invalid.length > 0) {
    throw new Error(`Unknown module(s): ${invalid.join(', ')}. Valid modules: ${installModuleIds.join(', ')}.`);
  }
  return normalizeModuleIds(parts as InstallModuleId[]);
}

/** Validate module dependencies and optional profile compatibility before any write occurs. */
export function validateInstallModuleSelection(
  selection: InstallModuleSelection,
  profile?: InstallProfileId
): ModuleValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const chosen = new Set<InstallModuleId>(selection.modules);

  if (selection.preset !== 'custom') {
    const expected = MODULE_PRESETS[selection.preset];
    if (
      selection.modules.length !== expected.length
      || expected.some((id, index) => id !== selection.modules[index])
    ) {
      errors.push(`Preset "${selection.preset}" expects modules [${expected.join(', ')}], got [${selection.modules.join(', ')}].`);
    }
  }

  for (const id of selection.modules) {
    const entry = MODULE_MANIFEST[id];
    for (const req of entry.requires) {
      if (!chosen.has(req)) {
        errors.push(`Module "${id}" requires "${req}", which is not selected.`);
      }
    }
    for (const rec of entry.recommends) {
      if (!chosen.has(rec)) {
        warnings.push(`Module "${id}" recommends "${rec}" (not selected).`);
      }
    }
  }

  // Per #282 comment: 5-role profile requires the skills module.
  if (profile === '5-role' && !chosen.has('skills')) {
    errors.push('Profile "5-role" requires the "skills" module.');
  }

  return { ok: errors.length === 0, errors, warnings };
}

/** Resolve CLI `--preset` and `--modules` options against a fallback selection. */
export function resolveInstallModules(options: {
  preset?: string | undefined;
  modules?: string | undefined;
  fallback?: InstallModuleSelection | undefined;
}): InstallModuleSelection {
  if (options.preset !== undefined) {
    const preset = options.preset.trim().toLowerCase();
    if (!isInstallPresetId(preset)) {
      throw new Error(`Invalid --preset "${options.preset}". Valid presets: ${installPresetIds.join(', ')}.`);
    }
    if (preset === 'custom') {
      if (options.modules === undefined) {
        throw new Error('--preset custom requires --modules <list> (or "none" for core only).');
      }
      return { preset: 'custom', modules: parseModuleList(options.modules) };
    }
    if (options.modules !== undefined) {
      throw new Error(`--modules cannot be combined with --preset ${preset}. Use --preset custom with --modules.`);
    }
    return presetModuleSelection(preset);
  }
  if (options.modules !== undefined) {
    const modules = parseModuleList(options.modules);
    if (arraysEqual(modules, MODULE_PRESETS.minimal)) return presetModuleSelection('minimal');
    if (arraysEqual(modules, MODULE_PRESETS.standard)) return presetModuleSelection('standard');
    return { preset: 'custom', modules };
  }
  return options.fallback ? { preset: options.fallback.preset, modules: [...options.fallback.modules] } : defaultModuleSelection();
}

const arraysEqual = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item, index) => item === b[index]);

export function formatModuleSummary(selection: InstallModuleSelection): string {
  const active = selection.modules.length > 0 ? selection.modules.join(', ') : 'none (core only)';
  return `${selection.preset} [${active}]`;
}

export function diffModuleSelections(
  before: InstallModuleSelection,
  after: InstallModuleSelection
): { added: InstallModuleId[]; removed: InstallModuleId[]; kept: InstallModuleId[] } {
  const prev = new Set(before.modules);
  const next = new Set(after.modules);
  return {
    added: installModuleIds.filter(id => !prev.has(id) && next.has(id)),
    removed: installModuleIds.filter(id => prev.has(id) && !next.has(id)),
    kept: installModuleIds.filter(id => prev.has(id) && next.has(id)),
  };
}

/** Directly prompt for a custom module list (skipping the preset prompt), seeded with `current.modules` (P1). */
export async function askCustomModuleList(
  ask: ModuleAsk,
  current: InstallModuleSelection = defaultModuleSelection(),
  notice: (message: string) => void = () => {}
): Promise<InstallModuleSelection> {
  const defaultList = current.modules.length > 0 ? current.modules.join(',') : 'none';
  while (true) {
    const rawModules = (await ask(`Modules to install (comma-separated: ${installModuleIds.join(', ')}, or "none")`, defaultList)).trim();
    let parsed: InstallModuleId[];
    try {
      parsed = parseModuleList(rawModules || defaultList);
    } catch (error) {
      notice(error instanceof Error ? error.message : String(error));
      continue;
    }
    const selected: InstallModuleSelection = { preset: 'custom', modules: parsed };
    const validation = validateInstallModuleSelection(selected);
    if (!validation.ok) {
      for (const err of validation.errors) notice(err);
      continue;
    }
    for (const warning of validation.warnings) notice(warning);
    return selected;
  }
}

/** Interactive prompt for selecting a preset (`minimal`, `standard`, `custom`) and optional module list. */
export async function askModuleSelection(
  ask: ModuleAsk,
  current: InstallModuleSelection = defaultModuleSelection(),
  notice: (message: string) => void = () => {}
): Promise<InstallModuleSelection> {
  while (true) {
    const rawPreset = (await ask(`Install module preset (${installPresetIds.join(', ')})`, current.preset)).trim();
    const candidate = (rawPreset || current.preset).toLowerCase();
    if (!isInstallPresetId(candidate)) {
      notice(`Invalid preset "${candidate}". Choose one of: ${installPresetIds.join(', ')}.`);
      continue;
    }
    if (candidate !== 'custom') {
      const selected = presetModuleSelection(candidate);
      const validation = validateInstallModuleSelection(selected);
      if (validation.ok) {
        for (const warning of validation.warnings) notice(warning);
        return selected;
      }
      for (const err of validation.errors) notice(err);
      continue;
    }
    const defaultList = current.modules.length > 0 ? current.modules.join(',') : 'none';
    const rawModules = (await ask(`Modules to install (comma-separated: ${installModuleIds.join(', ')}, or "none")`, defaultList)).trim();
    let parsed: InstallModuleId[];
    try {
      parsed = parseModuleList(rawModules || defaultList);
    } catch (error) {
      notice(error instanceof Error ? error.message : String(error));
      continue;
    }
    const selected: InstallModuleSelection = { preset: 'custom', modules: parsed };
    const validation = validateInstallModuleSelection(selected);
    if (!validation.ok) {
      for (const err of validation.errors) notice(err);
      continue;
    }
    for (const warning of validation.warnings) notice(warning);
    return selected;
  }
}

/** Human-readable marker prefix used in generated notices for absent modules. */
const absentNoticePrefix = 'Module not installed:';

/** Single-source notice line emitted in place of references to an uninstalled module. */
export function moduleAbsenceNote(id: InstallModuleId): string {
  return `${absentNoticePrefix} \`${id}\` is not installed in this configuration (guardrails remain active).`;
}

/**
 * Compile-time module gating for canonical prompts and commands.
 * When all modules are installed (`standard`), returns `text` unchanged.
 * When any module is absent, replaces lines referencing absent modules with a
 * single-source "not installed" notice while preserving guardrail lines untouched.
 */
export function gateTextForModules(
  text: string,
  selection: InstallModuleSelection | undefined
): string {
  if (!selection) return text;
  const absent = installModuleIds.filter(id => !hasModule(selection, id));
  if (absent.length === 0) return text;

  const patterns = absent.flatMap(id =>
    MODULE_MANIFEST[id].referencePatterns.map(source => ({ id, regex: new RegExp(source) }))
  );

  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const replaced = lines.map(line => {
    if (line.includes(absentNoticePrefix)) return line;
    const anyLineMatch = patterns.some(({ regex }) => regex.test(line));
    if (!anyLineMatch) return line;
    // Split multi-sentence lines and semicolon-separated independent clauses so unrelated rules survive gating (N2, R2).
    const sentences = line.split(/(?<=[.!?])\s+/);
    const gateClauses = (segment: string): string => {
      const clauses = segment.split(/;\s+/);
      if (clauses.length > 1) {
        return clauses.map(clause => {
          const matched = new Set<InstallModuleId>();
          for (const { id, regex } of patterns) {
            if (regex.test(clause)) matched.add(id);
          }
          if (matched.size === 0) return clause;
          const ordered = installModuleIds.filter(id => matched.has(id));
          return `_(${absentNoticePrefix} ${ordered.map(id => `\`${id}\``).join(', ')} not installed; corresponding action is unavailable in this configuration.)_`;
        }).join('; ');
      }
      const matched = new Set<InstallModuleId>();
      for (const { id, regex } of patterns) {
        if (regex.test(segment)) matched.add(id);
      }
      if (matched.size === 0) return segment;
      const ordered = installModuleIds.filter(id => matched.has(id));
      return `_(${absentNoticePrefix} ${ordered.map(id => `\`${id}\``).join(', ')} not installed; corresponding action is unavailable in this configuration.)_`;
    };
    if (sentences.length > 1) {
      return sentences.map(gateClauses).join(' ');
    }
    return gateClauses(line);
  });

  const header = [
    '## Installed modules',
    '',
    `Core guardrails remain active (never run \`gh pr merge\`, force-push, \`git reset --hard\`, \`git clean\`, or access sensitive paths). Unavailable modules: ${absent.map(id => `\`${id}\``).join(', ')}.`,
    '',
  ];
  return [...header, ...replaced].join(newline);
}

/**
 * Detect active references in emitted prompt/command text to modules that are
 * not included in `selection`. Ignores explicit `Module not installed:` notices.
 */
export function detectDisallowedModuleReferences(
  text: string,
  selection: InstallModuleSelection
): ModuleReferenceFinding[] {
  const absent = installModuleIds.filter(id => !hasModule(selection, id));
  if (absent.length === 0) return [];
  const findings: ModuleReferenceFinding[] = [];
  const patterns = absent.flatMap(id =>
    MODULE_MANIFEST[id].referencePatterns.map(source => ({ id, regex: new RegExp(source) }))
  );
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.includes(absentNoticePrefix)) continue;
    if (line.startsWith('Core guardrails remain active')) continue;
    for (const { id, regex } of patterns) {
      const match = regex.exec(line);
      if (match) {
        findings.push({ module: id, line: index + 1, match: match[0] });
      }
    }
  }
  return findings;
}

export interface ModuleReferenceDiagnostic {
  source: string;
  module: InstallModuleId;
  line: number;
  match: string;
}

/** Scan multiple named prompt/command documents for references to modules absent from `selection`. */
export function diagnoseModuleReferences(
  documents: ReadonlyArray<{ source: string; text: string }>,
  selection: InstallModuleSelection | undefined
): ModuleReferenceDiagnostic[] {
  if (!selection) return [];
  const diagnostics: ModuleReferenceDiagnostic[] = [];
  for (const doc of documents) {
    for (const finding of detectDisallowedModuleReferences(doc.text, selection)) {
      diagnostics.push({ source: doc.source, ...finding });
    }
  }
  return diagnostics;
}

export interface ModuleRemovalCandidate {
  path: string;
  kind: 'commands' | 'skills' | 'preflight-runtime';
  expected: Buffer;
}

export interface ModuleRemovalPlan {
  toRemove: ModuleRemovalCandidate[];
  keptCustomized: string[];
}

export function moduleKindsRemoved(removedModules: readonly InstallModuleId[]): Set<string> {
  return new Set<string>([
    ...(removedModules.includes('workflows') ? ['commands'] : []),
    ...(removedModules.includes('skills') ? ['skills'] : []),
    ...(removedModules.includes('preflight') ? ['preflight-runtime'] : []),
  ]);
}

/**
 * Ownership-aware planner for files belonging to removed modules.
 * Only receipt-owned files whose current bytes match the recorded `after` state
 * are scheduled for deletion; customized/modified files are preserved and reported.
 */
export function planRemovedModuleFiles(
  existingManagedFiles: ReadonlyArray<{
    path: string;
    kind: string;
    after: { absent: true } | { digest?: string; content?: string; contentBase64?: string };
  }>,
  removedModules: readonly InstallModuleId[],
  fs: {
    assertSafePath(path: string): void;
    exists(path: string): boolean;
    read(path: string): Buffer;
    sha256(buf: Buffer): string;
  }
): ModuleRemovalPlan {
  const removedKinds = moduleKindsRemoved(removedModules);
  const toRemove: ModuleRemovalCandidate[] = [];
  const keptCustomized: string[] = [];
  if (removedKinds.size === 0) return { toRemove, keptCustomized };

const codexLegacyWorkflowPattern = /[/\\]\.agents[/\\]skills[/\\](?:start-issue|review-pr|address-pr-feedback|report-defect|assess-debt|grill-me|document-agents|pr-merged)[/\\]SKILL\.md$/i;

  for (const ev of existingManagedFiles) {
    // Classify legacy Codex workflow SKILL.md entries BEFORE filtering so a skills-only removal never deletes them (P5).
    const isLegacyCodexWorkflow = ev.kind === 'skills' && codexLegacyWorkflowPattern.test(ev.path);
    const effectiveKind = isLegacyCodexWorkflow ? 'commands' : ev.kind;
    if (!removedKinds.has(effectiveKind) || 'absent' in ev.after) continue;
    fs.assertSafePath(ev.path);
    if (!fs.exists(ev.path)) continue;
    const disk = fs.read(ev.path);
    const matches = ev.after.contentBase64 !== undefined
      ? disk.equals(Buffer.from(ev.after.contentBase64, 'base64'))
      : ev.after.content !== undefined
        ? disk.toString('utf8') === ev.after.content
        : ev.after.digest !== undefined && fs.sha256(disk) === ev.after.digest;
    if (matches) {
      toRemove.push({ path: ev.path, kind: effectiveKind as ModuleRemovalCandidate['kind'], expected: disk });
    } else {
      keptCustomized.push(ev.path);
    }
  }
  return { toRemove, keptCustomized };
}

/**
 * Preflight check before deleting any removed-module file: throws if any file
 * changed after preview so the caller aborts instead of recording `{ absent: true }`.
 */
export function assertRemovedModuleFilesMatch(
  toRemove: readonly ModuleRemovalCandidate[],
  fs: { assertSafePath(path: string): void; exists(path: string): boolean; read(path: string): Buffer }
): void {
  for (const item of toRemove) {
    fs.assertSafePath(item.path);
    if (!fs.exists(item.path)) {
      throw new Error(`File for removed module disappeared after preview: ${item.path}. Rerun update; no removal was recorded.`);
    }
    if (!fs.read(item.path).equals(item.expected)) {
      throw new Error(`File for removed module changed after preview: ${item.path}. Rerun update; no removal was recorded.`);
    }
  }
}
