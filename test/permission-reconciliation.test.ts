import test from "node:test";
import assert from "node:assert/strict";
import { nowLiveLines, reconcilePermissions, type PermissionRule } from "../src/permission-reconciliation.ts";
import { isOpenCodeGuardrailRule, openCodeGuardrailRules } from "../src/security-guardrails.ts";
const r = (action: string, resource: string, effect: PermissionRule["effect"]): PermissionRule => ({ action, resource, effect });

test("only inserted/prior evidenced rules receive shared provenance; obsolete defaults to keep", () => {
  const managed = r("shell", "gh *", "ask"), coincidental = r("shell", "git *", "ask");
  const result = reconcilePermissions({ existing: [coincidental, managed], prior: [{ rule: managed, sources: ["old"] }], desired: [{ rule: managed, sources: ["new"] }], });
  assert.deepEqual(result.provenance, [{ rule: managed, sources: ["new", "old"] }]);
  const kept = reconcilePermissions({ existing: [managed], prior: [{ rule: managed, sources: ["old"] }], desired: [], retiringSources: ['old'] });
  assert.deepEqual(kept.preview.retainedObsolete, [{ rule: managed, sources: [] }]);
  assert.deepEqual(kept.preview.removals, []);
  const removed = reconcilePermissions({ existing: [managed], prior: [{ rule: managed, sources: ["old"] }], desired: [], retiringSources: ['old'], removeObsolete: [managed] });
  assert.deepEqual(removed.rules, []);
});

test("deny/ask matching later rule prevents broad allow; restrictions stay ordered", () => {
  const restriction = r("shell", "gh pr merge *", "deny");
  const result = reconcilePermissions({ existing: [restriction], desired: [{ rule: r("shell", "gh *", "allow"), sources: ["integration"] }] });
  assert.equal(result.preview.conflicts.length, 1);
  assert.deepEqual(result.rules, [restriction]);
});

test("GH ASK fallback inserts before scoped constraints and merge denial remains last", () => {
  const scoped = r("shell", "gh pr create *", "allow"), deny = r("shell", "gh pr merge *", "deny");
  const result = reconcilePermissions({ existing: [scoped, deny], desired: [{ rule: r("shell", "gh *", "ask"), sources: ["integration"] }] });
  assert.deepEqual(result.rules, [r("shell", "gh *", "ask"), scoped, deny]);
});

test("edited, moved, and indistinguishable prior rules fail closed for removal", () => {
  const a = r("shell", "a *", "ask"), b = r("shell", "b *", "ask");
  for (const existing of [[r("shell", "a *", "deny")], [b, a], [a, a]]) {
    const result = reconcilePermissions({ existing, previousOrder: [a, b], prior: [{ rule: a, sources: ["x"] }], desired: [], retiringSources: ['x'], removeObsolete: [a] });
    assert.ok(result.preview.conflicts.length);
    assert.deepEqual(result.preview.removals, []);
  }
});

test('retiring one shared source retains the other and cannot remove its rule', () => {
  const rule = r('shell', 'gh *', 'ask');
  const input = { existing: [rule], prior: [{ rule, sources: ['native', 'github'] }], desired: [], retiringSources: ['github'] };
  assert.deepEqual(reconcilePermissions(input).provenance, [{ rule, sources: ['native'] }]);
  assert.ok(reconcilePermissions({ ...input, removeObsolete: [rule] }).preview.conflicts.length);
});

test('fresh policy can refine its own defaults, with final merge denies', () => {
  const policy = [r('*', '*', 'deny'), r('shell', '*', 'ask'), r('shell', 'gh pr create *', 'allow'), r('shell', 'gh pr merge *', 'deny')];
  const result = reconcilePermissions({ existing: [], initialInstall: true, desired: policy.map(rule => ({ rule, sources: ['native'] })) });
  assert.deepEqual(result.rules, policy);
  assert.deepEqual(result.preview.conflicts, []);
  assert.equal(result.provenance.length, policy.length);
});

test('wildcard action restrictions follow GH fallbacks and conflicts roll back all additions', () => {
  const deny = r('*', 'gh pr merge *', 'deny');
  const fallback = r('shell', 'gh *', 'ask');
  assert.deepEqual(reconcilePermissions({ existing: [deny], desired: [{ rule: fallback, sources: ['github'] }] }).rules, [fallback, deny]);
  const result = reconcilePermissions({ existing: [deny], desired: [{ rule: r('read', '*', 'allow'), sources: ['native'] }, { rule: r('shell', 'gh *', 'allow'), sources: ['github'] }] });
  assert.deepEqual(result.rules, [deny]);
  assert.deepEqual(result.preview.additions, []);
});

test("unknown matching rules are not ownership evidence", () => {
  const rule = r("shell", "exact", "ask");
  const result = reconcilePermissions({ existing: [rule], desired: [{ rule, sources: ["native"] }] });
  assert.deepEqual(result.provenance, []);
});

test('ambiguous action globs cannot bypass a user restriction', () => {
  const restriction = r('service_*', '*', 'deny');
  const result = reconcilePermissions({ existing: [restriction], desired: [{ rule: r('service_publish', '*', 'allow'), sources: ['integration'] }] });
  assert.ok(result.preview.conflicts.length);
  assert.deepEqual(result.rules, [restriction]);
});

test('duplicate contradictory identities fail closed without additions or mutation', () => {
  const duplicate = r('read', 'src/*', 'deny');
  const existing = [duplicate, { ...duplicate }];
  const before = structuredClone(existing);
  const result = reconcilePermissions({ existing, desired: [{ rule: r('read', 'src/*', 'allow'), sources: ['native'] }] });
  assert.ok(result.preview.conflicts.some(conflict => conflict.code === 'identity'));
  assert.deepEqual(result.rules, before);
  assert.deepEqual(result.preview.additions, []);
  assert.deepEqual(existing, before);
});

