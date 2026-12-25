/** Pure reconciliation for OpenCode's ordered, last-match permission rules. */
import { isOpenCodeGuardrailRule } from './security-guardrails.ts';
export interface PermissionRule { action: string; resource: string; effect: 'allow' | 'ask' | 'deny' }
export interface PermissionRequirement { rule: PermissionRule; sources: readonly string[] }
export interface AttributedRule { rule: PermissionRule; sources: readonly string[] }
export interface PermissionConflict { code: string; message: string }
export interface ReconciliationPreview {
  additions: PermissionRule[];
  removals: PermissionRule[];
  retainedObsolete: AttributedRule[];
  order: PermissionRule[];
  conflicts: PermissionConflict[];
  /** Earlier allow/ask rules that a relocated universal deny now follows again (owned or unowned). */
  nowLive?: PermissionRule[];
}
export interface ReconciliationResult { rules: PermissionRule[]; provenance: AttributedRule[]; preview: ReconciliationPreview }
export interface ReconcileOptions {
  existing: readonly PermissionRule[];
  desired: readonly PermissionRequirement[];
  prior?: readonly AttributedRule[];
  /** Full previously saved order; required to detect movement relative to unowned rules. */
  previousOrder?: readonly PermissionRule[];
  /** Only these source identities are being replaced; other requirements remain active. */
  retiringSources?: readonly string[];
  removeObsolete?: readonly PermissionRule[];
  initialInstall?: boolean;
}

const identity = (r: PermissionRule) => JSON.stringify([r.action, r.resource]);
const same = (a: PermissionRule, b: PermissionRule) => identity(a) === identity(b) && a.effect === b.effect;
function covers(a: PermissionRule, b: PermissionRule): boolean {
  if (a.action !== '*' && a.action !== b.action) return false;
  return a.resource === '*' || a.resource === b.resource || a.resource.endsWith('*')
    && !/[*?\[\]{}]/.test(a.resource.slice(0, -1)) && b.resource.startsWith(a.resource.slice(0, -1));
}
const valid = (r: PermissionRule) => r && typeof r.action === 'string' && typeof r.resource === 'string'
  && ['allow', 'ask', 'deny'].includes(r.effect) && Object.keys(r).every(k => ['action', 'resource', 'effect'].includes(k));

function overlap(a: PermissionRule, b: PermissionRule): boolean | 'unknown' {
  const action = patternOverlap(a.action, b.action), resource = patternOverlap(a.resource, b.resource);
  if (action === false || resource === false) return false;
  return action === 'unknown' || resource === 'unknown' ? 'unknown' : true;
}
function patternOverlap(a: string, b: string): boolean | 'unknown' {
  if (a === b || a === '*' || b === '*') return true;
  const prefix = (s: string) => s.endsWith('*') && !/[*?\[\]{}]/.test(s.slice(0, -1)) ? s.slice(0, -1) : undefined;
  const x = prefix(a), y = prefix(b);
  if (x !== undefined && y !== undefined) return x.startsWith(y) || y.startsWith(x);
  if (x !== undefined && !/[*?\[\]{}]/.test(b)) return b.startsWith(x);
  if (y !== undefined && !/[*?\[\]{}]/.test(a)) return a.startsWith(y);
  if (/[\[\]{}]/.test(a + b)) return 'unknown';
  return /[*?]/.test(a + b) ? starGlobsIntersect(a, b) : false;
}
/** Exact intersection test for globs whose only wildcards are `*` (any run) and `?` (one character). */
function starGlobsIntersect(a: string, b: string): boolean {
  const seen = new Set<string>();
  const visit = (i: number, j: number): boolean => {
    const key = `${i},${j}`;
    if (seen.has(key)) return false;
    seen.add(key);
    if (i === a.length && j === b.length) return true;
    if (a[i] === '*' && (visit(i + 1, j) || j < b.length && visit(i, j + 1))) return true;
    if (b[j] === '*' && (visit(i, j + 1) || i < a.length && visit(i + 1, j))) return true;
    return i < a.length && j < b.length && a[i] !== '*' && b[j] !== '*' && (a[i] === b[j] || a[i] === '?' || b[j] === '?') && visit(i + 1, j + 1);
  };
  return visit(0, 0);
}
const requiredDenial = (rule: PermissionRule) => rule.effect === 'deny' && (rule.action === 'shell' && /^gh(?:\.exe)? pr merge(?: \*)?$/.test(rule.resource) || isOpenCodeGuardrailRule(rule));

