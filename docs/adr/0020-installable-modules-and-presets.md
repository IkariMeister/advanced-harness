# ADR: Installable Modules and Presets

**Status:** Proposed\
**Date:** 2026-12-29\
**Project:** Advanced Harness\
**Decision scope:** Machine-readable installable module manifest, presets, dependency validation, receipt recording, and single-source prompt/command gating (#282, BH-080)

## Context

Previously, `harness:install` deployed the full bundle unconditionally (all procedure skills, the local Git exclude block, the preflight runtime, and—with one yes/no—all workflow commands), while canonical role prompts and workflow commands referenced preflight, shared `MEMORY.md`, `worktreeDirectory`, canonical-checkout rules, and procedure skills regardless of whether those parts were installed. Issue #278 illustrated the mismatch when role prompts referenced a preflight runtime that was not deployed.

Issue #282 (BH-080) splits the installation bundle into selectable modules with declared dependencies on top of an always-installed core, orthogonal to the installation profile (`solo`, `5-role`, `8-role` in #281 / BH-079).

## Decision Drivers

1. Core guardrails (merge, force-push, destructive-Git, and sensitive-path denies), project context, version stamps, and receipts must never be selectable or removable.
2. Unmet module dependencies must be rejected before any file, backup, or receipt write.
3. Role prompts and workflow commands must stay single-source: no second hand-written copy of prompts or commands.
4. Existing lineage receipts without a `modules` field must remain valid and default to `standard` (all modules).
5. `harness:doctor` and the compiler must share one machine-readable manifest to detect references to uninstalled modules.

## Considered Options

### A. Single machine-readable manifest with compile-time gating and optional receipt field

Define `MODULE_MANIFEST`, `MODULE_PRESETS`, dependency validation, compile-time gating, and reference detection in `src/install-modules.ts`. Record the chosen selection in lineage receipts as an optional `modules` field (`{ preset, modules }`). When a module is omitted, `loadRoleDefinition` and `loadWorkflowCommand` deterministically replace lines referencing the absent module with a `Module not installed:` notice while leaving guardrail lines untouched.

### B. Maintain separate hand-written prompt and command variants per preset

Rejected because maintaining duplicate copies of `agents/*.md` and `commands/*.md` guarantees drift and violates the single-source requirement in #282.

### C. Store module selection only in project `AGENTS.md`

Rejected because global installs have no project `AGENTS.md`, and receipt-backed update/uninstall needs the recorded selection per `(target, host)` footprint.

## Decision

Adopt Option A:

- **Core (always installed, not a module):** guardrails, project context, version stamp, and receipts.
- **Modules:**
  - `memory` (requires core): shared `MEMORY.md` and `worktreeDirectory` locations, learning review and pruning.
  - `git` (requires core): local Git exclude block and opt-in canonical-checkout hook.
  - `preflight` (requires `memory`; recommends `git`): installed preflight runtime and trusted policy.
  - `skills` (requires core): procedure skills (`intendedRoles` advisory metadata).
  - `workflows` (requires `memory`, `git`, `preflight`; `skills` optional): workflow commands.
- **Presets:** `minimal` (`skills`), `standard` (all five modules), `custom` (explicit module list, including `none` for core only).
- **Profile compatibility:** `validateInstallModuleSelection` rejects `5-role` when `skills` is absent, without implementing BH-079 profiles.
- **Receipts:** Lineage receipts (v2 and v3) accept an optional `modules` field validated strictly against the manifest. Omitted `modules` defaults to `standard`.
- **CLI and prompts:** `harness:install` and `harness:update` accept `--preset <minimal|standard|custom>` and `--modules <list>`. On `harness:update`, omitting module flags preserves the active receipt's recorded selection (`standard` for legacy receipts without `modules`). On `harness:install`, omitting module flags defaults to `standard` so scripted flows remain unchanged, while `--preset custom` without `--modules` opens the interactive selector. Unmet dependencies stop with exit code `2` before any write.
- **Removal and ownership:** Removing a module removes only receipt-owned files whose on-disk bytes match the recorded `after` state, preserving customized files. Post-preview drift aborts before recording `{ absent: true }`, and a failure after an earlier deletion retains the pending receipt for recovery.
- **Gating:** When `standard` is selected (or `modules` is omitted), prompt and command compilation is byte-identical to prior behavior. When any module is absent, lines referencing that module are replaced deterministically with an explicit `Module not installed:` notice and a header listing unavailable modules. Guardrails are never removed or gated.

## Consequences

**Positive:** Users can install only the layers they use while keeping guardrails unconditional. Dependency checks fail closed before writes. Existing receipts and default `standard` installs are unaffected.

**Negative:** Line-level gating replaces entire lines containing an absent module reference, which can occasionally remove a secondary clause on the same line until prompts are structured with finer section boundaries. Adding module selection to receipts adds one more field to validate on read and write.

**Neutral:** Profiles (`solo`, `5-role`, `8-role`) remain tracked in #281 (BH-079) and are orthogonal to modules.

## Adoption

Accepting this ADR does not change tooling, roles, permissions, or defaults by itself. The implementation under #282 covers:

1. Adding `src/install-modules.ts` with manifest, presets, dependency validation, gating, and reference detection.
2. Adding optional `modules` validation and inheritance to `src/receipt-lineage.ts`.
3. Passing optional `modules` through `src/role-definitions.ts`, `src/workflow-commands.ts`, `src/installer-flow.ts`, `src/update-cli-flow.ts`, `src/host-registry.ts`, and host adapters.
4. Adding unit and smoke coverage for presets and unmet-dependency rejection.

Rollback removes the optional `modules` field from new receipts and reverts the gating hooks; legacy receipts remain readable throughout.

## Reconsideration

Reopen this decision if:

- Fine-grained per-skill packs (#131, #28, #29) require hierarchical module IDs beyond the flat list.
- Line-level gating proves too coarse for `solo` or `5-role` profile command compilation (#281).
- Modules become independently versioned packages (#52, #194).

## References

- Issue #282 (BH-080): Installable modules: memory, preflight, skills, git, workflows
- Issue #281 (BH-079): Solo installation profile
- [Glossary](../glossary.md)
- [ADR-014](0014-self-contained-installed-preflight-runtime.md): Self-Contained Installed Preflight Runtime