test('native skill rules insert before security guardrails while integration rules keep append order and post-guardrail custom denies conflict', () => {
  const base = [r('*', '*', 'deny'), r('read', '*', 'allow'), r('edit', '*', 'allow')];
  const guardrails = openCodeGuardrailRules(base);
  const existing = [...base, ...guardrails];
  const skillAllow = r('skill', 'harness-procedure-documentation-impact', 'allow');
  const desired = [...base, skillAllow, ...guardrails].map(rule => ({ rule, sources: ['native:implementer'] }));
  const updated = reconcilePermissions({
    existing,
    prior: existing.map(rule => ({ rule, sources: ['native:implementer'] })),
    previousOrder: existing,
    desired,
    retiringSources: ['native:implementer'],
  });
  assert.deepEqual(updated.preview.conflicts, []);
  assert.deepEqual(updated.preview.additions, [skillAllow]);
  const guards = updated.rules.map(isOpenCodeGuardrailRule);
  assert.ok(guards.indexOf(true) >= 0 && guards.slice(guards.indexOf(true)).every(Boolean), 'guardrails stay contiguous at the end');
  assert.ok(updated.rules.findIndex(rule => rule.action === 'skill') < guards.indexOf(true), 'native skill rule inserts before guardrails');

  const integrationRule = r('shell', 'gh pr view', 'allow');
  const withIntegration = reconcilePermissions({
    existing,
    prior: existing.map(rule => ({ rule, sources: ['native:external'] })),
    previousOrder: existing,
    desired: [{ rule: integrationRule, sources: ['integration:gh'] }],
  });
  assert.deepEqual(withIntegration.preview.conflicts, []);
  assert.deepEqual(withIntegration.rules.at(-1), integrationRule);

  const customDenyAfterGuardrails = r('skill', '*', 'deny');
  const blocked = reconcilePermissions({
    existing: [...existing, customDenyAfterGuardrails],
    prior: existing.map(rule => ({ rule, sources: ['native:implementer'] })),
    previousOrder: [...existing, customDenyAfterGuardrails],
    desired,
    retiringSources: ['native:implementer'],
  });
  assert.ok(blocked.preview.conflicts.some(conflict => conflict.code === 'last-match'));
  assert.deepEqual(blocked.rules, [...existing, customDenyAfterGuardrails]);
});

test('native non-guardrail rules conflict when inserted before overlapping post-guardrail rules unless broad ask fallback', () => {
  const base = [r('*', '*', 'deny'), r('read', '*', 'allow'), r('shell', '*', 'ask')];
  const guardrails = openCodeGuardrailRules(base);
  const existing = [...base, ...guardrails];
  const prior = existing.map(rule => ({ rule, sources: ['native:external'] }));

  for (const postGuardrail of [r('skill', '*', 'allow'), r('skill', '*', 'ask')]) {
    const denyBefore = reconcilePermissions({
      existing: [...existing, postGuardrail],
      prior,
      previousOrder: [...existing, postGuardrail],
      desired: [{ rule: r('skill', 'harness-procedure-unit-tests', 'deny'), sources: ['native:external'] }],
    });
    assert.ok(denyBefore.preview.conflicts.some(conflict => conflict.code === 'last-match'), `deny vs post-guardrail ${postGuardrail.effect}`);
    assert.deepEqual(denyBefore.rules, [...existing, postGuardrail]);
  }

  for (const postGuardrail of [r('skill', '*', 'allow'), r('skill', '*', 'deny')]) {
    const askBefore = reconcilePermissions({
      existing: [...existing, postGuardrail],
      prior,
      previousOrder: [...existing, postGuardrail],
      desired: [{ rule: r('skill', 'harness-procedure-unit-tests', 'ask'), sources: ['native:external'] }],
    });
    assert.ok(askBefore.preview.conflicts.some(conflict => conflict.code === 'last-match'), `non-fallback ask vs post-guardrail ${postGuardrail.effect}`);
    assert.deepEqual(askBefore.rules, [...existing, postGuardrail]);
  }

  const postCoveringAsk = r('skill', '*', 'ask');
  const allowBeforeAsk = reconcilePermissions({
    existing: [...existing, postCoveringAsk],
    prior,
    previousOrder: [...existing, postCoveringAsk],
    desired: [{ rule: r('skill', 'harness-procedure-unit-tests', 'allow'), sources: ['native:external'] }],
  });
  assert.ok(allowBeforeAsk.preview.conflicts.some(conflict => conflict.code === 'last-match'), 'allow vs post-guardrail covering ask');
  assert.deepEqual(allowBeforeAsk.rules, [...existing, postCoveringAsk]);

  const postNarrowAllow = r('shell', 'gh pr view', 'allow');
  const broadFallback = r('shell', 'gh *', 'ask');
  const fallbackBeforeAllow = reconcilePermissions({
    existing: [...existing, postNarrowAllow],
    prior,
    previousOrder: [...existing, postNarrowAllow],
    desired: [{ rule: broadFallback, sources: ['native:external'] }],
  });
  assert.deepEqual(fallbackBeforeAllow.preview.conflicts, []);
  const firstGuard = fallbackBeforeAllow.rules.findIndex(isOpenCodeGuardrailRule);
  assert.ok(fallbackBeforeAllow.rules.findIndex(rule => rule.action === 'shell' && rule.resource === 'gh *' && rule.effect === 'ask') < firstGuard);
  assert.deepEqual(fallbackBeforeAllow.rules.at(-1), postNarrowAllow);
});

