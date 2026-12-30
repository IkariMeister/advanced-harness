/**
 * Per-entry ownership of Claude Code .claude/settings.json (#295, ADR-016). The Claude Code receipt records which
 * deny, ask, and allow rules and which keys the harness wrote, so uninstall removes only those and keeps the user's
 * other edits. This module holds the types, the receipt validation, the migration derivation for receipts written
 * before the field existed, and the pure uninstall planner. The merge that writes the file lives in
 * claude-code-compiler.ts; the managed-file restore applies the planner result with its usual preflight, backup,
 * and changed-after-review checks.
 */
import { isDeepStrictEqual } from 'node:util';
import { applyEdits, modify } from 'jsonc-parser';

export const settingsCategories = ['deny', 'ask', 'allow'] as const;
export type SettingsCategory = typeof settingsCategories[number];
export type OwnedSettingsRules = Record<SettingsCategory, string[]>;
/** `agent` before install: absent (the harness owns the value "lead") or already "lead" (not owned). */
export type ClaudeSettingsAgentBefore = { absent: true } | { value: 'lead' };
export type ClaudeSettingsOwnership = {
  agentBefore: ClaudeSettingsAgentBefore;
  owned: OwnedSettingsRules;
  /** Keys the harness created in settings.json; uninstall removes one only when it is empty. */
  createdKeys: string[];
};
export const claudeSettingsCreatableKeys = ['permissions', 'permissions.deny', 'permissions.ask', 'permissions.allow'] as const;

/** Evidence state as recorded in a managed-file entry: content may be absent, text, base64, or digest-only. */
export type SettingsEvidenceState = { absent?: true; content?: string; contentBase64?: string; digest?: string };

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isEmptyRecord = (value: unknown): boolean => record(value) && Object.keys(value).length === 0;

/** Text of a recorded state; undefined when absent or when only a digest was recorded. A present zero-byte file is ''. */
export function settingsStateText(state: SettingsEvidenceState): string | undefined {
  if (state.absent === true) return undefined;
  if (state.content !== undefined) return state.content;
  return state.contentBase64 !== undefined ? Buffer.from(state.contentBase64, 'base64').toString('utf8') : undefined;
}

/** Parses settings text the way the merge reads it: blank text is an empty object; anything else must be a JSON object. */
export function parseSettingsText(text: string | undefined): Record<string, unknown> {
  if (text === undefined || text.trim() === '') return {};
  const parsed: unknown = JSON.parse(text);
  if (!record(parsed)) throw new Error('settings.json root must be a JSON object.');
  return parsed;
}

/** The string rules in one permissions list; non-string entries are never claimed. */
export function ruleStringsOf(settings: Record<string, unknown>, category: SettingsCategory): string[] {
  const list = settingsRuleList(settings, category);
  return list ? list.filter((rule): rule is string => typeof rule === 'string') : [];
}

/**
 * The identity of a rule for ownership and tidying (#295, ADR-016). Allow rules compare trimmed, so a padded copy of a
 * rule is the same rule; deny and ask rules compare exactly. Used for pre-existence, collapse, and retirement, never
 * for the exact-string validation of recorded owned rules.
 */
export function settingsRuleKey(category: SettingsCategory, rule: string): string {
  return category === 'allow' ? rule.trim() : rule;
}

/** The raw permissions list, or undefined when permissions or the list is absent or not an array. */
export function settingsRuleList(settings: Record<string, unknown>, category: SettingsCategory): unknown[] | undefined {
  const permissions = settings.permissions;
  if (!record(permissions)) return undefined;
  const list = permissions[category];
  return Array.isArray(list) ? list : undefined;
}

/** Whether a created-key path (for example "permissions.deny") is present in settings. */
export function hasSettingsKey(settings: Record<string, unknown>, key: string): boolean {
  if (key === 'permissions') return settings.permissions !== undefined;
  const category = key.slice('permissions.'.length);
  return record(settings.permissions) && settings.permissions[category] !== undefined;
}

/** The agent baseline: absent or "lead". Any other value is a different default agent the harness does not own. */
export function agentBeforeOf(settings: Record<string, unknown>): ClaudeSettingsAgentBefore {
  if (settings.agent === undefined) return { absent: true };
  if (settings.agent === 'lead') return { value: 'lead' };
  throw new Error('settings.json already selects a different default agent; the harness does not own it.');
}

/**
 * Migration for a receipt written before claudeSettings existed (#295). Owned = (rules the first installed text
 * added to the baseline) plus (desired rules not in the baseline) plus (the head receipt's recorded MCP allow rules
 * not in the baseline, F4). Baseline entries are never claimed, and a baseline entry that differs only by surrounding
 * whitespace on an allow rule counts as pre-existing.
 */
