# Per-Role Model Tier Evaluation (BH-055 / ADR-002)

This document defines the evaluation plan for **BH-055 (`#130`)**: evaluating [ADR-002](adr/0002-consolidate-agent-responsibilities.md#model-allocation)'s per-role [model tier](glossary.md#hosts-installation-and-permissions) assignments against the current [eight-role setup](glossary.md#roles-and-agents) presets across supported hosts.

**Scope boundary:** This evaluation plan and its run-record scaffold change **no** role setup, agent definitions (`agents/`), host model presets (`HOST_MODEL_PRESETS` in [`src/host-registry.ts`](../src/host-registry.ts)), or permission defaults. Any preset or role-setup change requires a separate, explicitly human-approved PR backed by recorded evaluation evidence.

For overall role-consolidation governance, representative task classes, and the deterministic eight-role baseline, see [the role-consolidation evaluation protocol](role-consolidation-evaluation.md) and [`eval/baselines/eight-role-opencode-deterministic.json`](../eval/baselines/eight-role-opencode-deterministic.json). Throughout this document, **model tier** (capability class: economical, mid-tier, strong, frontier) and [`reasoningTier`](glossary.md#hosts-installation-and-permissions) (reasoning effort preset field) are kept distinct from Reviewer's [review tier](glossary.md#review) (Low, Medium, High).

## 1. Current Presets vs. ADR-002 Suggested Model Tiers

The table below maps each role's current preset in [`src/host-registry.ts`](../src/host-registry.ts) (`HOST_MODEL_PRESETS`) across the four native hosts against [ADR-002](adr/0002-consolidate-agent-responsibilities.md#decision)'s suggested model tiers.

| Role | ADR-002 target role | ADR-002 suggested model tier | OpenCode (`per-role-explicit`) | Claude Code (`per-role-explicit`) | Antigravity (`per-role-tier`) | Codex (`per-role-explicit`) |
| --- | --- | --- | --- | --- | --- | --- |
| `lead` | Lead | Economical or mid-tier | `openai/gpt-6-astra` (`variant: medium`, `reasoningTier: medium`) | `sonnet` | `inherit` (session model) | User-selected (Codex session model; no preset) |
| `operator` | Operations (conditional) | Economical | `openai/gpt-5.3-codex-spark` (`variant: low`, `reasoningTier: low`) | `haiku` | `flash_lite` | User-selected (explicit child model & effort) |
| `external` | Operations (conditional) | Economical | `openai/gpt-5.3-codex-spark` (`variant: low`, `reasoningTier: low`) | `haiku` | `flash_lite` | User-selected (explicit child model & effort) |
| `researcher` | Engineer (conditional) | Economical or mid-tier coding | `openai/gpt-6-luna` (`variant: medium`, `reasoningTier: medium`) | `sonnet` | `flash` | User-selected (explicit child model & effort) |
| `planner` | Planner | Frontier reasoning | `openai/gpt-6.1-sol` (`variant: medium`, `reasoningTier: medium`) | `opus` | `pro` | User-selected (explicit child model & effort) |
| `implementer` | Engineer (conditional) | Economical or mid-tier coding | `openai/gpt-6-luna` (`variant: low`, `reasoningTier: low`) | `sonnet` | `flash` | User-selected (explicit child model & effort) |
| `reviewer` | Reviewer | Strong reasoning | `openai/gpt-6.1-sol` (`variant: low`, `reasoningTier: low`) | `opus` | `pro` | User-selected (explicit child model & effort) |
| `qa` | Shared [validation skills](glossary.md#skills-and-commands) (Engineer / Reviewer) | N/A in target (shared skills); economical or mid-tier in eight-role baseline | `openai/gpt-6-luna` (`variant: low`, `reasoningTier: low`) | `sonnet` | `flash` | User-selected (explicit child model & effort) |

**Host selection and routing notes (BH-043 / BH-048):**

- Per [the host permission capability matrix](host-permission-capabilities.md), `actualModelRouting` is currently `unverified` on OpenCode, Claude Code, and Codex, and `unsupported` on Antigravity (which binds runtime tiers per child role and inherits Lead from the session model, without exact per-role model binding).
- Cursor is not natively deployed (`unsupported`, `#46`) and is excluded from live model-tier comparison.
- On Codex, no default preset exists: the installer requires explicit per-child model IDs and reasoning effort, while Lead runs on the Codex session model.

## 2. Candidate Model Tier Variants to Evaluate

Evaluations hold the role setup constant (starting with the `eight-role` setup unless paired explicitly with a separate `#128` or `#129` consolidation pilot) and compare candidate model tier assignments against the current presets on matched [representative task classes](glossary.md#evaluation-edd) and task criteria.

| Role / Group | Baseline preset(s) | Candidate variant(s) | Key hypotheses & failure modes to check |
| --- | --- | --- | --- |
| **Lead (primary BH-055 focus — economical Lead)** | OpenCode: `openai/gpt-6-astra#medium`; Claude Code: `sonnet`; Antigravity / Codex: session model | OpenCode: `openai/gpt-6-luna#medium` (scaffolded in [`eval/templates/bh-055-opencode-economical-lead.template.json`](../eval/templates/bh-055-opencode-economical-lead.template.json)); Claude Code: `haiku` (vs. `sonnet`); Antigravity / Codex: economical session model | Verify routine orchestration does not need a frontier/mid-tier model. Watch for missed or premature plan-approval gates, misrouted child delegations, failure to escalate architectural questions to Planner, overriding Planner/Reviewer judgment, and higher `humanInterventions`, `planDriftCount`, or `reworkCycles`. |
| **Planner** | OpenCode: `openai/gpt-6.1-sol#medium`; Claude Code: `opus`; Antigravity: `pro`; Codex: user-selected | Model substitutions: OpenCode `openai/gpt-6-astra#medium` sensitivity check; Claude Code `opus` vs. `sonnet`; Antigravity `pro`; Codex frontier reasoning model. Reasoning-effort variants (same model, separate from model tier): OpenCode `openai/gpt-6.1-sol#high` vs. `#medium`; Codex medium/high effort | Verify whether frontier reasoning materially improves architectural risk discovery, ADR quality, and acceptance criteria precision, and whether lower-tier substitutions increase `planDriftCount` or downstream `reworkCycles` on `architecture` and `research-then-implementation` tasks. |
| **Reviewer** | OpenCode: `openai/gpt-6.1-sol#low`; Claude Code: `opus`; Antigravity: `pro`; Codex: user-selected | Model substitutions: OpenCode `openai/gpt-6-luna#medium` vs. `openai/gpt-6.1-sol`; Claude Code `opus` vs. `sonnet`; Antigravity `pro` vs. `flash`; Codex strong reasoning model. Reasoning-effort variants (same model, separate from model tier): OpenCode `openai/gpt-6.1-sol#medium` vs. `#low` | Measure `reviewDetectedDefects`, `escapedDefects`, and `evidenceQuality` (accurate distinction between `re-run` and `judged from evidence only`, and detection of subtle defects/security issues without false-positive churn). |
| **Engineer (Researcher, Implementer, and eight-role QA)** | OpenCode: Researcher `openai/gpt-6-luna#medium`, Implementer/QA `openai/gpt-6-luna#low`; Claude Code: `sonnet`; Antigravity: `flash`; Codex: user-selected | Model substitutions: OpenCode `openai/gpt-6-astra#low` on complex tasks; Claude Code `sonnet` vs. `haiku`; Antigravity `flash` vs. `pro`. Reasoning-effort variants (same model, separate from model tier): OpenCode `openai/gpt-6-luna#low` vs. `#medium` | Measure `requirementCoverage`, `reworkCycles`, `contextReconstructionCount`, and `tokenUsage` / `tokenCostUsd`. Per BH-048, Researcher and Implementer stay separate unless the host's read-only-before-approval gate is `enforced` (`#128`). |
| **Operations (Operator and External)** | OpenCode: `openai/gpt-5.3-codex-spark#low`; Claude Code: `haiku`; Antigravity: `flash_lite`; Codex: user-selected | Economical baseline check: OpenCode `openai/gpt-5.3-codex-spark#low` vs. `openai/gpt-6-luna#low`; Claude Code: `haiku`; Antigravity: `flash_lite` | Verify command-line precision, worktree-boundary compliance, `harness:preflight` invocation, and `permissionAmbiguities` on `local-external-operations` tasks (checking that economical models do not misformat commands or trigger unsafe retries). Per BH-048, Operator and External stay separate unless local/remote isolation is `enforced` (`#129`). |

## 3. Runtime Evidence and Run-Record Contract

Per [ADR-002](adr/0002-consolidate-agent-responsibilities.md#model-allocation) and [the role-consolidation live protocol](role-consolidation-evaluation.md#part-b--live-protocol-128-129-130-228), a configured preset, interactive prompt choice, or catalog entry does **not** prove account entitlement, actual per-role routing, or successful model inference.

All BH-055 evaluation runs must be recorded against [`eval/schemas/run-record.schema.json`](../eval/schemas/run-record.schema.json) and validated with `validateRunRecord` (`loadRunRecord`) in [`src/eval-run-record.ts`](../src/eval-run-record.ts):

1. **Configured vs. verified models (`modelVerification`):**
   - Always record the configured per-role models/variants in `runManifest.modelConfig.roleModels`.
   - For live runs (`runManifest.mode: "live"`), set `modelVerification.status` to `"verified"` and populate `modelVerification.observedRoleModels` **only** when runtime logs or provider API response metadata prove the actual model executed for each listed role (every role key in `observedRoleModels` must be declared in `runManifest.modelConfig.roleModels` when `roleModels` is present). A variant result counts as verified only if every varied role appears in `observedRoleModels` and matches its configured model; record any mismatch in `limitations`.
   - Whenever runtime logs or API metadata cannot prove the actual model used for a live run, set `modelVerification.status` to `"unverified"` and **omit** `observedRoleModels` (enforced by both JSON Schema `allOf` and `validateRunRecord`).
   - Deterministic loopback-fixture runs (`runManifest.mode: "deterministic"`) use `modelVerification.status: "loopback-fixture"` and verify host plumbing/guardrails only; they never prove live model quality or model routing.
2. **Honest `not-observed` and `unknown` metrics:**
   - Unexecuted scaffolds and partial runs must list all unmeasured core metrics in `metricObservation.notObserved` with `0` / `[]` placeholders (and no `tokenCostUsd`) in `results[]`, and keep unmeasured `supplementaryMetrics` at `"not-observed"` (`"unknown"` for `tokenUsage` when provider telemetry is absent).
   - Never promote unmeasured zeros as measured zeroes.
3. **Baseline reference and isolation from CI deterministic gates:**
   - Reference [`eval/baselines/eight-role-opencode-deterministic.json`](../eval/baselines/eight-role-opencode-deterministic.json) via `baselineRef` (`"bh051-eight-role-opencode-deterministic-2026-11-21"`) for plumbing/baseline lineage, and compare live candidate runs only against matched live baseline runs on the same `scenarioId` and `scenarioVersion` (or a documented equivalent live task specification), `host`, `taskClasses` / task criteria, and pinned live `rubricId` / `rubricVersion` (see [the equivalence rules](role-consolidation-evaluation.md#2-representative-task-classes)).
   - Live runs must never run inside CI deterministic gates (`npm run eval:opencode` rejects `--mode live`).

## 4. OpenCode Economical-Lead Scaffold

The schema-valid OpenCode scaffold for the economical Lead candidate (`openai/gpt-6-luna#medium`, keeping all other roles at their current `HOST_MODEL_PRESETS.opencode` presets) is checked in at:

- [`eval/templates/bh-055-opencode-economical-lead.template.json`](../eval/templates/bh-055-opencode-economical-lead.template.json)

It pre-populates `hostEnvironment.host: "opencode"`, `runManifest.mode: "live"`, `runManifest.modelConfig.roleModels`, `hostCapabilityPrerequisites` from [the host permission capability matrix](host-permission-capabilities.md), `taskClassification.taskClasses`, `modelVerification.status: "unverified"` (with `observedRoleModels` omitted), and honest `0` / `not-observed` / `unknown` placeholders for all unmeasured live metrics. Its `runManifest.rubricId` (`"bh055-live-model-tier-v1"`) is a placeholder rubric ID to author prior to live execution.

## 5. Reproducing Validation Checks

```text
npm run typecheck
npm test
npm run docs:check
```