test('non-skill native additions respect custom post-guardrail rules and conflicts', () => {
  const base = [r('*', '*', 'deny'), r('read', '*', 'allow'), r('shell', '*', 'ask')];
  const guardrails = openCodeGuardrailRules(base);
  const existing = [...base, ...guardrails];
  const prior = existing.map(rule => ({ rule, sources: ['native:implementer'] }));

  const unrelatedPostGuardrail = r('shell', 'npm test', 'allow');
  const readAllow = r('read', 'docs/*', 'allow');
  const compatible = reconcilePermissions({
    existing: [...existing, unrelatedPostGuardrail],
    prior,
    previousOrder: [...existing, unrelatedPostGuardrail],
    desired: [{ rule: readAllow, sources: ['native:implementer'] }],
  });
  assert.deepEqual(compatible.preview.conflicts, []);
  const firstGuard = compatible.rules.findIndex(isOpenCodeGuardrailRule);
  assert.ok(compatible.rules.findIndex(rule => rule.action === 'read' && rule.resource === 'docs/*') < firstGuard);
  assert.deepEqual(compatible.rules.at(-1), unrelatedPostGuardrail);

  const postReadDeny = r('read', 'src/secret.txt', 'deny');
  const readConflict = reconcilePermissions({
    existing: [...existing, postReadDeny],
    prior,
    previousOrder: [...existing, postReadDeny],
    desired: [{ rule: r('read', 'src/*', 'allow'), sources: ['native:implementer'] }],
  });
  assert.ok(readConflict.preview.conflicts.some(conflict => conflict.code === 'last-match'));
  assert.deepEqual(readConflict.rules, [...existing, postReadDeny]);

  const postShellDeny = r('shell', 'git *', 'deny');
  const shellConflict = reconcilePermissions({
    existing: [...existing, postShellDeny],
    prior,
    previousOrder: [...existing, postShellDeny],
    desired: [{ rule: r('shell', 'git status', 'allow'), sources: ['native:implementer'] }],
  });
  assert.ok(shellConflict.preview.conflicts.some(conflict => conflict.code === 'last-match'));
  assert.deepEqual(shellConflict.rules, [...existing, postShellDeny]);

  const postShellAllow = r('shell', 'git status', 'allow');
  const shellFallback = reconcilePermissions({
    existing: [...existing, postShellAllow],
    prior,
    previousOrder: [...existing, postShellAllow],
    desired: [{ rule: r('shell', 'git *', 'ask'), sources: ['native:implementer'] }],
  });
  assert.deepEqual(shellFallback.preview.conflicts, []);
  assert.ok(shellFallback.rules.findIndex(rule => rule.action === 'shell' && rule.resource === 'git *' && rule.effect === 'ask') < shellFallback.rules.findIndex(isOpenCodeGuardrailRule));
  assert.deepEqual(shellFallback.rules.at(-1), postShellAllow);
});

test('integration rules conflict when overriding or shadowed by post-guardrail user rules unless broad ask fallback', () => {
  const base = [r('*', '*', 'deny'), r('shell', '*', 'ask')];
  const guardrails = openCodeGuardrailRules(base);
  const existing = [...base, ...guardrails];
  const prior = existing.map(rule => ({ rule, sources: ['native:external'] }));

  // Non-guardrail-overlapping integration rule lands at rules.length, after the post-guardrail user deny: fails closed with last-match.
  const userGhDeny = r('shell', 'gh *', 'deny');
  const blockedAppended = reconcilePermissions({
    existing: [...existing, userGhDeny],
    prior,
    previousOrder: [...existing, userGhDeny],
    desired: [{ rule: r('shell', 'gh pr view', 'allow'), sources: ['integration:gh'] }],
  });
  assert.ok(blockedAppended.preview.conflicts.some(conflict => conflict.code === 'last-match'));
  assert.deepEqual(blockedAppended.rules, [...existing, userGhDeny]);

  // Guardrail-overlapping integration allow lands before guardrails and before a post-guardrail user deny/ask: fails closed with last-match.
  for (const userRule of [r('shell', 'git push origin main', 'deny'), r('shell', 'git push origin main', 'ask')]) {
    const blockedBeforeGuard = reconcilePermissions({
      existing: [...existing, userRule],
      prior,
      previousOrder: [...existing, userRule],
      desired: [{ rule: r('shell', 'git push *', 'allow'), sources: ['integration:git'] }],
    });
    assert.ok(blockedBeforeGuard.preview.conflicts.some(conflict => conflict.code === 'last-match'), userRule.effect);
    assert.deepEqual(blockedBeforeGuard.rules, [...existing, userRule]);
  }

  // Broad integration ask fallback before a narrower post-guardrail allow succeeds and keeps the narrower allow last.
  const userNarrowAllow = r('shell', 'gh pr view', 'allow');
  const fallback = r('shell', 'gh *', 'ask');
  const allowedFallback = reconcilePermissions({
    existing: [...existing, userNarrowAllow],
    prior,
    previousOrder: [...existing, userNarrowAllow],
    desired: [{ rule: fallback, sources: ['integration:gh'] }],
  });
  assert.deepEqual(allowedFallback.preview.conflicts, []);
  assert.deepEqual(allowedFallback.rules.slice(-2), [fallback, userNarrowAllow]);
});

test('covering rule at or after insertion point does not exempt an earlier restriction', () => {
  const guard = r('shell', 'git reset --hard', 'deny');
  const earlierDeny = r('shell', '*', 'deny');
  const laterCoveringAllow = r('shell', '*', 'allow');
  const existing = [earlierDeny, guard, laterCoveringAllow];
  const result = reconcilePermissions({
    existing,
    prior: [
      { rule: earlierDeny, sources: ['custom:user'] },
      { rule: guard, sources: ['native:implementer'] },
    ],
    previousOrder: existing,
    desired: [{ rule: r('shell', 'git status', 'allow'), sources: ['native:implementer'] }],
  });
  assert.ok(result.preview.conflicts.some(conflict => conflict.code === 'last-match'));
  assert.deepEqual(result.rules, existing);
});

