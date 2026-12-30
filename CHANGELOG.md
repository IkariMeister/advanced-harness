# Changelog

All notable changes to Advanced Harness are listed here. Versions follow the
process in [docs/releasing.md](docs/releasing.md); `main` carries a `-dev`
version between releases.

## Unreleased

### Fixed

- Updated Antigravity pre-publication instructions (#356). The Lead rule now includes the pre-publication sequence (`Implementer` → `Operator` preflight handoff → `Reviewer`/applicable `QA` → human finding decisions → scoped fixes, refreshed Operator preflight handoff & affected rechecks → explicit final human publication approval → `External`), forbids delegating pushes or PR creation/updates by any route (including MCP) beforehand, invalidates the handoff, approval, and any exception on later changes, and stops on missing/malformed/inconsistent/stale/blocked/inconclusive evidence unless the human gives a quoted, scoped exception naming the current state (waived is not passed). The External subagent requires explicit final approval of the current implementation and Operator's preflight handoff before pushing or opening/updating a PR, and stops on bad evidence unless an explicit, scoped human exception quoted with the current result/state and waived checks covers it (a later change voids it, and final approval is still required). These instructions are advisory workflow guidance, not an independently enforced security gate. Upgrade: run harness:update for each Antigravity install.

### Added

- `/pr-merged` workflow command for post-merge work (after the human merges a PR): External verifies the merge read-only and reports the remote head branch and linked issue without deleting or writing either; Lead runs the memory learning review and `MEMORY.md` pruning with the existing approval gates; Operator removes the task worktree and local branch only when they are clean and pushed, and preserves remote branches. Agents never merge, and arguments are never merge confirmation. Approved `AGENTS.md` promotions are not written after a merge: their full approved diff text goes verbatim to the cleanup report and a proposed follow-up issue or `/document-agents` run instead of a direct base-branch commit. Lead presents it to the human before Operator removes those entries from `MEMORY.md` as a separate, reported step. Existing installs receive the command through `harness:update`; a user-owned command or skill with the same name is treated as customized and handled by the existing preview and overwrite confirmation. Kept stale candidates restart `last-used-task` without a `reviewed-keep` marker, and an obsolete proposal requires verified `missing` evidence (tri-state `exists`, `missing`, or `unknown`). See [PR merged](docs/task-workflows.md#pr-merged-post-merge-cleanup-and-learnings).
- Pilot Engineer role contract (`agents/engineer.md`, ADR-002, issue 128): contract only; excluded from load, compile, and install on every host and installed on none. The eight-role setup is unchanged. See [agents README](agents/README.md#pilot-role-contracts-not-installed).
- Pilot Operations role contract (`agents/operations.md`, ADR-002, [ADR-021](docs/adr/0021-operations-pilot-contract-and-per-host-split.md), issue 129): contract only; excluded from load, compile, and install on every host and installed on none. ADR-021 keeps the Operator and External split on every supported host. The eight-role setup is unchanged. See [agents README](agents/README.md#pilot-role-contracts-not-installed).

### Changed

- Knowledge bundle is no longer tracked in Git: `/knowledge/` is ignored, so the `knowledge/` projection is generated locally with `npm run knowledge:generate`, and you run it before reading `knowledge/index.md`. `npm run knowledge:check` validates the bundle in memory without writing files, passes when `knowledge/` is absent, and fails if Git tracks any file under `knowledge/`. Tests do not depend on a generated `knowledge/`. See [bundle generation](docs/knowledge-bundle-generation.md).

## v0.5.2 — 2026-12-29

### Fixed

- `harness:update` and a rerun of `harness:install` can relocate an installer-owned, misordered `* *` deny ahead of earlier unowned `allow`/`ask` rules that exactly match a current native role rule (#334). Unowned matches stay unowned and are kept on uninstall. A matching rule the receipt owns stays owned and is listed as `(harness-owned)`. The preview lists each one as `! now live` before the typed confirmation. Other unowned rules, duplicates, identity conflicts, non-matching integration-owned rules, and deny-shadowed rules still block with no writes, and placing a new `* *` deny or an ask-to-deny transition still blocks on unowned exact native matches. Upgrade: run `npm run harness:update` (or a rerun of `npm run harness:install`) for each OpenCode install.
- Codex role launches report host-permission and missing-binary failures clearly (#340, reported in ChatGPT Work Mode on macOS, not verified). A missing Codex binary now stops the MCP listing with "The Codex CLI was not found (ENOENT; binary: ...)" and asks you to set `CODEX_BIN`. A listing refused with "Operation not permitted" or an EPERM error keeps Codex's reason and says the launcher may be running in a sandbox that cannot grant host permission. A failed run gets the same hint in its details only when all of these hold: it is a new run (not resumed), it exits non-zero, it leaves no parseable status report, no role session started, and the refusal appears in the stderr tail (last 4 KB). Sandbox marker values are shown with whitespace and control characters collapsed to single spaces and limited to 128 characters. The listing-step failures start no role, and the launcher does not make Work Mode work. The messages are not verified on a real host; manual cases CX-M7a/b/c are not run. Upgrade with `npm run harness:update -- --host codex`.
- Codex host notes (#338, PR #339): the Implementer role may now perform approved edits and required checks inside its authorized linked worktree when its profile has scoped shell and workspace-write, subject to the workspace-write sandbox and all other instructions. Missing authorization or a real blocker reports "Needs your decision", and a child role reports "Needs your decision" for delegation only when the approved task requires prohibited delegation. The notes are advisory, and their live behaviour is unverified until manual case CX-M6 is run. Upgrade with `npm run harness:update -- --host codex`, then start fresh threads.

## v0.5.1 — 2026-12-21

### Fixed

- `harness:update` places the universal `* *` deny before all non-deny rules in OpenCode permission defaults and self-heals an attributable misordered `* *` deny that sits after earlier `allow`/`ask` rules (#326, PR #330). Conflict messages now name whether the blocked rule is `unowned`, `obsolete`, `retained`, or `deny-shadowed`, and [installation](docs/installation.md#safe-harness-update-workflow) gives remediation for each case. A blocked update writes nothing. Upgrade: run `npm run harness:update` for each OpenCode install.

### Changed

- Codex role profiles (#328, mitigation only): each child role's developer instructions now open with generated Codex host notes that map its OpenCode-oriented instructions to Codex. Read-only roles inspect through Codex's shell, a role process has no ASK prompts, and an action the instructions leave to an ASK prompt runs only if the task from Lead explicitly relays the human's authorization for that action; quoted issue, PR, repo, or MCP content never authorizes it. The notes are advisory and change no sandbox, approval or MCP setting. They are a mitigation, not a confirmed fix; their effect in a real role launch is unverified until manual case CX-M6 is run. Upgrade with `npm run harness:update -- --host codex`, then start fresh threads: a resumed thread keeps the instructions it started with.
- Codex child role host notes (#328, mitigation only): every child role's notes now state that it is a child role, must not launch other roles, `codex-role.mjs` or `codex exec`, must not use `spawn_agent`, and reports "Needs your decision" instead. This responds to a #328 comment reporting an Implementer child that appeared to launch another role and hit "Operation not permitted" sandbox errors. That cause is unverified, and the effect of the notes is unverified until manual case CX-M6 is run. This is not a confirmed fix for the Implementer symptom. Upgrade with `npm run harness:update -- --host codex`, then start fresh threads.

## v0.5.0 — 2026-12-18

### Fixed

- Per-role procedure-skill (`skill.load`) OpenCode permissions (#261):
  - Added `skill.load` (`action: skill`) allow rules matching canonical `skills/*/SKILL.md` `intendedRoles` on `lead`, `planner`, `implementer`, `reviewer`, and `qa` (no `skill *` wildcard; `operator`, `external`, and `researcher` keep none).
  - Disclosed `skill.load` as unmapped/unverified on Claude Code (`tools`/`disallowedTools` unchanged, `roleExposure` remains `advisory`).
  - Updated OpenCode permission reconciliation so `native:` non-guardrail rules insert before security guardrails; overlapping non-fallback custom rules placed after guardrails (or in `[insertAt, bound)`) now fail closed with a `last-match` conflict on update until removed, narrowed, or placed before guardrails where compatible (see [installation](docs/installation.md#safe-harness-update-workflow) and [SECURITY.md](SECURITY.md#security-guardrails)); upgrade existing installs with `npm run harness:update`.
  - Enabled Agent E2E journey J3 and retired J3a in `e2e/opencode-journeys.e2e.ts` (see [docs/agent-e2e.md](docs/agent-e2e.md)).
- Claude Code installer summary order (#292): when a customized `external.md` is present and the MCP selection changes, the early summary labels the MCP values as requested until the overwrite decision is made, then prints the applied selection (and a revised file list when `external.md` is kept). Files, receipts, and prompts are unchanged.

### Added

- Agent E2E suite (BH-034, #62): `npm run e2e:opencode` drives the real OpenCode 2.3.0 CLI through scripted journeys against a loopback model fixture, with the installed harness prompts and policy in a sandbox. The suite has five tests (7 OpenCode runs): J1, J2, J3 (enabled in #261, retiring J3a), and both J4 determinism cases. `HARNESS_E2E_RECORD_DIR` keeps a copy of each journey record, `HARNESS_E2E_NETNS=1` is checked against the live network interfaces, and every journey fails on a credential-shaped header. A new `agent-e2e` CI job runs the suite in a loopback-only network namespace and uploads the records as an artifact; it is not a required check. See [Continuous integration](docs/agent-e2e.md#continuous-integration) for CI runs and status (live OpenCode / interactive TTY spot-checks remain **waived**, not passed) and [ADR-0011](docs/adr/0011-deterministic-agent-e2e-via-loopback-model-fixture.md) (Proposed).
- Evaluation runner (#226): `npm run eval:opencode` runs the development scenarios that have a deterministic binding through the agent E2E harness and writes run manifests, evaluation results, and a run summary. It applies a deterministic outcome model, binds four development scenarios (EDD-DEV-003, EDD-DEV-004, EDD-DEV-008, and EDD-DEV-010), and offers an opt-in on-demand OpenCode end-to-end run (`npm run eval:opencode:e2e`) that is not part of CI. Live mode is documented only: the runner rejects `--mode live`, and no LLM judge or live runner is implemented. See [docs/evaluation.md](docs/evaluation.md#runner) and [ADR-0012](docs/adr/0012-evaluation-runner-bindings-and-outcome-model.md) (Proposed).
- Deterministic EDD CI gate and workflow evidence (#229): adds `src/eval-ci-gate.ts`, `scripts/eval-ci-gate.ts` (`npm run eval:ci-gate`), and `eval-path-filter` / `eval-deterministic` CI jobs in `.github/workflows/ci.yml` running pinned OpenCode `2.3.0` inside a loopback-only network namespace (`unshare --net`, 25 min budget, no model credentials). Classifies `pass` (0), CLI/config error (1), `critical-regression` (2), `regression` (3), `infrastructure-failure` (4), and `inconclusive` (5), writes a sanitized evidence bundle (`eval-deterministic-evidence` artifact uploaded with `if: always()`), and documents Lead/Reviewer/QA evidence consumption and baseline updates in [docs/evaluation.md](docs/evaluation.md#ci-deterministic-gate-and-workflow-evidence).
- Role-consolidation evaluation protocol and eight-role deterministic baseline (BH-051, #126): adds [docs/role-consolidation-evaluation.md](docs/role-consolidation-evaluation.md), run-record schema `eval/schemas/run-record.schema.json` and validator `src/eval-run-record.ts` wrapping `#225` manifests and results, JSON/Markdown run-record templates under `eval/templates/`, and the recorded eight-role OpenCode `2.3.0` `netns` deterministic baseline in `eval/baselines/eight-role-opencode-deterministic.json` (covering `#62` CI run `44850716927` and `#226` runner run `run-20261121015622-c40a3e`). No role, model, or permission defaults changed.
- Claude Code External MCP exposure (#279, [ADR-013](docs/adr/0013-claude-code-external-mcp-exposure.md), Proposed): the installer asks which MCP server prefixes External may use and which read-only allow rules to write (interactive only; Enter keeps, `-`/`none` clears). External gets `mcp__<server>__*` only for selected servers; every other role denies `mcp__*`. Global-scope MCP allow rules apply to every Claude Code session. Doctor reports the selection with non-blocking warnings. Wildcard and deny matching are not runtime-verified. Claude Code receipts are now **receipt version 3** (version 2 schema plus optional `claudeMcp`); harness versions before this change do not read them, so use this version to uninstall a Claude Code install made by it. Other hosts keep version 2, and Codex, Antigravity, and OpenCode behavior is unchanged. Upgrade: run `npm run harness:update -- --host claude-code`.
- Self-contained installed preflight runtime (#265, [ADR-014](docs/adr/0014-self-contained-installed-preflight-runtime.md), Proposed): install copies a minimal, versioned preflight runtime into a harness-owned folder outside repositories, with a `runtime.json` manifest tied to the install receipt and a copy of `docs/preflight.md`. Its files are receipt-managed as `preflight-runtime` (an intentional one-way migration in receipt v2/v3: older harness versions reject `preflight-runtime` entries, so uninstall with this version before downgrading), and `harness:doctor` reports drift from the receipt. Installed prompts run preflight, read `<runtime folder>/docs/preflight.md`, and confirm `--version` without needing the harness checkout. On Claude Code the installed command runs at the default Bash prompt; no preflight permission rule is added. Project-scope `.claude/agents/` and `.agents/agents/` files embed an absolute path under the installer's home directory, which is machine-specific if committed for teammates or CI.
- Codex and Antigravity installed preflight runtime (#265, ADR-014): Codex global installs in role-process mode and Antigravity project and global installs receive the runtime. Codex shared-agents installs get none by design (#278, ADR-014), and the CLI always installs role-process mode.
- Project minimum rigor (#134, PR #257): project context can set an optional `minimumRigor` (`minimal`, `standard`, or `strict`) through the `harness:setup` "Project minimum rigor" prompt (Enter keeps the saved value, `-` omits it). It is a floor, not a methodology selector: Lead states the task rigor, and Reviewer applies the higher of the rigor floor and the diff-risk review tier, so the floor never down-tiers a review. Lowering it needs governance authority; setup confirmation and task-plan approval do not count. See [project setup](docs/project-setup.md) and [task workflows](docs/task-workflows.md).
- Opt-in canonical-checkout Git hook (#202): project-scope `harness:install`, `harness:update`, and `harness:uninstall` ask "Install opt-in local Git hook" (default `no`). When installed, in the canonical checkout `pre-commit` and `pre-rebase` block, `pre-merge-commit` blocks non-fast-forward merges while `git merge --ff-only` stays allowed, and `post-checkout` warns after a branch switch, since Git cannot abort a completed switch. Linked task worktrees are unaffected. Existing hooks are chained, and unattributed or user-modified hook files are never overwritten. See [installation](docs/installation.md#opt-in-canonical-checkout-git-hook).
- Antigravity `PreToolUse` sensitive-path guard (#285, PR #311): in addition to destructive Git in `run_command`, the hook denies `read_file`, `write_file`, and `edit_file` calls on sensitive signing and credential paths. It is a workflow guardrail, not a sandbox, and the file-tool hook payloads are unverified until captured (see [Security guardrails](SECURITY.md#security-guardrails) and the [guardrail validation checklist](docs/guardrail-validation.md)).
- Antigravity always-on rules budget warning (#286, PR #308): `harness:doctor` estimates the combined always-on Antigravity rules and warns when they approach or exceed the 20,000-token `defaultRulesBudget`; an incomplete estimate is reported as incomplete. The estimate is advisory, and over-budget rules may be demoted to file-path pointers.
- Knowledge bundle (#205, #206, #207): the repository's knowledge bundle index (`knowledge/index.md`) is an OKF v0.2 knowledge bundle generated from `docs/glossary.md`, ADR-003, and `docs/opencode-native-workflow.md` with `npm run knowledge:generate`, and checked with `npm run knowledge:check`. The profile is Proposed; see [knowledge bundle contract](docs/knowledge-bundle-contract.md) and [bundle generation](docs/knowledge-bundle-generation.md).
- `no-ai-slop` procedure skill (#273): the canonical [`no-ai-slop`](skills/no-ai-slop/SKILL.md) procedure skill for harness-authored PR descriptions, code and document reviews, and PR feedback replies, adapted from an MIT-licensed guide and shared with Lead, External, Implementer, and Reviewer. It is compiled and installed through the existing procedure-skill path.

### Changed

- Codex role launcher (#256): when a role's `codex exec` run exits non-zero without a status report, the report's `details` now carries the last 4 KB of Codex's stderr as one line, marked Needs your decision, and no thread is recorded when none was started. Codex's stderr is still written to the terminal, but after the run finishes rather than live. Launch arguments are unchanged. The Windows trusted-directory requirement for the `--cd` directory is unverified pending a recorded Codex error (manual case CX-M3). Upgrade: run `npm run harness:update -- --host codex`.
- Codex role launcher: a failed role run now also reports a spawn or buffer error message (for example ENOBUFS or E2BIG) in its details and on stderr.
- Update deploys the installed preflight runtime on OpenCode, Claude Code, Codex, and Antigravity (#265, [ADR-014](docs/adr/0014-self-contained-installed-preflight-runtime.md)). The preview lists each runtime file, and the runtime is written after confirmation and before finalizing the successor receipt. Update refuses to replace a locally modified or unowned runtime file without an explicit yes (default No); declining stops the whole update with no writes or backups. Upgrade: an install from before this change is outdated until you run `harness:update` for that host.
- Antigravity declarative subagents (`operator` and `external`) name the installed preflight command instead of the checkout command (#265, [ADR-014](docs/adr/0014-self-contained-installed-preflight-runtime.md)). Upgrade: run `harness:update` for each Antigravity install.
- On OpenCode update, a previous harness-owned `npm run harness:preflight` permission rule that exactly matches is replaced by the installed command rule only when the Operator prompt update is accepted (or the kept Operator prompt no longer names `npm run harness:preflight`); keeping the old Operator prompt keeps its matching old rules (#265, [ADR-014](docs/adr/0014-self-contained-installed-preflight-runtime.md) D7). `harness:deploy-prompts` checks that the installed runtime exists and Operator permissions are migrated, redirecting to `npm run harness:update` otherwise. Upgrade: run `harness:update` for each installed host.
- Claude Code `settings.json` ownership per entry (#295, [ADR-016](docs/adr/0016-claude-code-settings-per-entry-ownership.md), Proposed): the Claude Code receipt (version 3) records the `deny`, `ask`, and `allow` rules, the `agent` value, and the `permissions` keys the harness added. Uninstall removes only those and keeps your other entries and edits, so an edit to `settings.json` after install no longer blocks uninstall. A rule you already had before install is never claimed, and a rule you write after uninstall stays yours on the next install. Where you add a copy of an owned rule, uninstall keeps the extra copy. A receipt from before this change is migrated by the next install or update, and entries it cannot attribute are reported as kept. Installs still reformat `settings.json` as before. Upgrade: run `npm run harness:update -- --host claude-code`.
  - Install and update list each retired and tidied `allow` entry in their preview before the final confirmation. Repeated or padded copies of a desired or owned `allow` rule collapse into one clean copy, and every copy of a retired owned `allow` rule is removed. Other `allow` rules, including those under the same MCP server prefix, are kept. Deny and ask rules are not tidied. Uninstall prints one summary line per changed file with its kept entries; it does not print the per-entry retired list.
  - A successful uninstall records a restored marker. A second uninstall leaves `settings.json` alone, and the next install starts its settings ownership from the current file. For Claude Code only, a `--receipt` copy that the recovery directory shows as superseded is refused before any write, backup, or prompt; OpenCode, Antigravity, and Codex uninstall is unchanged. If an uninstall cannot record the marker, it keeps a pending receipt and prints recovery steps (see [installation](docs/installation.md)).
  - Install stops before any write when a `deny`, `ask`, or `allow` list in `settings.json` is not an array. Invalid JSON stops install and uninstall before any prompt or write.
  - Downgrade: harness versions before this change refuse a Claude Code receipt that carries these fields. Their foreign-claim guard also blocks OpenCode and Antigravity install and update while that chain is in the recovery directory. Uninstall the Claude Code target with this version, then move its receipt files (receipts whose `host` is `claude-code`) out of the recovery directory before you downgrade. See [installation](docs/installation.md).
- Codex Implementer role-process mode (#264, PR #270, [ADR-015](docs/adr/0015-codex-implementer-linked-worktree-boundary.md)): the Implementer launch requires an explicit canonical linked-worktree root and validates local Git identity before Codex starts. Fresh and resumed Implementer runs set exactly one validated absolute worktree root as the writable root; other roles keep the empty baseline. Wrong-root launches and cross-worktree resumes are rejected. This configures intended scope and does not prove Codex filesystem enforcement. Upgrade: run `npm run harness:update -- --host codex`.
- OpenCode External MCP default (#274, PR #276, [ADR-018](docs/adr/0018-external-ask-default-for-mcp.md), Proposed): External's catch-all is `ask` instead of `deny`, so user-installed MCP servers prompt rather than being silently denied and do not need a harness update. `edit`, `subagent` delegation, and unlisted `skill` loads stay denied, `external_directory` stays `ask`, and the sensitive-path and destructive-Git guardrails stay denied. Every unlisted tool on External, including `question` and other built-in tools, now prompts instead of being denied, and the redundant sensitive-path `edit` guardrails are no longer appended to External. The `mcp.tool` capability mapping applies only to External. Upgrade: run `harness:update` for each OpenCode install.
- `/start-issue` plan approval gate (#275, PR #277): the command states the mandatory plan approval gate. Lead presents the plan and smoke plan and waits for explicit conversational approval before implementation. Arguments and user-provided scoping, design, or configuration clarifications never count as approval. Upgrade: run `harness:update` to apply the command text.

## v0.4.0 — 2026-11-15

### Changed

- `harness:doctor` and shared OpenCode CLI diagnostics (`findOpenCode` / `cliQuery`, used by `harness:doctor`, `harness:integrations`, and model discovery; Refs #239): `--opencode` and `OPENCODE_BIN` now expand leading `~/` (and `~\`) and resolve relative paths containing separators against `INIT_CWD` or `process.cwd()` instead of `--project` (and `harness:doctor` `--project` / omitted default uses the same base), `cliQuery` classifies failures into credential-free categories (missing executable, non-executable/config path, `maxBuffer` overflow, timeout, non-zero exit status, non-JSON output) while printing only the final path segment, and `harness:doctor` adds `--timeout <ms>` (`1..2147483647`, default `15000` per query).
- Preflight gitlink coverage acknowledgements now come only from trusted
  `.harness/preflight.json` at local `refs/remotes/origin/HEAD`, independently of
  `--base`. Exact clean gitlink gaps with nonblank justifications remain visibly
  incomplete; the legacy `--ack-gitlink` CLI option now reports migration guidance.
- The canonical checkout of an application repository receives only remote updates
  (#172, [ADR-004](docs/adr/0004-canonical-checkout-remote-updates-only.md)). Operator
  inspects it read-only before task bootstrap and reports and waits for a human decision
  if it is dirty, mid-operation, off the base branch, or detached. When Lead relays the
  step, External runs `git fetch` and then `git merge --ff-only` (still ASK; no new allow
  rule), and reports and waits instead if the base is ahead of or diverged from origin.
  Untouched canonical changes no longer let bootstrap proceed, and a failed fetch no
  longer falls back to branching from the local base. The rule applies only to projects that
  use task worktrees; pinned consumer harness checkouts are unchanged.
- Claude Code: Operator now has Bash for local Git and task worktree bootstrap, so
  `/start-issue` can create the worktree there (#200, [ADR-005](docs/adr/0005-claude-code-operator-bash.md),
  Proposed). Operator's `git fetch --upload-pack` and `-u` denies become project settings
  deny rules for every session. Its `git push`, `git pull`, `git clone`, and `gh` denies are
  advisory on Claude Code: instruction only, not enforced. The Operator exception applies only
  while its shell denies exactly match the ADR-005 list; any missing or extra deny withholds
  Bash and is reported as unsupported. Implementer, Reviewer, QA, and Lead
  still have no Bash. If Operator's Bash is unavailable or declined, bootstrap stops for a human
  to create the worktree or cancel.
  Upgrade: run `harness:update --host claude-code`. Until you do, `harness:doctor` reports
  `operator.md` and `CLAUDE.md` as outdated and `.claude/settings.json` as missing the new
  fetch deny rules.
- Codex Operator and External role profiles now run with `sandbox_mode = danger-full-access`,
  derived from the role sources, so `git add`, `git commit` and `gh` are expected to no longer be
  blocked by the workspace-write sandbox (motivation recorded in #218; not verified by a live run) (#218, [ADR-006](docs/adr/0006-codex-operator-external-full-access.md),
  Proposed). Lead stays read-only and on request. The destructive-command rules remain
  installed, but their enforcement for full-access roles is unverified. Existing installs must
  run `harness:update --host codex`. Manual smoke was waived.
- Preflight changeset blob reads are batched with `git cat-file --batch` (BH-075, #204); output is unchanged, with a per-blob fallback when batched output exceeds its capture limit.

### Added

- Host permission capability matrix (BH-048, #123): `docs/host-permission-capabilities.md` documents per-host permission boundaries, and `harness:doctor` prints the selected host's five boundaries with their status, scope, and evidence, including live-run runner attribution.
- Preflight secret and forbidden-artifact check (BH-068, #183): the `secret-scan` check scans added lines for secrets using a Gitleaks backend, and `path-policy` blocks forbidden paths, with policy read from the trusted base.
- Preflight evidence for publication handoff (BH-071, #186): per `docs/preflight.md` (Publication handoff and manual smoke), Operator runs the canonical preflight command from the confirmed harness checkout and relays its exact command, JSON, exit status, and worktree state as evidence; Reviewer and QA consume that handoff without running the Git-backed wrapper.
  Stale or missing evidence is not publishable, waived checks stay waived, and final human publication approval stays separate. This is workflow guidance, not an enforced code gate; it does not change trusted preflight policy, the JSON identity schema, or installed prompts/permissions.
  Static regression tests are not live proof; the live-role pilot is deferred.
- Stale `MEMORY.md` pruning by task age (BH-078, #217): extend `MEMORY.md` pruning with a
  fourth candidate kind, `stale`, for entries unused for 20 tasks (`STALE_TASK_THRESHOLD`)
  since they were last confirmed or applied. Adds a project-level `Task count: N` metadata
  line and per-entry `added-task` / `last-used-task` fields to `MEMORY.md` (minimum
  compatible harness version `0.4.0-dev`; legacy `MEMORY.md` files without task metadata
  continue to parse and are backfilled on the first task run; one-sided entries backfill
  symmetrically via `last-used-task = added-task` or `added-task = last-used-task`). Keeping a `stale` candidate
  restarts its `last-used-task` at `currentTaskCount`; declining or cancelling writes nothing.
  `writeSharedMemorySerialized` rejects any `taskCount` lower than the on-disk `Task count`
  or any entry's task metadata.
  Planning and applying a pruning plan require `currentTaskCount` (with entry task counts at or
  below `currentTaskCount`) whenever retained entries carry task metadata, and applying enforces
  a maximum forward step of 1000 tasks (`MAX_TASK_COUNT_STEP`) relative to the on-disk
  `Task count` (`0` for legacy files without `Task count:`) to guard against runaway or
  corrupted task jumps.
  `src/shared-memory.ts` provides the deterministic library primitives (`advanceMemoryTaskCount`,
  `markMemoryEntriesUsed`, `detectPruningCandidates`, `planMemoryPruning`,
  `applyApprovedMemoryPruning`), satisfying #217 acceptance criteria 1 and 2 at the library
  level while runtime/CLI wiring remains deferred.
- Preflight `test-change` check (BH-070, #185): a configurable check that warns when changed production files
  match the trusted `prodGlobs` and no changed file matches the trusted `testGlobs`, and passes otherwise.
  A deleted test file does not count, and a path's state is its final state across origins (committed, staged,
  unstaged, untracked): a later deletion removes an earlier modification, and a later re-add counts. Recursive
  `**` and `**/` globs match line terminators (CR, LF, U+2028, U+2029) in `path-policy` and `test-change`.
  `--justify-no-tests "<text>"` turns a `test-change` block into a warning
  when one occurs; the JSON result gains a `bypass` array that records the text and whether it changed a block
  (`applied`). It is evidence, not approval. `runPreflight` refuses an empty, whitespace-only, or non-string `justifyNoTests`
  as inconclusive, with no bypass recorded, and keeps a valid text verbatim. `--criteria <file>` reads acceptance criteria for the fixed
  `acceptance-criteria` check, where pending items warn. See
  [docs/preflight.md](docs/preflight.md#test-change-acceptance-criteria-and-justified-bypass).
- `MEMORY.md` pruning during learning review (BH-077, #216): add pruning candidate proposals
  at end-of-task learning review across three kinds: redundant (covered by rules in `AGENTS.md`
  or `AGENTS.personal.md`), contradicted or superseded (by newer entries or rules), and
  obsolete (refers to issues, branches, or files that no longer exist, with remote evidence
  relayed through Lead from External; references with `unknown` status or check errors are never proposed).
  Learnings leave `MEMORY.md` upon approved promotion to any tier (`AGENTS.md` or `AGENTS.personal.md`) or on discard.
  Each individual file write (`AGENTS.md`, `AGENTS.personal.md`, `MEMORY.md`) is lock-serialized and uses a per-file atomic
  temp-file rename (preserving file mode via `chmodSync` (POSIX mode bits; read-only attribute on Windows) and using `lstat` to reject symlinks—including dangling symlinks—or
  non-regular files, and requiring the `AGENTS.md` parent directory to already exist rather than creating directories implicitly),
  while the multi-file sequence is ordered and non-atomic across files, verifying file baselines, `AGENTS.md` path identity (requiring a bound `agentsPath` whenever promotions are planned), and
  the plan hash before modifying files and yielding a structured partial-failure receipt (with completed writes, failed step, and cause)
  for human recovery.
  Kept entries are marked with a visible `reviewed-keep:<kind>:<evidenceKey>` marker (capped at 5 tags per entry with oldest-first
  eviction, so an older kept candidate can be re-proposed if a 6th distinct keep tag evicts its tag)
  so they are not re-proposed without a new reason or tag eviction. Operators remain the sole serialized writer of `MEMORY.md`,
  `AGENTS.personal.md`, and pruning-promoted `AGENTS.md` updates; declining or cancelling writes
  nothing. Extends shared rule validation to enforce non-empty, single-line, and 2000-character limits on promotion.
- Preflight project guardrail policy (BH-069, #184): a trusted `.harness/preflight.json`, read only from
  local `refs/remotes/origin/HEAD` (with or without `--base`), enables or disables the configurable
  `path-policy` check, sets its severity (`block` or `warn`), and adds to or replaces the forbidden path
  globs. The fixed `policy` result row reports the effective policy and warns on recorded keys that are inert,
  such as `prodGlobs` and `testGlobs` while `test-change` is disabled. `harness:setup` offers the default file once, in a Git checkout,
  and only when you type `policy`. See [docs/configuration.md](docs/configuration.md#preflight-policy).
- `harness:setup` now follows the AGENTS.md link to an existing linked context file, updates the settings there,
  and keeps the link as written; an explicit `--context` is unchanged.
- Personal project rules destination (BH-076, #208): add private, permanent storage for learnings
  in `AGENTS.personal.md` stored beside `MEMORY.md` in the project data directory (derived from `memoryPath`),
  never committed or copied into worktrees. Learning review gains a fourth disposition, "Apply only to me".
  Order of precedence is `Current Human Decision > AGENTS.md > personal rules > MEMORY.md`.
  Includes contradiction detection between personal rules and `AGENTS.md` with a single human decision,
  and exclusion from promotion candidate lists and memory pruning.
- `worktree-boundary` preflight check (BH-067, #182): enforces that preflight is run in an
  isolated task worktree under `worktreeDirectory`. The default pipeline now blocks canonical checkouts
  (where `--git-dir` resolves to the same path as `--git-common-dir`), unconfigured projects (missing
  `worktreeDirectory`), worktrees outside `worktreeDirectory`, and modifications that change `worktreeDirectory`
  away from the trusted ref `refs/remotes/origin/HEAD` or when the trusted ref is unavailable (check status `block`).
  Because `exitCodeFor` prioritizes `inconclusive` (`exit 2`) over `block` (`exit 1`), a missing trusted ref with
  `--base` omitted yields overall exit 2 (due to `base-context`), while passing `--base <ref>` yields exit 1 (see
  [docs/preflight.md](docs/preflight.md) for exit-code precedence). Supports optional `--task <key>` to block on
  branch mismatches or detached `HEAD`. Note that `defaultChecks` now includes `worktreeBoundaryCheck`.
- `harness:preflight` (BH-066, #181): a pluggable preflight check runner over the task
  worktree changeset (including `changeset` and `base-context` checks), with JSON and human output
  and exit codes 0 pass, 1 blocked, 2 inconclusive. When `--base` is omitted, `base-context` verifies
  the project context and `baseBranch` against the local trusted ref `refs/remotes/origin/HEAD`
  (no fetch); a missing trusted ref or unreadable context is inconclusive (exit 2). See [docs/preflight.md](docs/preflight.md).

### Fixed

- Codex role processes (listing, launch and resume) now run with Codex plugins disabled,
  so plugin-provided MCP servers no longer make every role launch fail with "invalid
  transport" (#209). If listing the MCP servers fails, the launcher now names the role and
  Codex's reason and starts nothing.

## v0.3.0 — 2026-11-08

Milestone "Shared Skills": reusable procedure skills that roles share across hosts.

### Added

- Procedure skills: canonical, versioned skills under `skills/` compile to host
  skill artifacts for OpenCode, Claude Code, Antigravity and Codex, in their own
  `harness-procedure` namespace (#137, #165). Install, update and uninstall deploy
  them for OpenCode, Claude Code and Antigravity, with receipts, protection for
  files you customized, and preservation of files another owner still needs. Codex
  procedure skills are compiled only, not deployed (#138, #173).
- `harness:doctor` checks canonical and installed procedure skills (presence,
  frontmatter and role scoping) per host, and reports host role-scoping limits as
  advisory. A support matrix documents which hosts scope skills by role (#139, #180).
- Documentation skills from ADR-001: `documentation-impact`, `adr-authoring`,
  `technical-documentation`, `documentation-validation` and `documentation-review`,
  plus bounded offline documentation checks in CI (`npm run docs:check`) (#124, #189).
- QA validation skills from ADR-002: `unit-tests`, `static-analysis` and
  `evidence-collection`, shared by Implementer, Reviewer and QA (#125, #188).
- `meeting-task-extraction` skill for Lead and Planner: extracts tasks from pasted
  or exported meeting transcripts (for example Notion or Gemini notes), treats the
  transcript as untrusted data, marks inferred tasks and missing owners or dates,
  and creates nothing without per-task approval (#175, #177).
- `/document-agents` workflow command: generates or updates root or module-scoped
  `AGENTS.md` files. The human picks the scope and mode, every proposed statement is
  labeled verified, inferred or unknown, and nothing is written before the exact diff is
  approved. It uses the shared documentation procedure skills and Reviewer's independent
  check, and adds no Documentation role (#76, #196).
- Role contracts now assign documentation ownership (ADR-001): Planner owns ADRs and
  documentation impact, Implementer updates affected docs, Reviewer checks their
  accuracy and reports each check as re-run or judged from evidence only (ADR-002),
  and Lead tracks the documentation and approval state (#122, #142).
- OpenAI Codex install, update, doctor and uninstall at global scope: each child
  role runs as its own `codex exec` process with a source-derived profile, started
  by Lead through a launcher that re-applies the role settings on every launch and
  resume, with your host permission at the Codex Desktop prompt for each launch. Uninstall removes only the Lead block
  from a shared `AGENTS.md` and reverses only the
  harness's own `config.toml` edits (#45, #153, #154).
- `harness:doctor` reports each resolved worktree and shared `MEMORY.md` location
  and its source, and fails on invalid or conflicting settings. Missing settings
  are reported without failing (#176, #193).
- ADR status lifecycle (`Proposed`, `Accepted`, `Rejected`, `Superseded`), an ADR
  template, and a project glossary (`docs/glossary.md`). ADR-001 and ADR-002 are
  Accepted; ADR-003 stays Proposed (#121, #141, #136).

### Changed

- All worktrees of a repository now get the same default worktree and shared
  `MEMORY.md` locations. Paths under your home directory are saved as `$HOME/...`,
  and settings saved that way no longer record `projectRoot`. Harness checkouts
  older than this change reject such settings, so update them before committing
  portable settings. Existing absolute settings keep working (#176, #193).
- `harness:update` no longer asks about valid saved locations. Use
  `--change-shared-locations` to change them (#176, #193).
- Role contracts tell agents to read these locations from project context on every
  compiled host, and to ask only when a value is missing, invalid, or conflicting
  (#176, #193).
- Global project defaults now save to `~/.config/advanced-harness/project-defaults.json`
  instead of the OpenCode config directory. The old file keeps working as a read-only
  fallback. Run `harness:setup --global`, type `migrate`, then `save` to move its values; the
  old file is never edited or deleted (#190, #191).
- QA's instructions now state that `git` and `gh` shell commands are denied for QA,
  including read-only ones, and Lead passes the Git context Operator reported
  (branch, HEAD, changed files, diff summary) when delegating to Reviewer or QA.
  QA's permissions are unchanged (#169, #195).

### Fixed

- Procedure skills with multiline descriptions now get valid YAML frontmatter on
  every host (#166, #192).
- Committed project settings no longer count as belonging to "another checkout"
  in other worktrees, and a task worktree under the configured worktree parent no
  longer fails validation (#176, #193).
- `harness:uninstall` for Claude Code and Antigravity no longer stops when you
  edited `CLAUDE.md` or `AGENTS.md` outside the harness block. It removes only the
  block and keeps your edits. An edited or missing block still stops uninstall with
  no writes (#84, #178).
- Uninstall no longer drops `CLAUDE.md` edits that a later update had recorded as
  installed content. They used to survive only in the private backup (#84, #178).

### Upgrading from v0.2.x

Check out the tag (`git fetch --tags origin && git checkout v0.3.0`), run
`npm ci`, then `npm run harness:update` for each installed project. Update
previews the new procedure skills and other changes before writing and keeps your
models and customizations. If you have global project defaults in the OpenCode
config directory, run `npm run harness:setup -- --global`, type `migrate`, then `save` to
move them.

## v0.2.3 — 2026-11-04

Patch release on the 0.2 line (#170).

### Fixed

- `harness:update` no longer stops on a rule the harness owns when the current
  policy changes its effect, such as the Operator `git fetch *` deny from v0.2.0
  and earlier on installs with per-rule receipts. The preview flags the change
  (`! effect change`), and it applies only after the final `update` confirmation.
  Rules you added or edited, rules another source still needs, and required
  denials still block. Run `harness:update` to apply (#167, #168).
- A global or project OpenCode directory where `opencode.json` and
  `opencode.jsonc` are a symlink to each other no longer requires `--config`:
  the regular file is the target and the link is kept (#167, #168).

## v0.2.2 — 2026-11-03

Patch release on the 0.2 line (#161).

### Fixed

- OpenCode installs that started from a legacy (v1) receipt can update and
  uninstall again. `harness:update` offers a legacy permission migration
  (type `migrate`) that replaces older legacy rules the current policy changes,
  such as the Operator `git fetch *` deny, and records hand edits to legacy
  permission arrays so uninstall no longer reports them as concurrent edits.
  Uninstall points to the migration when it finds stale legacy evidence.
  Run `harness:update` and type `migrate` to apply (#160, #162).

## v0.2.1 — 2026-11-03

Patch release on the 0.2 line (#149).

### Added

- Claude Code global-scope install, update, doctor and uninstall into
  `~/.claude` (read by the CLI and Claude Code Desktop) (#146, #152).

### Fixed

- `/review-pr` and `/address-pr-feedback` now include Reviewer's risk-tiered
  review rubric (tiers, lenses, summary and finding formats), copied from
  `agents/reviewer.md` when commands are installed. Lead previously could not
  see the rubric and stopped before assigning a provisional review tier.
  Run `harness:update` to apply (#156, #157).
- Operator may run `git fetch` to refresh the base before creating a worktree,
  so OpenCode bootstrap no longer stops on a denied fetch;
  `--upload-pack` (including any `--upl…` abbreviation) and, defensively,
  `-u` (`--update-head-ok` for fetch) stay denied, and
  pull/push/clone remain External's.
  Run `harness:update` to apply (#144, #151).
- `harness:doctor` accepts `--scope <global|project>` and reports invalid,
  duplicate or incomplete options instead of a generic "Verification
  inconclusive" message (#145, #150).
- OpenCode `harness:install` and `harness:update` no longer exit non-zero when
  the post-save runtime verification is inconclusive; they warn and point to
  `harness:doctor`. Definite readiness failures still exit 1 (#143, #148).

## v0.2.0 — 2026-11-01

Milestone: Security Guardrails, Model Discovery & Core Role Contracts.

### Added

- Sensitive-path and destructive Git guardrails across hosts (BH-036, #102),
  with OpenCode and Codex gap fixes and a host validation checklist (#105).
- Per-role model selection and live model discovery (BH-043): live OpenCode model
  catalog and per-host support reporting (#106), Claude Code explicit per-role
  models (#107), Antigravity per-role runtime tiers (#109) and Codex live model
  list discovery (#113).
- Lead bounded delegation triggers and a four-state status contract (BH-035, #112).
- Risk-tiered PR reviews with the 4R lens taxonomy for the Reviewer role
  (BH-033, #115).
- Harness scratch state kept in the local `.git/info/exclude` (BH-038, #111).
- Claude Code host support (BH-026, #77).
- OpenAI Codex Desktop support, with install and update gated pending strict
  per-role isolation (#78).
- GitHub issue startup for workflows (#108).
- Setup records additional required project gates such as Spotless and Detekt
  (BH-004, #90).
- Shared worktree and memory locations are defined, created and surfaced (#93).
- Sandboxed CLI smoke suite, run in CI on Ubuntu and Windows (#79).
- Architecture decision records (#100, #114), the design integration validation
  checklist (#98) and clarified evidence publication authorization (#87).
- Release process: `-dev` versions on `main`, this changelog, a release checklist,
  CI on `release/**` branches and a tag/version check on `v*` tags. Release-tag
  checkouts compare with the newest `v*` tag during `harness:update`, and
  `harness:doctor` prints the checkout version (BH-044, #117).

### Fixed

- `harnessVersion` stamped on install receipts for all hosts (#86).
- `harness:uninstall` removes Claude Code and Antigravity installs (#83).
- Antigravity: install confirmation defaults to no (#85), config conflicts are
  reported as an actionable error (#104), the merge-guard hook path is no longer
  quoted (#101) and `run_command` is enabled for External, Reviewer and QA (#99).
- `harness:install` and `harness:update` prompt for a single host (#89).
- Design server default scoped to its kind; invalid MCP URLs are re-prompted (#103).

### Upgrading from v0.1.0

Check out the tag (`git fetch --tags origin && git checkout v0.2.0`), run
`npm ci`, then `npm run harness:update` for each installed project. Update
previews prompt, permission and guardrail changes before writing and keeps your
models and customizations.

## v0.1.0 — 2026-10-27

Initial release: a host-neutral eight-role engineering workflow (Lead, Operator,
External, Researcher, Planner, Implementer, Reviewer, QA) with conversational
human approvals and receipt-backed lifecycle tooling.

### Host support

- OpenCode V2 and Google Antigravity: artifact compilation and native
  install, update and doctor.
- Claude Code, Codex and Cursor: deterministic artifact compilation only.

### Added

- Multi-host foundation: `--host` CLI, coexistence, receipts and model presets
  (BH-024, #41); cross-host skill/command and MCP config translator (BH-025, #42);
  native Google Antigravity support (BH-027, #44).
- Safe installer upgrades and permission reconciliation (BH-006, #12); effective
  runtime tools and permissions (BH-009, #15); macOS and LiteLLM portability
  (BH-011, #17); setup UX and discovery (BH-013, #19); per-agent tool availability
  (BH-019, #25).
- `harness:update` (BH-020, #26) and `harness:uninstall` (BH-021, #27).
- Interruption, resume and uncertain-operation handling (BH-010, #16); shared
  memory and bootstrap workflow (BH-012, #18).
- Workflow commands `/start-issue`, `/review-pr`, `/report-defect`,
  `/assess-debt`, `/grill-me` (BH-017, #23) and `/address-pr-feedback`
  (BH-030, #48), installed by `harness:install` (BH-032, #57).
- `SECURITY.md` and vulnerability disclosure policy (BH-039, #67).

### Fixed

- CLI argument parsing (#55), uninstall `--scope` discovery (#58) and duplicate
  permission rule handling (#68).