export function reconcilePermissions(options: ReconcileOptions): ReconciliationResult {
  let rules = options.existing.map(r => ({ ...r }));
  const prior = options.prior ?? [];
  const conflicts: PermissionConflict[] = [];
  const conflict = (code: string, message: string) => conflicts.push({ code, message });
  const additions: PermissionRule[] = [], removals: PermissionRule[] = [];
  const retainedObsolete: AttributedRule[] = [];
  const owned = new Map<string, Set<string>>();
  if (options.initialInstall && rules.length) conflict('initial-install', 'Initial installation requires an empty permission list.');
  if (![...rules, ...options.desired.map(d => d.rule), ...prior.map(p => p.rule)].every(valid)) {
    conflict('invalid-rule', 'Unsupported permission rule shape.');
    return { rules, provenance: [...prior], preview: { additions: [], removals: [], retainedObsolete: [], order: rules, conflicts } };
  }
  for (const rule of rules) if (rules.some(other => identity(other) === identity(rule) && other.effect !== rule.effect)) conflict('identity', 'Contradictory existing permission identity.');
  let last = -1;
  for (const p of prior) {
    const matches = rules.flatMap((r, i) => same(r, p.rule) ? [i] : []);
    const at = matches[0] ?? -1;
    if (matches.length !== 1 || at <= last || owned.has(identity(p.rule))) conflict('invalid-prior', 'Prior rule is missing, duplicated, edited, or reordered.');
    last = at;
    owned.set(identity(p.rule), new Set(p.sources.filter(s => !options.retiringSources?.includes(s))));
  }
  if (options.previousOrder) {
    // All surviving old identities must remain uniquely identifiable and in order.
    let position = -1;
    for (const old of options.previousOrder) {
      const matches = rules.flatMap((r, i) => same(r, old) ? [i] : []);
      if (!matches.length) continue;
      const at = matches[0]!;
      if (matches.length !== 1 || at <= position) conflict('invalid-order', 'Previously saved permission order is ambiguous or changed.');
      position = at;
    }
  }
  // A policy may change the effect of a rule only the retiring sources own, or relocate a
  // misordered universal deny default that shadows earlier non-deny rules. The old rule goes
  // first so nothing is checked against it, and the new one takes the ordinary addition path.
  // Earlier non-deny rules shadowed by a relocated deny are recorded, so the ones native policy
  // desires exactly may pass the relocation and become live (nowLive); all others still block.
  const isUniversalDeny = (rule: PermissionRule) => rule.action === '*' && rule.resource === '*' && rule.effect === 'deny';
  const rulesAfterRemovedUniversal = new Set<PermissionRule>();
  const relocatedShadowed = new Set<PermissionRule>();
  for (const req of options.desired) {
    const matches = rules.filter(r => identity(r) === identity(req.rule));
    const old = matches[0];
    if (matches.length !== 1 || !old || requiredDenial(old)) continue;
    const misorderedUniversalDeny = isUniversalDeny(old) && old.effect === req.rule.effect && rules.slice(0, rules.indexOf(old)).some(earlier => earlier.effect !== 'deny');
    if (old.effect === req.rule.effect && !misorderedUniversalDeny) continue;
    if (!prior.some(p => same(p.rule, old)) || owned.get(identity(old))?.size !== 0) continue;
    const oldIndex = rules.indexOf(old);
    if (misorderedUniversalDeny) for (const earlier of rules.slice(0, oldIndex)) if (earlier.effect !== 'deny') relocatedShadowed.add(earlier);
    if (old.action === '*' && old.resource === '*') {
      for (const trailing of rules.slice(oldIndex + 1)) rulesAfterRemovedUniversal.add(trailing);
    }
    rules.splice(oldIndex, 1);
    removals.push({ ...old });
  }
  for (const req of options.desired) {
    if (!req.sources.length || req.sources.some(s => !s.trim())) conflict('source', 'Requirements need nonempty source identities.');
    const matches = rules.filter(r => identity(r) === identity(req.rule));
    if (matches.some(r => r.effect !== req.rule.effect) || matches.length > 1) {
      conflict('identity', `Conflicting existing permission rule ${req.rule.action} ${req.rule.resource}.`);
      continue;
    }
    if (matches.length) {
      if (requiredDenial(req.rule) && rules.slice(rules.indexOf(matches[0]!) + 1).some(r => r.effect !== 'deny' && overlap(req.rule, r) !== false)) conflict('last-match', `Existing required denial ${req.rule.action} ${req.rule.resource} is overridden by a later rule.`);
      req.sources.forEach(s => owned.get(identity(req.rule))?.add(s));
      continue; // A coincidental match never becomes owned.
    }
    // Security guardrails stay last: a new non-deny rule lands before the first one it overlaps,
    // and native non-guardrail rules stay before all security guardrails while preserving integration appends.
    const isNativeNonGuardrail = !requiredDenial(req.rule) && req.sources.length > 0 && req.sources.every(s => s.startsWith('native:'));
    const firstOverlappingGuardrail = req.rule.effect === 'deny' ? -1 : rules.findIndex(r => isOpenCodeGuardrailRule(r) && overlap(req.rule, r) !== false);
    const firstGuardrail = isNativeNonGuardrail ? rules.findIndex(isOpenCodeGuardrailRule) : -1;
    const bounds = [firstOverlappingGuardrail, firstGuardrail].filter(index => index >= 0);
    const bound = bounds.length ? Math.min(...bounds) : rules.length;
    const universalDenyConflictReason = (index: number, r: PermissionRule): 'deny-shadowed' | 'unowned' | 'retained' | 'obsolete' => {
      if (rules.slice(0, index).some(earlier => earlier.effect === 'deny' && overlap(earlier, r) !== false)) return 'deny-shadowed';
      if (!owned.has(identity(r))) return 'unowned';
      if (owned.get(identity(r))?.size) return 'retained';
      return 'obsolete';
    };
    // Only an unowned, non-guardrail, non-required rule that native policy desires exactly may pass a relocated deny.
    const isNativeDesired = (r: PermissionRule) => {
      const matching = options.desired.filter(d => same(d.rule, r));
      return matching.length > 0 && matching.every(d => d.sources.length > 0 && d.sources.every(s => s.startsWith('native:')));
    };
    const isRelocatedNativeMatch = (r: PermissionRule) => relocatedShadowed.has(r) && !owned.has(identity(r)) && !requiredDenial(r) && !isOpenCodeGuardrailRule(r) && isNativeDesired(r);
    const isUniversalDenyFallback = (index: number, r: PermissionRule) =>
      isUniversalDeny(req.rule) &&
      (r.action !== '*' || r.resource !== '*') &&
      ((options.desired.some(d => same(d.rule, r)) && owned.has(identity(r))) || rulesAfterRemovedUniversal.has(r) || isRelocatedNativeMatch(r)) &&
      !rules.slice(0, index).some(earlier => earlier.effect === 'deny' && overlap(earlier, r) !== false);
    const isFallbackFor = (index: number, r: PermissionRule) =>
      isUniversalDenyFallback(index, r) ||
      (req.rule.effect === 'ask' &&
        ((req.rule.resource === '*' && r.resource !== '*') ||
          (req.rule.resource.endsWith(' *') && r.resource.startsWith(req.rule.resource.slice(0, -1)))));
    // Pass 1 passes end = bound and Pass 2 passes end = insertAt: exemption stops at the insertion point
    // so a covering rule placed at or after insertAt cannot exempt an earlier restriction that req.rule would override.
    const isExemptBefore = (index: number, end: number, r: PermissionRule) =>
      rules.slice(index + 1, end).some(later => covers(later, req.rule)) ||
      // Only attributable native universal defaults can be refined by later setup.
      (r.action === '*' && r.resource === '*' && prior.some(p => same(p.rule, r) && p.sources.some(s => s.startsWith('native:'))));
    const conflictingRelation = (r: PermissionRule): boolean | 'unknown' => {
      // A single new policy batch has an explicitly reviewed internal order.
      if (additions.some(a => same(a, r))) return false;
      const relation = overlap(req.rule, r);
      return r.effect === req.rule.effect ? false : relation;
    };
    let insertAt = bound;
    // Pass 1: compute the earliest insertion point before any conflicting or narrower pre-bound rule.
    for (let index = 0; index < bound; index++) {
      const r = rules[index]!;
      if (conflictingRelation(r) !== true || isExemptBefore(index, bound, r)) continue;
      if (isFallbackFor(index, r)) insertAt = Math.min(insertAt, index);
    }
    // Pass 2: verify no overlap or last-match conflict on either side of insertAt.
    // Invariant: guardrails at index >= insertAt are always lawful — non-deny rules land at or before
    // firstOverlappingGuardrail (so later guardrails still win in last-match evaluation), and deny rules share the same effect.
    for (let index = 0; index < rules.length; index++) {
      const r = rules[index]!;
      if (index >= insertAt && isOpenCodeGuardrailRule(r)) continue;
      const relation = conflictingRelation(r);
      if (relation === 'unknown') conflict('overlap', 'Cannot establish safe permission overlap.');
      if (relation !== true) continue;
      if (index < insertAt) {
        if (isExemptBefore(index, insertAt, r)) continue;
        if (!isFallbackFor(index, r) && (isUniversalDeny(req.rule) || (req.rule.effect !== 'deny' && r.effect === 'deny') || (req.rule.effect === 'allow' && r.effect === 'ask' && !covers(r, req.rule)))) {
          conflict('last-match', isUniversalDeny(req.rule)
            ? `Cannot place/relocate * * deny because it would re-enable ${universalDenyConflictReason(index, r)} rule ${r.action} ${r.resource}.`
            : `Cannot override existing restriction ${r.action} ${r.resource}.`);
        }
      } else if (!isFallbackFor(index, r)) {
        // Applies to both native: and integration: insertions whenever a non-fallback rule lands before an overlapping custom rule (at/after insertAt, including post-guardrail rules).
        conflict('last-match', isUniversalDeny(req.rule)
          ? `Cannot place/relocate * * deny because it would re-enable ${universalDenyConflictReason(index, r)} rule ${r.action} ${r.resource}.`
          : `Cannot insert ${req.rule.action} ${req.rule.resource} before overlapping rule ${r.action} ${r.resource}.`);
      }
    }
    rules.splice(insertAt, 0, { ...req.rule });
    additions.push({ ...req.rule });
    owned.set(identity(req.rule), new Set(req.sources));
  }
  for (const p of prior) {
    if (owned.get(identity(p.rule))?.size) continue;
    if (options.removeObsolete?.some(r => same(r, p.rule))) {
      rules = rules.filter(r => !same(r, p.rule));
      removals.push({ ...p.rule });
      owned.delete(identity(p.rule));
    } else retainedObsolete.push({ rule: { ...p.rule }, sources: [] });
  }
  for (const rule of options.removeObsolete ?? []) {
    if (!prior.some(p => same(p.rule, rule)) || owned.get(identity(rule))?.size) conflict('removal', 'Removal requires obsolete, attributable evidence with no active sources.');
  }
  // Conflicts are transactional: no partially applicable plan escapes to writers.
  if (conflicts.length) return { rules: options.existing.map(r => ({ ...r })), provenance: prior.map(p => ({ rule: { ...p.rule }, sources: [...p.sources] })), preview: { additions: [], removals: [], retainedObsolete: [], order: [...options.existing], conflicts } };
  const provenance = rules.filter(r => owned.has(identity(r))).map(rule => ({ rule: { ...rule }, sources: [...owned.get(identity(rule))!].sort() }));
  // Earlier shadowed rules that now follow the final universal deny are live again, whether owned or unowned.
  let denyIndex = -1;
  rules.forEach((rule, index) => { if (isUniversalDeny(rule)) denyIndex = index; });
  const nowLive = rules.flatMap((rule, index) => denyIndex >= 0 && index > denyIndex && relocatedShadowed.has(rule) ? [{ ...rule }] : []);
  return { rules, provenance, preview: { additions, removals, retainedObsolete, order: [...rules], conflicts, ...(nowLive.length ? { nowLive } : {}) } };
}

/** Preview lines for rules a relocated `* * deny` made live, shared by install and update output. */
export function nowLiveLines(plan: Pick<ReconciliationResult, 'preview' | 'provenance'> | undefined): string[] {
  return (plan?.preview.nowLive ?? []).map(rule => {
    const owned = (plan?.provenance ?? []).some(entry => entry.rule.action === rule.action && entry.rule.resource === rule.resource && entry.rule.effect === rule.effect);
    return `    ! now live: ${JSON.stringify(rule)} (${owned ? 'harness-owned' : 'not harness-owned; kept on uninstall'})`;
  });
}