test('lowered insertAt inserts before narrow pre-guardrail allow and rejects non-fallback overlapping rules in [insertAt, bound)', () => {
  const guard = r('shell', 'git reset --hard', 'deny');
  const preGuardNarrowAllow = r('shell', 'git status', 'allow');
  const fallback = r('shell', 'git *', 'ask');
  const lowered = reconcilePermissions({
    existing: [preGuardNarrowAllow, guard],
    prior: [{ rule: guard, sources: ['native:implementer'] }],
    previousOrder: [preGuardNarrowAllow, guard],
    desired: [{ rule: fallback, sources: ['native:implementer'] }],
  });
  assert.deepEqual(lowered.preview.conflicts, []);
  assert.deepEqual(lowered.rules, [fallback, preGuardNarrowAllow, guard]);

  // A custom overlapping non-fallback rule in [insertAt, bound) (index 1, between lowered insertAt = 0 and bound = 2):
  // assumes `overlap()` treats `git *` and `* status` as overlapping (both match `git status`) while `covers()` and `isFallbackFor()` are false
  // (so Pass 1 still lowers insertAt to 0). Both allow and deny fail here in the post-insertAt `else if (!isFallbackFor)` branch with `Cannot insert ...`
  // (whereas pre-insertAt would allow ask-over-allow or emit `Cannot override ...` for deny).
  for (const effect of ['allow', 'deny'] as const) {
    const preGuardOverlapping = r('shell', '* status', effect);
    const existing = [preGuardNarrowAllow, preGuardOverlapping, guard];
    const result = reconcilePermissions({
      existing,
      prior: [{ rule: guard, sources: ['native:implementer'] }],
      previousOrder: existing,
      desired: [{ rule: fallback, sources: ['native:implementer'] }],
    });
    assert.ok(result.preview.conflicts.some(conflict => conflict.code === 'last-match' && conflict.message === 'Cannot insert shell git * before overlapping rule shell * status.'), effect);
    assert.deepEqual(result.rules, existing, effect);
  }
});

test('transitioning universal default from ask to deny places * * deny before all non-deny rules and guardrails', () => {
  const oldDefault = r('*', '*', 'ask');
  const newDefault = r('*', '*', 'deny');
  const allowsAndAsks = [r('read', '*', 'allow'), r('glob', '*', 'allow'), r('shell', '*', 'ask'), r('subagent', 'external', 'allow'), r('skill', 'harness-procedure-unit-tests', 'allow')];
  const guardrails = openCodeGuardrailRules([oldDefault, ...allowsAndAsks]);
  const existing = [oldDefault, ...allowsAndAsks, ...guardrails];
  const desired = [newDefault, ...allowsAndAsks, ...guardrails].map(rule => ({ rule, sources: ['native:lead'] }));
  const result = reconcilePermissions({
    existing,
    prior: existing.map(rule => ({ rule, sources: ['native:lead'] })),
    previousOrder: existing,
    desired,
    retiringSources: ['native:lead'],
  });
  assert.deepEqual(result.preview.conflicts, []);
  assert.deepEqual(result.rules[0], newDefault);
  assert.deepEqual(result.rules, [newDefault, ...allowsAndAsks, ...guardrails]);
});

test('adding universal * * deny to a role with existing allow/ask rules places it before all non-deny rules', () => {
  const newDefault = r('*', '*', 'deny');
  const allowsAndAsks = [r('read', '*', 'allow'), r('shell', '*', 'ask')];
  const guardrails = openCodeGuardrailRules(allowsAndAsks);
  const existing = [...allowsAndAsks, ...guardrails];
  const result = reconcilePermissions({
    existing,
    prior: existing.map(rule => ({ rule, sources: ['native:reviewer'] })),
    previousOrder: existing,
    desired: [newDefault, ...allowsAndAsks, ...guardrails].map(rule => ({ rule, sources: ['native:reviewer'] })),
    retiringSources: ['native:reviewer'],
  });
  assert.deepEqual(result.preview.conflicts, []);
  assert.deepEqual(result.rules, [newDefault, ...allowsAndAsks, ...guardrails]);
});

test('self-heals an attributable misordered * * deny sitting after earlier allow/ask rules and stays idempotent', () => {
  const universalDeny = r('*', '*', 'deny');
  const allowsAndAsks = [r('read', '*', 'allow'), r('shell', '*', 'ask'), r('subagent', 'reviewer', 'allow')];
  const guardrails = openCodeGuardrailRules([universalDeny, ...allowsAndAsks]);
  const corrupted = [...allowsAndAsks, universalDeny, ...guardrails];
  const desired = [universalDeny, ...allowsAndAsks, ...guardrails].map(rule => ({ rule, sources: ['native:lead'] }));
  const healed = reconcilePermissions({
    existing: corrupted,
    prior: corrupted.map(rule => ({ rule, sources: ['native:lead'] })),
    previousOrder: corrupted,
    desired,
    retiringSources: ['native:lead'],
  });
  assert.deepEqual(healed.preview.conflicts, []);
  assert.deepEqual(healed.rules, [universalDeny, ...allowsAndAsks, ...guardrails]);

  // Idempotent on second run
  const second = reconcilePermissions({
    existing: healed.rules,
    prior: healed.provenance,
    previousOrder: healed.rules,
    desired,
    retiringSources: ['native:lead'],
  });
  assert.deepEqual(second.preview.conflicts, []);
  assert.deepEqual(second.preview.additions, []);
  assert.deepEqual(second.preview.removals, []);
  assert.deepEqual(second.rules, healed.rules);
});