export function migratedSettingsOwnership(
  baseline: Record<string, unknown>,
  firstInstalled: Record<string, unknown> | undefined,
  desired: OwnedSettingsRules,
  recordedMcpAllow: readonly string[] = [],
): { owned: OwnedSettingsRules; createdKeys: string[] } {
  const owned: OwnedSettingsRules = { deny: [], ask: [], allow: [] };
  for (const category of settingsCategories) {
    const baselineKeys = new Set(ruleStringsOf(baseline, category).map(rule => settingsRuleKey(category, rule)));
    const installedRules = firstInstalled ? ruleStringsOf(firstInstalled, category) : [];
    // The recorded MCP selection is what the harness wrote for External, so its allow rules are attributable (F4).
    const recorded = category === 'allow' ? recordedMcpAllow : [];
    for (const rule of [...installedRules, ...desired[category], ...recorded]) {
      const key = settingsRuleKey(category, rule);
      if (!baselineKeys.has(key) && !owned[category].includes(key)) owned[category].push(key);
    }
  }
  const createdKeys = claudeSettingsCreatableKeys.filter(key => !hasSettingsKey(baseline, key) && !!firstInstalled && hasSettingsKey(firstInstalled, key));
  return { owned, createdKeys: [...createdKeys] };
}

/**
 * Validates claudeSettings evidence against the settings managed-file entry (before and after). Throws with a
 * specific message when the field is malformed or contradicts the recorded settings content.
 */
export function validateClaudeSettingsOwnership(value: unknown, before: SettingsEvidenceState, after: SettingsEvidenceState): ClaudeSettingsOwnership {
  if (!record(value) || Object.keys(value).sort().join() !== 'agentBefore,createdKeys,owned') throw new Error('Invalid claudeSettings evidence.');
  const { agentBefore, owned, createdKeys } = value;
  const agentOk = record(agentBefore) && Object.keys(agentBefore).length === 1 && (agentBefore.absent === true || agentBefore.value === 'lead');
  if (!agentOk) throw new Error('Invalid claudeSettings agent baseline.');
  if (!record(owned) || Object.keys(owned).sort().join() !== 'allow,ask,deny') throw new Error('Invalid claudeSettings owned rules.');
  for (const category of settingsCategories) {
    const list = owned[category];
    // Allow rules are recorded in canonical (trimmed) form: the merge writes one clean copy and records that copy.
    const canonicalOnly = (rule: string) => category !== 'allow' || rule === rule.trim();
    if (!Array.isArray(list) || !list.every(rule => typeof rule === 'string' && rule.trim() !== '' && canonicalOnly(rule)) || new Set(list).size !== list.length) {
      throw new Error('Invalid claudeSettings owned rule list.');
    }
  }
  if (!Array.isArray(createdKeys) || !createdKeys.every(key => (claudeSettingsCreatableKeys as readonly unknown[]).includes(key)) || new Set(createdKeys).size !== createdKeys.length) {
    throw new Error('Invalid claudeSettings created keys.');
  }
  const beforeText = before.absent === true ? undefined : settingsStateText(before);
  if (before.absent !== true && beforeText === undefined) throw new Error('claudeSettings requires readable prior settings content.');
  const afterText = settingsStateText(after);
  if (afterText === undefined) throw new Error('claudeSettings requires readable installed settings content.');
  let baseline: Record<string, unknown>, installed: Record<string, unknown>;
  try {
    baseline = parseSettingsText(beforeText);
    installed = parseSettingsText(afterText);
  } catch {
    throw new Error('claudeSettings evidence does not match a JSON settings object.');
  }
  if (!equal(agentBefore, agentBeforeOf(baseline))) throw new Error('claudeSettings agent baseline contradicts the prior settings.');
  const ownedRules = owned as Record<SettingsCategory, string[]>;
  for (const category of settingsCategories) {
    const priorKeys = new Set(ruleStringsOf(baseline, category).map(rule => settingsRuleKey(category, rule)));
    const installedRules = settingsRuleList(installed, category) ?? [];
    for (const rule of ownedRules[category]) {
      if (priorKeys.has(settingsRuleKey(category, rule))) throw new Error('claudeSettings owns a pre-existing settings rule.');
      if (!installedRules.includes(rule)) throw new Error('claudeSettings owns a rule missing from the installed settings.');
    }
  }
  // A created key may be absent from the installed settings: the user, or a later deselection, may have removed the
  // empty key. Uninstall then has nothing to remove for it, so the evidence stays valid (#295 F3, ADR-016 point 2).
  for (const key of createdKeys as string[]) {
    if (hasSettingsKey(baseline, key)) throw new Error('claudeSettings created key already existed in the prior settings.');
  }
  return value as unknown as ClaudeSettingsOwnership;
}

export type ClaudeSettingsRestore =
  | { kind: 'conflict'; reason: string }
  | { kind: 'noop'; actions: string[] }
  /** `next` undefined removes the file. `keepsEdits` is false when the result is the recorded prior state or removal. */
  | { kind: 'write'; next: Buffer | undefined; keepsEdits: boolean; actions: string[] };

const editJson = (text: string, path: (string | number)[], value: unknown): string =>
  applyEdits(text, modify(text, path, value, { formattingOptions: { insertSpaces: true, tabSize: 2, eol: text.includes('\r\n') ? '\r\n' : '\n' } }));

