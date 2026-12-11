# ADR: Self-Contained Installed Preflight Runtime

**Status:** Proposed\
**Date:** 2026-11-20\
**Project:** Advanced Harness\
**Decision scope:** Where the preflight code that installed role prompts run comes from. The option recommended here copies a minimal, versioned preflight runtime into a harness-owned folder during install. This revises only the clause of [ADR-009](0009-operator-owned-preflight-evidence-and-human-approved-publication-handoffs.md) that says Operator runs preflight from the confirmed harness checkout. It does not change preflight checks, the JSON identity schema, or publication approval.

## Context

Installed role prompts tell Operator to run the canonical preflight command from the confirmed harness checkout, targeting the task worktree. The [preflight guide](../preflight.md#publication-handoff-and-manual-smoke) and [ADR-009](0009-operator-owned-preflight-evidence-and-human-approved-publication-handoffs.md) state this. Issue #265 reports the consequence: an install cannot run preflight on its own, because the checkout that holds the code must be present, at a matching version, and confirmed before every handoff.

The checkout is needed for install and update in any case. The problem is limited to running preflight. Its import closure is large: tracing the entry point (`scripts/preflight.ts`) through the installer modules it shares reaches most of `src/` (to be verified in the implementation). Copying the entry point alone is therefore not enough, and copying the whole closure is a large change to installed output. This trace was reported for #265 and is not re-measured here; the implementation plan must repeat it.

## Decision Drivers

1. An installed harness can run preflight without a harness checkout present.
2. The runtime version is tied to the install's receipt and to the installed prompts that call it, so a mismatch is visible.
3. The runtime is receipt-managed, so install, update, uninstall, and recovery handle it like other installed files.
4. Permission patterns for the installed command fail closed on any command that does not match the expected installed form.
5. No new build tooling, bundler, package registry, or network fetch is added to the harness.
6. Preflight results, the JSON identity schema, exit codes, and the rule that evidence is not approval stay unchanged.

## Considered Options

### A1. Copy a refactored minimal set of files (recommended)

Refactor preflight so that its runtime entry point imports only the modules its checks need. The install copies that set as plain files into a harness-owned folder outside repositories, with a runtime manifest (`runtime.json`) that records the harness version and the copied files. Operator runs the installed copy by path.

Benefits: the smallest installed footprint; plain files that need no build step; one receipt-managed file kind. Costs: the refactor moves code out of shared installer modules, so both paths must be kept equivalent until tests show it; the copied set must be listed and kept in step with source.

### A2. Copy the full import closure

The same mechanism as A1 without the refactor: copy every module the entry point reaches. Benefits: no refactor of shared modules. Costs: most of `src/` is copied into every install, including installer code that preflight does not use, and the receipt lists far more files. Rejected by the approved decisions: D1 rejects the full-closure copy. Any use of A2, including as a fallback if the A1 refactor is costly, needs a new human decision.

### A3. Generate a single bundled file

Build one self-contained file at release time. Benefits: a single file to copy and check. Costs: it needs a bundler or build step the harness does not have, and the bundle becomes a second artifact to verify against source. Rejected for this scope because it adds build tooling.

### B. Keep the harness checkout as the only source (status quo)

No change. Installed prompts continue to depend on a confirmed checkout. This does not meet driver 1, and issue #265 stays open.

### C. Publish preflight as an npm package or bin

Run preflight from a versioned package or binary. Benefits: a registry gives a version identity. Costs: it needs package publication, registry access, a new external dependency, and possibly a network fetch at install or run time. Publication and service changes belong to External and to a separate approved plan. Rejected for this scope.

## Decision

The human approved the implementation plan with Option A1 and the recommended decisions below, in the Lead conversation. That approval does not accept this ADR. The ADR stays `Proposed` until the human accepts or rejects it under the [ADR process](README.md#recording-a-decision). Until implementation is merged, installed prompts keep the checkout-based command, and no installed runtime, receipt kind, or permission pattern exists.

**Approved plan decisions (Option A1):**

1. **Packaging (D1):** Refactor to a minimal runtime set. Move `parseConfiguration` to a new leaf module for JSONC config parsing and the profile functions to a new leaf module for project profile functions, with re-exports from `project-setup.ts`. The runtime needs only `jsonc-parser` (to be verified in the implementation before merge). Bundling and full import-closure copy are rejected.
2. **Location (D2):** A per-install folder outside any repository, for example `$HOME/.advanced-harness/preflight/<host>-<scope>[-<project ID>]`, with the same layout on macOS, Linux, and Windows.
3. **Version link (D3):** `runtime.json` records the same version stamp as the receipt. Each runtime file is a receipt-managed entry of kind `preflight-runtime` with an absent before-state and a digest after-state.
4. **Drift (D4):** `harness:doctor` compares each runtime file's digest with the receipt and reports missing or modified files. The stamp in `runtime.json` is covered by its digest, so there is no separate stamp comparison. The preflight CLI gains `--version`. The preflight JSON contract is unchanged. There is no per-run self-check.
5. **Update and uninstall (D5):** Update writes the runtime folder after preview and confirmation and before finalizing the successor receipt (matching install). Before it replaces a locally modified or unowned runtime file, update asks explicitly, with default No; declining stops the whole update with no writes or backups. Update never silently keeps or replaces those files. Uninstall deletes only files whose digest matches. Cancel writes nothing.
6. **Worktree boundary (D6):** The worktree-boundary wording is unchanged in this issue. Any follow-up needs separate approval.
7. **Permission patterns (D7):** Placeholders in `agents/` (`{{harness-preflight}}` and `{{harness-preflight-guide}}`) are filled per host with the installed `node` command and installed `<runtime folder>/docs/preflight.md` path (removing the "from the confirmed harness checkout" requirement for installed runtimes). Install stops if a placeholder is unfilled. Guard behavior differs per host: OpenCode uses ordered literal-pattern ASK guards for identified separators, substitutions, control characters, and redirections; Claude Code adds no preflight allow rule (runs at the default Bash prompt); Codex Operator runs with `danger-full-access` and no preflight-specific guard; Antigravity uses its `PreToolUse` hook for destructive Git and `gh pr merge` with no per-command preflight allowlist. On OpenCode update, owned previous `npm run harness:preflight` rules are replaced only when the Operator prompt update is accepted (or the kept Operator prompt no longer names `npm run harness:preflight`).
8. **Windows paths (D8):** Use forward slashes, quote paths, compare identity case-insensitively, and resolve realpath. Home paths with guarded characters prompt on each run and are documented.
9. **Documentation (D9):** A copy of `docs/preflight.md` is included in the runtime folder, and installed role prompts point to that installed copy and confirm the runtime version with `--version`.
10. **Delivery (D10):** One PR on `issue/265` in four ordered units, each reviewed in turn.

The full-closure copy (A2) is not part of the approved decisions. D1 rejects it, so using it as a fallback would need a new human decision.

## Consequences

**Positive:** An installed harness can run preflight and read its installed `docs/preflight.md` copy (confirming its version via `--version`) without a checkout. The runtime is handled by the same receipt, update, and uninstall paths as other installed files.

**Negative:** Installs and receipts become larger. The installer gains a new managed-file kind (`preflight-runtime`) with its own update and uninstall handling. Permission patterns for the installed command are path-specific, so they differ by install scope and host and must be written per host. The copy can drift from source unless the copy step is tested. Adding `preflight-runtime` to receipt `managedFiles` is an intentional one-way migration within receipt version 2 (non-Claude hosts) and version 3 (Claude Code): older harness versions reject these receipts with `"Invalid managedFiles evidence item"`, blocking uninstall and recovery after a downgrade. Install, update, and `harness:deploy-prompts` still require the harness checkout; `harness:deploy-prompts` checks that the installed runtime exists and Operator permissions are migrated, redirecting to `npm run harness:update` otherwise.

**Neutral:** For installed prompts, the preflight command changes form from `npm run harness:preflight -- ...` to the installed `node "<path>" ...` form (see the [glossary](../glossary.md#workflow-and-tracking)) on each host that deploys the runtime (see [Adoption](#adoption)). Checks, the JSON identity schema, and exit codes do not change. ADR-009's other rules do not change, and ADR-009 stays Proposed.

**Shell scope:** The quoting and ASK-guard assumptions in D7 and D8 hold only for bash, the project's shell (`shell: bash` in project settings). Under cmd or PowerShell the quoting and guard behaviour would change, and those shells are not covered by this decision.

## Adoption

Accepting this ADR does not change tooling, roles, permissions, or defaults, and it does not authorize implementation. The human approved the implementation plan for Option A1 with decisions D1-D10 (see [Decision](#decision)). That plan approval does not accept this ADR, which stays `Proposed` until the human accepts or rejects it under the [ADR process](README.md#accepting-a-decision-is-not-approving-a-plan). The approved implementation plan covers at least:

- the minimal file set for A1 and the refactor it needs (D1), with tests that show the runtime and the checkout command give the same results;
- the `runtime.json` manifest and the `preflight-runtime` receipt kind, including install, update, and uninstall handling;
- path-specific permission patterns for the installed command, with fail-closed matching for any other form;
- display of the runtime version in publication handoffs through the D4 `--version` flag, to be confirmed in the implementation plan (not a new approved decision);
- documentation and regression tests for the install, the update, and the handoff.

**Update-time runtime deployment (D5), reversed for #265 U3.2 (2026-11-25):** The human reversed the earlier deferral, under which update only warned about a missing or unmatched runtime. The human's decisions for this unit are:

- **H1 (yes):** OpenCode `harness:update` also deploys the installed preflight runtime after preview and confirmation. The preview lists each runtime file as write, replace, or keep before the final `update` confirmation. (Review disposition: moved before `finalizeSuccessor`, matching install, so a failed write never finalizes a receipt claiming unwritten digests.)
- **H2 (option b):** When update finds a locally modified or foreign runtime file that it would replace, it asks explicitly, default No. If the answer is no, the whole update stops with no writes, and no file is kept while others are replaced. This decline path is stricter than the D5 wording "Locally modified files are kept unless explicitly replaced". Earlier drafts of D5 and the rollback paragraph said locally modified files are kept unless explicitly replaced; the F1-F3 disposition below replaces that wording.
- **H3:** Runtime folders are per host and scope, as D2 describes. Claude Code and Antigravity have project folders. Codex has only a global folder, so a project-scope Codex request is refused. OpenCode has both.
- **H4:** Superseded by #280 PR review disposition (`F-03`): update writes the runtime before finalizing the successor receipt (matching install), so a clean failure rolls back the pending receipt and keeps the prior receipt's digests intact, while a partial write retains pending recovery evidence without finalizing.
- **H5:** Uninstall removes the runtime folder only when every file still matches the receipt. A locally modified file is kept, and the folder stays with it.
- **H6:** Installs and updates for hosts other than OpenCode stop before any write when the harness version stamp is missing, because the runtime cannot be verified without it.

Install still refuses to overwrite a locally modified or foreign runtime file. This note does not accept the ADR, which stays `Proposed`.

**Review disposition F1-F3 (accepted 2026-11-25, #265 U3.2 review):**

- **F1:** Initial #265 review updated the post-receipt failure message; subsequent #280 review (`F-03`) moved runtime writes before receipt finalization on update (matching install), eliminating the receipt-ahead-of-disk hazard so clean failures recover the pending receipt and keep prior digests intact, while partial writes retain pending recovery evidence.
- **F2:** The replacement question states that the replaced bytes are not backed up. The default No and the y/yes-only acceptance are unchanged.
- **F3:** The D5 decision and the rollback paragraph are amended to the explicit-ask wording above (default No; declining stops the whole update with no writes or backups; the update never silently keeps or replaces those files). This resolves the wording difference that H2 notes. The decision IDs and structure are unchanged, and the ADR stays `Proposed`.

**Implementation completion per host (#265 U3.x), 2026-11-26:** The installed preflight runtime is implemented for the hosts below, and installed prompts run the installed `node` command where the host deploys the runtime. The same ask-before-replace rule, preview, and confirmation apply on every host. This note does not accept the ADR, which stays `Proposed`.

- **OpenCode:** reinstall and `harness:update` deploy the runtime.
- **Claude Code:** reinstall and `harness:update` deploy the runtime.
- **Codex:** global scope, role-process mode only. Reinstall and `harness:update` deploy the runtime for these installs.
- **Antigravity:** project and global scope. Reinstall and `harness:update` deploy the runtime, and the Operator and External declarative subagent files name the installed command.

Open items:

- Shared-agents Codex installs get no runtime. This is a follow-up.
- Claude Code preflight permission rules are not added; the installed command runs at Claude Code's default Bash prompt.
- Exit status on decline: the runtime replacement decline exits 0 on OpenCode, Claude Code, Codex and Antigravity (#265).

Because `preflight-runtime` managed-file entries are an intentional one-way migration in receipt v2/v3 (older harness versions reject them with `"Invalid managedFiles evidence item"`), rollback requires running `harness:uninstall` (or removing the installed runtime entries) **using the newer harness version before reverting or downgrading** the harness checkout. Never revert first and attempt to uninstall with an older version. Uninstall deletes only runtime files whose digest matches the receipt and keeps locally modified or foreign files. If updating from a previous pre-runtime version, update replaces the runtime folder after preview and confirmation and before receipt finalization. Before it replaces a locally modified or unowned runtime file, update asks explicitly, with default No; declining stops the whole update with no writes or backups. Update never silently keeps or replaces those files. Rollback does not require changing machine configuration beyond the harness-owned folder.

## Reconsideration

Reopen this decision when one of these is observed:

- the copied set grows beyond the refactored minimal set in D1 (any change to that set needs a new human decision), or a test or recorded use shows the copy drifting from the checkout source;
- an install runs a runtime that does not match its receipt or the installed prompts, and the manifest check does not catch it;
- path-specific permission patterns cannot be matched reliably on a supported host, so the fail-closed rule cannot be met;
- the human approves a package or bin route (Option C), or decides that installs must keep depending on the checkout for more than install and update.

This ADR is reviewed at each milestone close.

## References

- Issue #265: installed preflight depends on the harness checkout.
- [ADR-004: Keep the Canonical Checkout Read-Only Except for Remote Updates](0004-canonical-checkout-remote-updates-only.md)
- [ADR-005: Give Operator Bash on Claude Code With Advisory Remote-Git Denies](0005-claude-code-operator-bash.md)
- [ADR-006: Run Codex Operator and External Outside the Sandbox](0006-codex-operator-external-full-access.md)
- [ADR-007: Preflight Scope, Redaction, and Secret Scanning](0007-preflight-scope-and-redaction.md)
- [ADR-008: Project Guardrail Policy in `.harness/preflight.json`](0008-project-guardrail-policy.md)
- [ADR-009: Operator-owned preflight evidence and human-approved publication handoffs](0009-operator-owned-preflight-evidence-and-human-approved-publication-handoffs.md), whose "confirmed harness checkout" clause this ADR revises
- [Preflight guide](../preflight.md)
- [Installation guide](../installation.md)
- [Glossary](../glossary.md)