test('universal * * deny fails closed rather than silently widening unowned, obsolete, or deny-shadowed earlier rules', () => {
  const universalDeny = r('*', '*', 'deny');
  const universalAsk = r('*', '*', 'ask');
  const unownedAllow = r('shell', 'foo', 'allow');

  // 1. Unowned rule before misordered * * deny
  const unownedBeforeDeny = reconcilePermissions({
    existing: [unownedAllow, universalDeny],
    prior: [{ rule: universalDeny, sources: ['native:lead'] }],
    previousOrder: [unownedAllow, universalDeny],
    desired: [{ rule: universalDeny, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.ok(unownedBeforeDeny.preview.conflicts.some(c => c.code === 'last-match' && c.message === 'Cannot place/relocate * * deny because it would re-enable unowned rule shell foo.'));
  assert.deepEqual(unownedBeforeDeny.rules, [unownedAllow, universalDeny]);

  // 2. Unowned rule before * * ask transitioning to * * deny
  const unownedBeforeAsk = reconcilePermissions({
    existing: [unownedAllow, universalAsk],
    prior: [{ rule: universalAsk, sources: ['native:lead'] }],
    previousOrder: [unownedAllow, universalAsk],
    desired: [{ rule: universalDeny, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.ok(unownedBeforeAsk.preview.conflicts.some(c => c.code === 'last-match'));
  assert.deepEqual(unownedBeforeAsk.rules, [unownedAllow, universalAsk]);

  // 3. Earlier deny overridden by intermediate allow behind * * deny
  const earlierDeny = r('shell', 'gh pr merge *', 'deny');
  const middleAllow = r('shell', 'gh *', 'allow');
  const hiddenDeny = reconcilePermissions({
    existing: [earlierDeny, middleAllow, universalDeny],
    prior: [{ rule: middleAllow, sources: ['native:lead'] }, { rule: universalDeny, sources: ['native:lead'] }],
    previousOrder: [earlierDeny, middleAllow, universalDeny],
    desired: [{ rule: universalDeny, sources: ['native:lead'] }, { rule: middleAllow, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.ok(hiddenDeny.preview.conflicts.some(c => c.code === 'last-match' && c.message === 'Cannot place/relocate * * deny because it would re-enable deny-shadowed rule shell gh *.'));
  assert.deepEqual(hiddenDeny.rules, [earlierDeny, middleAllow, universalDeny]);

  // 4. Retained obsolete rule before * * deny
  const obsoleteAllow = r('edit', '*', 'allow');
  const obsoleteBeforeDeny = reconcilePermissions({
    existing: [obsoleteAllow, universalDeny],
    prior: [{ rule: obsoleteAllow, sources: ['native:lead'] }, { rule: universalDeny, sources: ['native:lead'] }],
    previousOrder: [obsoleteAllow, universalDeny],
    desired: [{ rule: universalDeny, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.ok(obsoleteBeforeDeny.preview.conflicts.some(c => c.code === 'last-match' && c.message === 'Cannot place/relocate * * deny because it would re-enable obsolete rule edit *.'));
  assert.deepEqual(obsoleteBeforeDeny.rules, [obsoleteAllow, universalDeny]);

  // 5. Retained rule owned by another active source before * * deny
  const retainedBeforeDeny = reconcilePermissions({
    existing: [obsoleteAllow, universalDeny],
    prior: [{ rule: obsoleteAllow, sources: ['integration:custom'] }, { rule: universalDeny, sources: ['native:lead'] }],
    previousOrder: [obsoleteAllow, universalDeny],
    desired: [{ rule: universalDeny, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.ok(retainedBeforeDeny.preview.conflicts.some(c => c.code === 'last-match' && c.message === 'Cannot place/relocate * * deny because it would re-enable retained rule edit *.'));
  assert.deepEqual(retainedBeforeDeny.rules, [obsoleteAllow, universalDeny]);
});

test('non-retiring, shared-source, or deny-only-preceded * * deny is not relocated', () => {
  const universalDeny = r('*', '*', 'deny');
  const allow = r('read', '*', 'allow');
  const earlierDeny = r('shell', 'foo', 'deny');

  // Shared source prevents relocation
  const shared = reconcilePermissions({
    existing: [allow, universalDeny],
    prior: [{ rule: allow, sources: ['native:lead'] }, { rule: universalDeny, sources: ['native:lead', 'custom:user'] }],
    previousOrder: [allow, universalDeny],
    desired: [{ rule: universalDeny, sources: ['native:lead'] }, { rule: allow, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.deepEqual(shared.preview.conflicts, []);
  assert.deepEqual(shared.rules, [allow, universalDeny]);

  // Missing retiringSources prevents relocation
  const noRetiring = reconcilePermissions({
    existing: [allow, universalDeny],
    prior: [{ rule: allow, sources: ['native:lead'] }, { rule: universalDeny, sources: ['native:lead'] }],
    previousOrder: [allow, universalDeny],
    desired: [{ rule: universalDeny, sources: ['native:lead'] }, { rule: allow, sources: ['native:lead'] }],
  });
  assert.deepEqual(noRetiring.preview.conflicts, []);
  assert.deepEqual(noRetiring.rules, [allow, universalDeny]);

  // Earlier deny-only rule does not trigger relocation
  const denyOnly = reconcilePermissions({
    existing: [earlierDeny, universalDeny],
    prior: [{ rule: universalDeny, sources: ['native:lead'] }],
    previousOrder: [earlierDeny, universalDeny],
    desired: [{ rule: universalDeny, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.deepEqual(denyOnly.preview.conflicts, []);
  assert.deepEqual(denyOnly.preview.removals, []);
  assert.deepEqual(denyOnly.rules, [earlierDeny, universalDeny]);
});

test('post-guardrail integration rules survive both ask-to-deny transition and misordered * * deny self-heal', () => {
  const oldDefault = r('*', '*', 'ask');
  const universalDeny = r('*', '*', 'deny');
  const allows = [r('read', '*', 'allow'), r('subagent', 'external', 'allow')];
  const guardrails = openCodeGuardrailRules([universalDeny, ...allows]);
  const integrationAllow = r('shell', 'gh pr view', 'allow');
  const desired = [universalDeny, ...allows, ...guardrails].map(rule => ({ rule, sources: ['native:lead'] }));

  // 1. ask -> deny transition with post-guardrail integration:gh rule
  const existingAsk = [oldDefault, ...allows, ...guardrails, integrationAllow];
  const transitioned = reconcilePermissions({
    existing: existingAsk,
    prior: [
      ...[oldDefault, ...allows, ...guardrails].map(rule => ({ rule, sources: ['native:lead'] })),
      { rule: integrationAllow, sources: ['integration:gh'] },
    ],
    previousOrder: existingAsk,
    desired,
    retiringSources: ['native:lead'],
  });
  assert.deepEqual(transitioned.preview.conflicts, []);
  assert.deepEqual(transitioned.rules, [universalDeny, ...allows, ...guardrails, integrationAllow]);

  // 2. self-heal misordered * * deny with post-guardrail integration:gh rule
  const corrupted = [...allows, universalDeny, ...guardrails, integrationAllow];
  const healed = reconcilePermissions({
    existing: corrupted,
    prior: [
      ...[...allows, universalDeny, ...guardrails].map(rule => ({ rule, sources: ['native:lead'] })),
      { rule: integrationAllow, sources: ['integration:gh'] },
    ],
    previousOrder: corrupted,
    desired,
    retiringSources: ['native:lead'],
  });
  assert.deepEqual(healed.preview.conflicts, []);
  assert.deepEqual(healed.rules, [universalDeny, ...allows, ...guardrails, integrationAllow]);
});

test('splice index shifts during reconciliation do not widen unowned rules or block trailing integration rules', () => {
  const universalDeny = r('*', '*', 'deny');
  const universalAsk = r('*', '*', 'ask');
  const unownedAllow = r('shell', 'gh pr view', 'allow');
  const ghAsk = r('shell', 'gh *', 'ask');

  // 1. Right-shift during self-heal: inserting ghAsk before unownedAllow must not make unownedAllow look post-universal
  const rightShiftSelfHeal = reconcilePermissions({
    existing: [unownedAllow, universalDeny],
    prior: [{ rule: universalDeny, sources: ['native:lead'] }],
    previousOrder: [unownedAllow, universalDeny],
    desired: [{ rule: ghAsk, sources: ['native:lead'] }, { rule: universalDeny, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.ok(rightShiftSelfHeal.preview.conflicts.some(c => c.code === 'last-match'));
  assert.deepEqual(rightShiftSelfHeal.rules, [unownedAllow, universalDeny]);

  // 2. Right-shift during ask -> deny transition
  const rightShiftTransition = reconcilePermissions({
    existing: [unownedAllow, universalAsk],
    prior: [{ rule: universalAsk, sources: ['native:lead'] }],
    previousOrder: [unownedAllow, universalAsk],
    desired: [{ rule: ghAsk, sources: ['native:lead'] }, { rule: universalDeny, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.ok(rightShiftTransition.preview.conflicts.some(c => c.code === 'last-match'));
  assert.deepEqual(rightShiftTransition.rules, [unownedAllow, universalAsk]);

  // 3. Left-shift: removing an earlier rule before * * ask must not falsely conflict with a trailing integration rule
  const oldReadAsk = r('read', '*', 'ask');
  const newReadAllow = r('read', '*', 'allow');
  const existingLeftShift = [oldReadAsk, universalAsk, unownedAllow];
  const leftShift = reconcilePermissions({
    existing: existingLeftShift,
    prior: [
      { rule: oldReadAsk, sources: ['native:lead'] },
      { rule: universalAsk, sources: ['native:lead'] },
      { rule: unownedAllow, sources: ['integration:gh'] },
    ],
    previousOrder: existingLeftShift,
    desired: [{ rule: universalDeny, sources: ['native:lead'] }, { rule: newReadAllow, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.deepEqual(leftShift.preview.conflicts, []);
  assert.deepEqual(leftShift.rules, [universalDeny, unownedAllow, newReadAllow]);
});

test('retained * * ask ahead of * * deny, coincidental unowned match, trailing deny-overlapped rule, and duplicate * * deny fail closed', () => {
  const universalDeny = r('*', '*', 'deny');
  const universalAsk = r('*', '*', 'ask');
  const readAllow = r('read', '*', 'allow');

  // 1. Identity-conflict guard: contradictory * * ask ahead of * * deny fails closed via the contradictory-identity check with no additions/removals
  const withEarlierAsk = reconcilePermissions({
    existing: [universalAsk, universalDeny],
    prior: [{ rule: universalDeny, sources: ['native:lead'] }],
    previousOrder: [universalAsk, universalDeny],
    desired: [{ rule: universalDeny, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.ok(withEarlierAsk.preview.conflicts.some(c => c.code === 'identity'));
  assert.deepEqual(withEarlierAsk.preview.additions, []);
  assert.deepEqual(withEarlierAsk.preview.removals, []);
  assert.deepEqual(withEarlierAsk.rules, [universalAsk, universalDeny]);

  // 2. Unowned native default ahead of misordered * * deny is relocated ahead of it and reported as now live, never owned
  const coincidental = reconcilePermissions({
    existing: [readAllow, universalDeny],
    prior: [{ rule: universalDeny, sources: ['native:lead'] }],
    previousOrder: [readAllow, universalDeny],
    desired: [{ rule: universalDeny, sources: ['native:lead'] }, { rule: readAllow, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.deepEqual(coincidental.preview.conflicts, []);
  assert.deepEqual(coincidental.rules, [universalDeny, readAllow]);
  assert.deepEqual(coincidental.preview.nowLive, [readAllow]);
  assert.deepEqual(coincidental.provenance, [{ rule: universalDeny, sources: ['native:lead'] }]);

  // 3. Trailing rule overlapped by an earlier deny fails closed with last-match
  const earlierDeny = r('shell', 'gh pr merge *', 'deny');
  const trailingAllow = r('shell', 'gh *', 'allow');
  const trailingOverlapped = reconcilePermissions({
    existing: [earlierDeny, universalAsk, trailingAllow],
    prior: [
      { rule: earlierDeny, sources: ['native:lead'] },
      { rule: universalAsk, sources: ['native:lead'] },
      { rule: trailingAllow, sources: ['integration:gh'] },
    ],
    previousOrder: [earlierDeny, universalAsk, trailingAllow],
    desired: [{ rule: universalDeny, sources: ['native:lead'] }, { rule: earlierDeny, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.ok(trailingOverlapped.preview.conflicts.some(c => c.code === 'last-match'));
  assert.deepEqual(trailingOverlapped.rules, [earlierDeny, universalAsk, trailingAllow]);

  // 4. Duplicate misordered * * deny rules fail closed
  const duplicateDeny = reconcilePermissions({
    existing: [readAllow, universalDeny, universalDeny],
    prior: [{ rule: readAllow, sources: ['native:lead'] }, { rule: universalDeny, sources: ['native:lead'] }],
    previousOrder: [readAllow, universalDeny, universalDeny],
    desired: [{ rule: universalDeny, sources: ['native:lead'] }, { rule: readAllow, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.ok(duplicateDeny.preview.conflicts.length > 0);
  assert.deepEqual(duplicateDeny.rules, [readAllow, universalDeny, universalDeny]);
});

test('misordered * * deny relocation passes only exact native-desired unowned rules and reports them as now live', () => {
  const universalDeny = r('*', '*', 'deny');
  const universalAsk = r('*', '*', 'ask');
  const readAllow = r('read', '*', 'allow');
  const shellFoo = r('shell', 'foo', 'allow');
  const relocate = (existing: PermissionRule[], desired: { rule: PermissionRule; sources: string[] }[], previousOrder = existing) => reconcilePermissions({
    existing,
    prior: [{ rule: universalDeny, sources: ['native:lead'] }],
    previousOrder,
    desired: [{ rule: universalDeny, sources: ['native:lead'] }, ...desired],
    retiringSources: ['native:lead'],
  });

  // Unowned default may pass, but an unowned custom rule ahead of the deny still blocks.
  const customBlocks = relocate([readAllow, shellFoo, universalDeny], [{ rule: readAllow, sources: ['native:lead'] }]);
  assert.ok(customBlocks.preview.conflicts.some(c => c.code === 'last-match' && c.message === 'Cannot place/relocate * * deny because it would re-enable unowned rule shell foo.'));
  assert.deepEqual(customBlocks.rules, [readAllow, shellFoo, universalDeny]);
  assert.equal(customBlocks.preview.nowLive, undefined);

  // Same identity with a different effect is an identity conflict.
  const differentEffect = relocate([r('read', '*', 'ask'), universalDeny], [{ rule: readAllow, sources: ['native:lead'] }]);
  assert.ok(differentEffect.preview.conflicts.some(c => c.code === 'identity'));
  assert.deepEqual(differentEffect.rules, [r('read', '*', 'ask'), universalDeny]);

  // An earlier overlapping deny keeps the rule deny-shadowed.
  const denyFoo = r('shell', 'foo *', 'deny');
  const allowFooBar = r('shell', 'foo bar', 'allow');
  const shadowed = relocate([denyFoo, allowFooBar, universalDeny], [{ rule: allowFooBar, sources: ['native:lead'] }]);
  assert.ok(shadowed.preview.conflicts.some(c => c.code === 'last-match' && c.message === 'Cannot place/relocate * * deny because it would re-enable deny-shadowed rule shell foo bar.'));
  assert.deepEqual(shadowed.rules, [denyFoo, allowFooBar, universalDeny]);

  // Ask-to-deny transition still blocks on the unowned default.
  const askToDeny = reconcilePermissions({
    existing: [readAllow, universalAsk],
    prior: [{ rule: universalAsk, sources: ['native:lead'] }],
    previousOrder: [readAllow, universalAsk],
    desired: [{ rule: universalDeny, sources: ['native:lead'] }, { rule: readAllow, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.ok(askToDeny.preview.conflicts.some(c => c.code === 'last-match' && c.message === 'Cannot place/relocate * * deny because it would re-enable unowned rule read *.'));
  assert.deepEqual(askToDeny.rules, [readAllow, universalAsk]);

  // A new * * deny with no existing deny still blocks on the unowned default.
  const newDeny = reconcilePermissions({
    existing: [readAllow],
    desired: [{ rule: universalDeny, sources: ['native:lead'] }, { rule: readAllow, sources: ['native:lead'] }],
  });
  assert.ok(newDeny.preview.conflicts.some(c => c.code === 'last-match' && c.message === 'Cannot place/relocate * * deny because it would re-enable unowned rule read *.'));
  assert.deepEqual(newDeny.rules, [readAllow]);

  // An integration: source does not count as native policy.
  const integrationDefault = relocate([readAllow, universalDeny], [{ rule: readAllow, sources: ['integration:gh'] }]);
  assert.ok(integrationDefault.preview.conflicts.some(c => c.code === 'last-match' && c.message === 'Cannot place/relocate * * deny because it would re-enable unowned rule read *.'));
  assert.deepEqual(integrationDefault.rules, [readAllow, universalDeny]);

  // Relocation succeeds once; a second run with the saved state makes no changes.
  const healed = relocate([readAllow, universalDeny], [{ rule: readAllow, sources: ['native:lead'] }]);
  assert.deepEqual(healed.preview.conflicts, []);
  assert.deepEqual(healed.rules, [universalDeny, readAllow]);
  assert.deepEqual(healed.preview.nowLive, [readAllow]);
  assert.deepEqual(healed.provenance, [{ rule: universalDeny, sources: ['native:lead'] }]);
  const second = reconcilePermissions({
    existing: healed.rules,
    prior: healed.provenance,
    previousOrder: healed.rules,
    desired: [{ rule: universalDeny, sources: ['native:lead'] }, { rule: readAllow, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.deepEqual(second.preview.conflicts, []);
  assert.deepEqual(second.preview.additions, []);
  assert.deepEqual(second.preview.removals, []);
  assert.deepEqual(second.preview.retainedObsolete, []);
  assert.equal(second.preview.nowLive, undefined);
  assert.deepEqual(second.rules, healed.rules);

  // An uninstall-shaped call removes only the owned deny and leaves the unowned default in place.
  const uninstall = reconcilePermissions({
    existing: healed.rules,
    prior: healed.provenance,
    previousOrder: healed.rules,
    desired: [],
    retiringSources: ['native:lead'],
    removeObsolete: [universalDeny],
  });
  assert.deepEqual(uninstall.preview.conflicts, []);
  assert.deepEqual(uninstall.rules, [readAllow]);
  assert.deepEqual(uninstall.provenance, []);

  // A stale previous order fails closed with invalid-order.
  const stale = relocate([readAllow, universalDeny], [{ rule: readAllow, sources: ['native:lead'] }], [universalDeny, readAllow]);
  assert.ok(stale.preview.conflicts.some(c => c.code === 'invalid-order'));
  assert.deepEqual(stale.rules, [readAllow, universalDeny]);
  assert.equal(stale.preview.nowLive, undefined);

  // Guardrails never become live and never move.
  const guardrails = openCodeGuardrailRules([readAllow]);
  const guarded = reconcilePermissions({
    existing: [readAllow, universalDeny, ...guardrails],
    prior: [{ rule: universalDeny, sources: ['native:lead'] }, ...guardrails.map(rule => ({ rule, sources: ['native:lead'] }))],
    previousOrder: [readAllow, universalDeny, ...guardrails],
    desired: [universalDeny, readAllow, ...guardrails].map(rule => ({ rule, sources: ['native:lead'] })),
    retiringSources: ['native:lead'],
  });
  assert.deepEqual(guarded.preview.conflicts, []);
  assert.deepEqual(guarded.rules, [universalDeny, readAllow, ...guardrails]);
  assert.deepEqual(guarded.preview.nowLive, [readAllow]);
  assert.ok(guarded.preview.nowLive!.every(rule => !isOpenCodeGuardrailRule(rule)));
});

test('nowLiveLines labels now-live rules owned by the receipt harness-owned and others not harness-owned', () => {
  const universalDeny = r('*', '*', 'deny');
  const readAllow = r('read', '*', 'allow');
  const shellFoo = r('shell', 'foo', 'allow');
  const plan = reconcilePermissions({
    existing: [readAllow, shellFoo, universalDeny],
    prior: [{ rule: readAllow, sources: ['native:lead'] }, { rule: universalDeny, sources: ['native:lead'] }],
    previousOrder: [readAllow, shellFoo, universalDeny],
    desired: [{ rule: universalDeny, sources: ['native:lead'] }, { rule: readAllow, sources: ['native:lead'] }, { rule: shellFoo, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.deepEqual(plan.preview.conflicts, []);
  assert.deepEqual(nowLiveLines(plan), [
    `    ! now live: ${JSON.stringify(readAllow)} (harness-owned)`,
    `    ! now live: ${JSON.stringify(shellFoo)} (not harness-owned; kept on uninstall)`,
  ]);
  assert.deepEqual(nowLiveLines(undefined), []);
});

test('an integration-owned rule ahead of a misordered * * deny blocks the relocation as retained', () => {
  const universalDeny = r('*', '*', 'deny');
  const shellFoo = r('shell', 'foo', 'allow');
  const plan = reconcilePermissions({
    existing: [shellFoo, universalDeny],
    prior: [{ rule: shellFoo, sources: ['integration:gh'] }, { rule: universalDeny, sources: ['native:lead'] }],
    previousOrder: [shellFoo, universalDeny],
    desired: [{ rule: universalDeny, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.ok(plan.preview.conflicts.some(c => c.code === 'last-match' && c.message === 'Cannot place/relocate * * deny because it would re-enable retained rule shell foo.'), JSON.stringify(plan.preview.conflicts));
  assert.deepEqual(plan.rules, [shellFoo, universalDeny]);
  assert.equal(plan.preview.nowLive, undefined);
});

test('an unowned rule desired from both a native and an integration source does not pass a misordered * * deny relocation', () => {
  const universalDeny = r('*', '*', 'deny');
  const readAllow = r('read', '*', 'allow');
  const plan = reconcilePermissions({
    existing: [readAllow, universalDeny],
    prior: [{ rule: universalDeny, sources: ['native:lead'] }],
    previousOrder: [readAllow, universalDeny],
    desired: [
      { rule: universalDeny, sources: ['native:lead'] },
      { rule: readAllow, sources: ['native:lead'] },
      { rule: readAllow, sources: ['integration:gh'] },
    ],
    retiringSources: ['native:lead'],
  });
  assert.ok(plan.preview.conflicts.some(c => c.code === 'last-match' && c.message === 'Cannot place/relocate * * deny because it would re-enable unowned rule read *.'), JSON.stringify(plan.preview.conflicts));
  assert.deepEqual(plan.rules, [readAllow, universalDeny]);
  assert.equal(plan.preview.nowLive, undefined);
  assert.deepEqual(plan.provenance, [{ rule: universalDeny, sources: ['native:lead'] }]);
});

test('a duplicated unowned native rule ahead of a misordered * * deny blocks with an identity conflict', () => {
  const universalDeny = r('*', '*', 'deny');
  const readAllow = r('read', '*', 'allow');
  const plan = reconcilePermissions({
    existing: [readAllow, readAllow, universalDeny],
    prior: [{ rule: universalDeny, sources: ['native:lead'] }],
    desired: [{ rule: universalDeny, sources: ['native:lead'] }, { rule: readAllow, sources: ['native:lead'] }],
    retiringSources: ['native:lead'],
  });
  assert.ok(plan.preview.conflicts.some(c => c.code === 'identity' && c.message === 'Conflicting existing permission rule read *.'), JSON.stringify(plan.preview.conflicts));
  assert.deepEqual(plan.rules, [readAllow, readAllow, universalDeny]);
  assert.equal(plan.preview.nowLive, undefined);
});

test('guardrails left unowned after a misordered * * deny are neither owned nor now live (receipt shape)', () => {
  const universalDeny = r('*', '*', 'deny');
  const readAllow = r('read', '*', 'allow');
  const guardrails = openCodeGuardrailRules([readAllow]);
  const plan = reconcilePermissions({
    existing: [readAllow, universalDeny, ...guardrails],
    prior: [{ rule: universalDeny, sources: ['native:lead'] }],
    previousOrder: [readAllow, universalDeny, ...guardrails],
    desired: [universalDeny, readAllow, ...guardrails].map(rule => ({ rule, sources: ['native:lead'] })),
    retiringSources: ['native:lead'],
  });
  assert.deepEqual(plan.preview.conflicts, []);
  assert.deepEqual(plan.rules, [universalDeny, readAllow, ...guardrails]);
  assert.deepEqual(plan.preview.nowLive, [readAllow]);
  assert.deepEqual(plan.provenance, [{ rule: universalDeny, sources: ['native:lead'] }]);
});