/**
 * Plans the uninstall of settings.json for a receipt that records claudeSettings (#295). Removes only owned rules
 * (one exact occurrence each), an owned agent still "lead", and created keys once empty. Everything else is kept.
 * Returns the exact prior bytes when the result equals the prior settings, and removes the file only when it was
 * absent before and nothing else remains.
 */
export function planClaudeSettingsRestore(
  ownership: ClaudeSettingsOwnership,
  file: { path: string; before: SettingsEvidenceState },
  current: Buffer | undefined,
  /** False for the solo profile (#281): the harness never writes `agent`, so an agent value is never restored or removed. */
  options: { restoreAgent?: boolean } = {}
): ClaudeSettingsRestore {
  const restoreAgent = options.restoreAgent ?? true;
  const path = file.path;
  const conflict = (reason: string): ClaudeSettingsRestore => ({ kind: 'conflict', reason });
  const beforeAbsent = file.before.absent === true;
  const beforeText = beforeAbsent ? undefined : settingsStateText(file.before);
  if (!beforeAbsent && beforeText === undefined) return conflict('prior settings content is unavailable');
  let beforeSettings: Record<string, unknown> | undefined;
  if (beforeText !== undefined) {
    try { beforeSettings = parseSettingsText(beforeText); }
    catch { return conflict('prior settings content is not a JSON object'); }
  }
  if (current === undefined) return beforeAbsent ? { kind: 'noop', actions: [] } : conflict('settings.json is missing; its prior content was recorded');
  if (beforeText !== undefined && current.equals(Buffer.from(beforeText, 'utf8'))) return { kind: 'noop', actions: [`${path}: already restored`] };
  const text = current.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(current)) return conflict('settings.json is not valid UTF-8');
  let settings: Record<string, unknown>;
  try { settings = parseSettingsText(text); }
  catch { return conflict('settings.json is not valid JSON or its root is not an object'); }
  const permissions = record(settings.permissions) ? settings.permissions : undefined;
  if (settings.permissions !== undefined && !permissions) return conflict('permissions is not an object');
  for (const category of settingsCategories) {
    if (permissions && permissions[category] !== undefined && !Array.isArray(permissions[category])) return conflict(`permissions.${category} is not an array`);
  }

  const created = new Set(ownership.createdKeys);
  const actions: string[] = [];
  let edited = text;
  if (restoreAgent && 'absent' in ownership.agentBefore) {
    if (settings.agent === 'lead') edited = editJson(edited, ['agent'], undefined);
    else if (settings.agent !== undefined) actions.push(`${path}: kept agent "${String(settings.agent)}" (changed after install)`);
  }
  const removedCategories = new Set<string>();
  for (const category of settingsCategories) {
    const list = permissions?.[category];
    if (!Array.isArray(list)) continue;
    const working = [...list] as unknown[];
    for (const rule of ownership.owned[category]) {
      const at = working.indexOf(rule);
      if (at >= 0) working.splice(at, 1);
    }
    // A further copy is any remaining entry with the same identity. Allow rules compare trimmed, so a padded copy the user
    // made of an owned rule is kept and reported, never removed (#295 F9).
    for (const rule of ownership.owned[category]) {
      const identity = settingsRuleKey(category, rule);
      if (working.some(item => typeof item === 'string' && settingsRuleKey(category, item) === identity)) {
        actions.push(`${path}: kept a further copy of harness rule permissions.${category} "${rule}"`);
      }
    }
    if (working.length === 0 && created.has(`permissions.${category}`)) {
      edited = editJson(edited, ['permissions', category], undefined);
      removedCategories.add(category);
    } else if (working.length !== list.length) {
      edited = editJson(edited, ['permissions', category], working);
    }
  }
  if (permissions && created.has('permissions') && Object.keys(permissions).every(key => removedCategories.has(key))) {
    edited = editJson(edited, ['permissions'], undefined);
  }

  let parsedEdited: unknown;
  try { parsedEdited = JSON.parse(edited); }
  catch { return conflict('settings.json could not be edited safely'); }
  // Key order and layout do not count as an edit (#295 F1); array order still does, so a reordered user rule is kept.
  if (beforeSettings !== undefined && isDeepStrictEqual(parsedEdited, beforeSettings)) {
    return { kind: 'write', next: Buffer.from(beforeText!, 'utf8'), keepsEdits: false, actions: [`${path}: restore prior config`, ...actions] };
  }
  if (edited === text) return { kind: 'noop', actions: [...actions, `${path}: no harness entries left to remove`] };
  if (beforeAbsent && isEmptyRecord(parsedEdited)) return { kind: 'write', next: undefined, keepsEdits: false, actions: [`${path}: remove installer-created config`] };
  return { kind: 'write', next: Buffer.from(edited, 'utf8'), keepsEdits: true, actions: [`${path}: remove harness entries; keep your edits`, ...actions] };
}
