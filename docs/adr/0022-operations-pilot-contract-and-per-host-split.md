# ADR: Operations Pilot Contract and Per-Host Retention of the Operator/External Split

**Status:** Proposed\
**Date:** 2026-12-30\
**Project:** Advanced Harness\
**Decision scope:** An uninstalled Operations pilot contract (ADR-002 step 6, issue #129) and the per-host decision to keep the Operator/External split while no host enforces local/external isolation

## Context

ADR-002 step 6 says to evaluate Operator and External as Operations "only where permission isolation is demonstrated; otherwise retain the split". The [host permission matrix](../host-permission-capabilities.md) is the evidence baseline for that test (issue #123, BH-048). Its `localRemoteIsolation` row is not enforced on any supported host at commit `fdb0a69`: OpenCode, Claude Code, and Antigravity are advisory, Codex is unverified, and Cursor is unsupported. Operator's remote-Git and `gh` denies are instruction-only on Claude Code and Codex, and ADR-005 keeps Operator's whole-tool Bash on Claude Code. ADR-006 runs Codex Operator and External outside the sandbox.

Issue #129 (BH-054) asks for a reviewable Operations contract so the consolidated role can be assessed before any host could use it. Writing that contract does not require installing it. Installing it now would give one role both local Git authority and publication authority on hosts where the boundary between them is not enforced. Pi has no matrix row; issue #75 owns it.

## Decision Drivers

1. No host may gain a combined Operations role until its `localRemoteIsolation` cell is enforced by recorded evidence (ADR-002 step 6 and the matrix rules).
2. The eight-role setup, Lead's delegation to the seven named roles, and installer behaviour stay unchanged.
3. The Operations rule set and the per-host decisions are reviewed and tested before any host decision depends on them.
4. Final human publication approval and human-only merging stay in force.
5. The change is reversible by removing one file and one list entry.

## Considered Options

### A. Record the split only

Keep ADR-002 step 6 as the only statement and write no Operations contract. This adds nothing to maintain, but when a host becomes eligible the rule set would be designed under pressure, and the conflicts between the Operator and External rules would not have been reviewed.

### B. Add an uninstalled Operations contract and a per-host record (chosen)

Add [`agents/operations.md`](../../agents/operations.md) as a pilot source that the loader excludes from load, compilation, and install on every host. Its ordered rules are written for this contract, not merged from the Operator and External rules; they use only capability and action pairs found in those roles. The prose keeps the publication gates, and the merge denies come last. This ADR adds a per-host table with a dated snapshot of the matrix. Tests check that every capability and action pair in the contract appears in `agents/operator.md` or `agents/external.md`, check the model and the Skill resolution reporting section against `agents/operator.md` only, pin the full ordered rule list and the other required body statements as literals against `agents/operations.md`, and check the per-host table against the supported host list. No test checks that the contract's rules are a subset of the Operator or External rules. A tripwire test fails if a supported host records `localRemoteIsolation` as enforced while the contract remains a pilot source. The cost is a file that describes a role no host installs, which must be kept aligned with the matrix.

### C. Install Operations now on the hosts where it would be safe

Rejected. No host has an enforced `localRemoteIsolation` cell. OpenCode's Operator and External separation relies on pattern rules that are not a sandbox, Claude Code and Antigravity rely on instructions and hooks that are advisory or fail open, and Codex runs Operator and External with `danger-full-access`. A combined role would merge local Git and publication authority under a boundary that is not enforced.

## Decision

1. **Contract.** `agents/operations.md` is the pilot Operations contract. It is listed in `pilotRoleSources`, is excluded from load, compilation, and install on every host, and is not one of the eight canonical roles. Lead continues to delegate only to the seven named roles.

2. **Rule set.** The contract uses OpenCode-bound, ordered-last-match rules, and the last matching rule decides. In order: (a) deny everything; (b) allow read, glob, and grep, ask for `*.env` and `*.env.*` reads and for external directories; (c) deny edit, subagent, and skill; (d) ask for shell; (e) allow `git fetch` and `git fetch *`, then deny the listed `--upl` forms and arguments beginning with `-u`; other spellings such as `git fetch -qu` or `--update-head-ok` still match allow; (f) deny `git pull` and `git clone`; (g) ask for `git push`; (h) deny `gh` and `gh.exe`; (i) for each binary, allow `pr view` and ask for `pr create`, `pr edit`, and `pr comment`; (j) deny `pr merge` for both binaries as the last four rules. The contract uses only capability and action pairs that already appear in `agents/operator.md` or `agents/external.md`. It grants no MCP, web, Code Mode, edit, subagent, skill, or preflight allow rule, and it never allows `pr merge`.

The contract is a deliberate subset of [ADR-002](0002-consolidate-agent-responsibilities.md)'s Operations role. It leaves out:
- Approved external integrations and MCP, which stay with External (no MCP, web, or Code Mode grant).
- `gh issue`, `gh pr review`, `gh workflow run`, and `gh run` operations, which External may use and which this contract denies (`gh` and `gh.exe` deny everything except the listed `pr` commands).
- Edit, which this contract denies rather than asking as Operator does.
- Preflight and memory, which stay with Operator; the contract has no preflight allow rule.

It also differs from Operator on `git push`: Operator denies `git push *`, while this contract asks, because approved push is one of its duties. It differs from External as well: External allows `git push` and `gh pr create`, `gh pr edit`, and `gh pr comment` (and the `gh.exe` forms), while this contract asks for each of them, because approved publication is one of its duties.

3. **Conflict settlement.** Conflicts are settled by order alone. A later deny overrides an earlier allow (for example `git fetch -u*` overrides `git fetch *`), and the merge denies come last so that no earlier rule can reopen them.

4. **Uninstalled.** No host setup, compiler output, or Lead delegation references the contract. The eight-role setup, the matrix, the registry, and installer behaviour are unchanged by this decision. Installing it on any host is a separate step under the adoption checklist below.

5. **MCP and services stay with External.** Service integrations and MCP tools are not Operations duties in the contract. Any change to that boundary is a separate decision.

6. **Per-host decision.** The table records a dated snapshot of the matrix at commit `fdb0a69`, on 2026-12-30. The matrix stays the source of truth: when a cell changes, the matrix and the registry change first, and this table is updated only as a dated snapshot, not as a live value.

| Host | Decision | `localRemoteIsolation` at `fdb0a69` | Matrix anchor |
| --- | --- | --- | --- |
| OpenCode (`opencode`) | split retained | advisory | [OpenCode](../host-permission-capabilities.md#opencode) |
| Claude Code (`claude-code`) | split retained | advisory | [Claude Code](../host-permission-capabilities.md#claude-code) |
| Antigravity (`antigravity`) | split retained | advisory | [Antigravity](../host-permission-capabilities.md#antigravity) |
| Codex (`codex`) | split retained | unverified | [Codex](../host-permission-capabilities.md#codex) |
| Cursor (`cursor`) | split retained | unsupported | [Cursor](../host-permission-capabilities.md#cursor) |
| Pi (`pi`) | not applicable: not a supported host, #75 | no matrix row | [Pi](../host-permission-capabilities.md#pi) |

7. **Rule for use.** A host may use the Operations contract only when its `localRemoteIsolation` cell is enforced with attributed evidence, and a separately approved plan adopts it for that host. Evidence from configuration, catalogs, or tests does not upgrade a cell.

8. **Evaluation.** Any [BH-051 role-consolidation evaluation](../role-consolidation-evaluation.md) run that names an Operations setup is vacuous while no host installs the contract. This ADR adds no run records and changes no evaluation protocol.

## Consequences

**Positive:** The Operations rule set and the per-host decisions are reviewed and tested before any host depends on them. The tripwire test fails if an enforced cell appears for a supported host while the contract is still a pilot source, which forces a deliberate change.

**Negative:** The contract and the matrix must be kept aligned by hand, and the contract describes a role that no host installs. Pattern rules are not a sandbox. Force pushes match `git push *` and therefore ask rather than deny, because the rule set does not enumerate them. `git reset --hard` and `git clean` match no deny rule and also ask rather than deny. The prose forbids all three, and the installer's guardrails are not appended to an uncompiled contract, so adoption requires guardrails: an adoption plan must decide whether to add denies, which needs its own approval. Patterns are literal: for example, `git -C <dir> pull` asks rather than denies, and a chained command may match an allow rule (such as `git fetch` followed by another command). Whether hosts split chained commands before matching is not verified.

**Neutral:** No tooling, role, permission, default, or host behaviour changes. The decision only records the contract and the per-host split.

## Adoption

Accepting this ADR does not change tooling, roles, permissions, or defaults. Before any host installs the Operations contract, a separate approved implementation plan must cover:

1. An enforced `localRemoteIsolation` cell for that host, backed by attributed evidence in the matrix, with the matrix and registry updated in the same change.
2. A separately approved plan that names the host and the role.
3. Compilation with the installer's security guardrails appended, and confirmation that the prose guardrails in the contract still match the compiled rules. The plan must decide how force pushes, `git reset --hard`, and `git clean` are handled.
4. A per-host tool mapping for shell, read, edit, subagent, skill, and MCP, with any unsupported mapping stated as unsupported.
5. `operations` added to `nativeRoles` in `src/native-role-types.ts`, and to the `intendedRoles` of any procedure skill that names it (`src/procedure-skills.ts` rejects values outside `nativeRoles`), together with the matching `skill.load` mapping where the host uses one.

Rollback removes `agents/operations.md`, its entry in `pilotRoleSources`, any host installation, and any `operations` entries added under the checklist, in one reviewed change.

## Reconsideration

Reopen this decision when recorded outcomes show one of the following:

- A host's `localRemoteIsolation` cell is recorded as enforced, with attributed live-run evidence.
- Issue #75 adds a Pi row, or Pi becomes a supported host.
- The Operator or External denies change on a host in a way that changes the isolation evidence (for example ADR-005 or ADR-006 is revised).
- The BH-051 evaluation shows a measured regression or handoff failure that the split would address.

## References

- [ADR-002: Consolidate Agent Responsibilities](0002-consolidate-agent-responsibilities.md)
- [ADR-005: Give Operator Bash on Claude Code With Advisory Remote-Git Denies](0005-claude-code-operator-bash.md)
- [ADR-006: Run Codex Operator and External Outside the Sandbox](0006-codex-operator-external-full-access.md)
- [ADR-009: Operator-Owned Preflight Evidence and Human-Approved Publication Handoffs](0009-operator-owned-preflight-evidence-and-human-approved-publication-handoffs.md)
- [ADR-013: Expose MCP Tools to External Only on Claude Code](0013-claude-code-external-mcp-exposure.md)
- [ADR-018: External `* -> ask` Default for User-Installed MCP Servers](0018-external-ask-default-for-mcp.md)
- Issue [#129](https://github.com/IkariMeister/advanced-harness/issues/129) (BH-054), this decision
- Issue [#123](https://github.com/IkariMeister/advanced-harness/issues/123) (BH-048), the matrix baseline
- Issue [#75](https://github.com/IkariMeister/advanced-harness/issues/75), Pi row and evidence
