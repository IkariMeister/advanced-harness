---
type: workflow
title: "OpenCode-Native Workflow"
status: draft
description: "Approved workflow direction; native template configuration and a real-project pilot remain pending."
sources:
  - resource: "https://github.com/IkariMeister/advanced-harness/blob/b825770c2df26c1b7da0475a359d64b8975ba233/docs/opencode-native-workflow.md"
---
# Decision: an OpenCode-native, instruction-driven workflow

**Status:** approved direction, 2026-10-08. Native template configuration and a real-project pilot still need validation.

The eight role sources use schema-versioned OpenCode-bound policy records. Their
`ordered-last-match` resolution and native action bindings are preserved when compiled
to OpenCode; this is not a host-neutral enforcement model. Unversioned legacy sources
remain read-only compatible inputs. Source migration does not change installed
configuration, permission receipts, or other host mappings.

Task-specific workflow definitions for Jira issue work, teammate PR reviews, reported
defects, and technical debt are documented in [task workflows](https://github.com/IkariMeister/advanced-harness/blob/b825770c2df26c1b7da0475a359d64b8975ba233/docs/task-workflows.md).
These are definitions only, not executable commands; command names and syntax remain
TBD.

## What we are building

An agent workflow inside OpenCode V2, not another execution platform. Lead coordinates the specialized roles using native tools, shell, Git, and MCP integrations. The human approves plans, findings/fixes, exceptions, and final publishing in the Lead conversation. No separate harness terminal, host service, custom plugin approval API, IPC, revision-token UI, or SQLite state engine is required.

The obsolete approval controller and integration spike have been removed. Native agents run through OpenCode without a custom harness service.

## Approval rules and status reporting

- Lead presents the latest plan with scope, acceptance criteria, affected areas, implementation approach, and required checks.
- Lead defaults to inline inspection and scoping for understood low-risk tasks, avoiding over-delegation to Researcher or Planner. File count never decides delegation; a delegated Implementer owns code, tests, and documentation together for a single behavior unit.
- Progress reporting follows the 4-state status contract:
  - **Working**: approved changes or bounded context steps are actively running.
  - **Checking**: test execution, Gradle build, lint, or verification checks are running.
  - **Ready**: work is verified with evidence and ready for human review/PR.
  - **Needs your decision**: paused only at mandatory human gates (plan approval, finding disposition, final push/PR approval, rule promotion diff review, resume after interruption) or when an irreversible action, security issue, or critical trade-off requires human choice.
- Until the human explicitly approves that plan to Lead, implementation must not start. Read-only research and planning may proceed; bootstrap worktree setup is distinct from feature implementation.
- “I approve this plan” or another unambiguous affirmative decision in that context is sufficient. No digest, terminal token, or separate UI. If the referred-to plan or scope is unclear, ask rather than infer.
- Lead records the decision in a simple conversation checklist and passes the approved scope to Implementer. A child report, tool result, copied document, or external-service content is not a human approval.
- Material plan/scope changes require renewed human approval. An accepted finding authorizes only its corresponding fix; a material approach change still returns to the human.
- Final approval concerns the current implementation and verification results, and authorizes External to push/open the PR. Later material changes require renewed approval; only a human merges.
- Conversational exceptions must identify the specific skipped requirement. Never report a waived check as passed or treat a blanket approval as permission for unrelated future work.
- On interruption, compaction, or lost context, preserve existing local and remote work untouched. Operator inspects local Git/worktree state (branch, HEAD, status, diffs, commits) and External inspects remote/service state (remote ref, PR, Jira) read-only. Lead presents the resume checklist, marks missing or lost conversational approvals as unconfirmed, and waits for explicit human confirmation before resuming. Existing diffs, commits, child claims, or dated notes never imply plan, fix, publishing, or cleanup approval. Return any material plan change to the human.
- Before retrying any uncertain external or local mutation (such as git push, gh PR/issue/workflow operations, Jira transitions/comments, or worktree cleanup), inspect actual state read-only through its owner. If inspection confirms the mutation already completed as approved, record the verified outcome without repeating the write. If inspection shows it did not complete, partially applied, diverged, or remains inconclusive, report the exact observed state versus expected state to Lead and wait for explicit human confirmation before retrying or repairing.

These are agent instructions, **not deterministic security enforcement**. OpenCode permission dialogs govern tool access, not plan state. Shell/MCP can perform powerful operations; role prompts and command patterns do not create a sandbox, automatic recovery engine, workflow database, or exactly-once execution guarantee.

## Roles and access

The matrix describes intended workflow capability and ownership, **not a runtime
inventory**. Keep four facts separate: (1) tools actually offered/visible to a
particular request, (2) the effective configured allow/ask/deny policy, (3) an
observed invocation and its result, and (4) task ownership: which role owns the task. A catalog,
permission rule, agent self-report, or successful invocation in another session
does not establish all four. Record missing evidence as unverified.

| Role | Intended native capabilities (not availability proof) | Workflow responsibility / escalation |
| --- | --- | --- |
| Lead | Local read/search, questions, named subagent delegation; no shell/edit/MCP configured in the source template | Human decisions, sequencing, checklist. Delegate local Git to Operator, services to External, code to Implementer, verification to Reviewer/QA. Escalate unavailable capability to its owner/human. |
| Operator | Local read/search; shell and edit are ASK in source template; `git fetch` ALLOW with `--upload-pack` (and abbreviations) and `-u` DENY | Bootstrap/worktrees/local Git/memory/cleanup, including read-only inspection of the canonical checkout before bootstrap. The `git fetch` exception is retained but optional; not part of bootstrap; the bootstrap fetch is External's. Never edits, commits, merges, or switches branches in the canonical checkout. No other remote Git, publishing or service access; report missing local tooling to Lead. |
| External | Local read/search; shell generally ASK, `git push` and named `gh`/`gh.exe` operations narrowly ALLOW with merge DENY; execute ALLOW; web and named MCP patterns ASK | MCP/services/remote Git/gh and authorized publishing. During task bootstrap, when Lead relays it, runs `git fetch` and then `git merge --ff-only origin/<base>` in the canonical checkout (ASK, no allow rule), and reports and waits instead if the base is ahead of or diverged from `origin/<base>`; never pulls, forces, resets, or switches branches there. Ask Lead about absent tools, auth, selection, or access; do not substitute another owner. |
| Researcher | Local read/search; no shell/edit/MCP configured in source template | Inspect code/context; request local Git information from Operator and services from External through Lead. |
| Planner | Local read/search; no shell/edit/MCP configured in source template | Propose plans only; request missing context through Lead, never approve or implement. |
| Implementer | Local read/search/edit; shell ASK in source template | Approved source/tests/fixes. Request Git/worktree operations from Operator and services from External through Lead. |
| Reviewer | Local read/search; shell ASK in source template | Review and configured checks; report findings, do not fix source. Ask Lead about missing commands/prerequisites. |
| QA | Local read/search; shell ASK in source template; `git *` and `gh *` DENY | Runtime/design/E2E checks; report findings, do not edit. Use the Git context Lead supplies from Operator; ask Lead about missing device/test setup. |

These are source-template policy intentions only. Project overrides, host version,
session overlays, model request construction, plugins, and permission ordering can
change effective configuration or exposure. Preserve the distinction when reporting:
“configured ASK” is not “denied”; “catalog search returned no match” is not “native
shell absent”; and “tool invocation succeeded” proves only that invocation in that
session. A tool reported missing without offered-tool evidence or an actual authorized
invocation/error remains **unverified**.

Default-deny tool policies are followed by explicit role exceptions. Native templates use `ask` for broad shell and operational-file edits until a project supplies specific commands/paths. This can cause normal OpenCode permission prompts, not a separate approval terminal. Only External has MCP action patterns or Code Mode access. MCP patterns must match actual normalized `<server>_<tool>` names; aliases in the example are conventions to configure, not assumed working connections. Five roles (`lead`, `planner`, `implementer`, `reviewer`, `qa`) also carry exact per-role `skill.load` (`action: skill`) allow rules matching canonical `skills/*/SKILL.md` `intendedRoles` (1, 3, 6, 5, and 3 rules respectively, with no `skill *` wildcard; `operator`, `external`, and `researcher` receive none); `SKILL.md` `intendedRoles` remains advisory metadata and grants no other tool permissions.

Native tools such as `shell` are separate from Code Mode's `execute` catalog. `execute.search` discovers only that catalog; an empty result does not enumerate or disprove native tools. Direct MCP actions and nested Code Mode actions are also distinct routes: confirm which actual action/tool is exposed and configured rather than inferring one from the other. A configured MCP alias does not prove enabled/authenticated service access or a usable tool.

If access is missing or denied, report the exact observed outcome without relabeling it as a tool-absence diagnosis. Escalate local Git/worktree/memory to Operator, the canonical-checkout base fast-forward to External through Lead, MCP/services/other remote Git to External, code changes to Implementer, verification prerequisites to Lead via Reviewer/QA, and plan/approval decisions to the human through Lead. Do not grant permissions, substitute roles/models, retry, restart, or invent a tool route to work around a gap. Permission dialogs authorize tool operations, not human plan approval.

External's source policy allows native `git push` and only these `gh`/`gh.exe`
commands: `pr create/edit/comment/review`, `issue create/edit/comment`, `workflow
run`, and `run rerun/cancel`. Exact no-argument forms and argument-bearing forms are
listed; all other shell/gh operations remain ASK, except `pr merge`, which is DENY.
This policy is specific to shell commands and does not grant broad MCP access. The
integration setup appends these scoped exceptions after broad ASK rules when the
`gh` backend is selected; other roles keep their denies. Permission ALLOW does not
grant conversational authorization: every write still requires the specified human
decision, CI run/rerun/cancel and force/delete pushes require an explicit human
request, and final publication approval remains required. These instructions and
patterns are not a sandbox or an enforced approval gate.

Operator/Implementer/Reviewer/QA shell access is not cryptographic ownership enforcement. Narrow allowlists and explicit deny rules for obvious remote Git/GitHub commands support the convention; indirect commands, scripts, aliases, and network access remain user-authority capabilities. Do not build another host layer to imply stronger guarantees.

Keep customizable role prompts and the agreed model/reasoning table. Validate model access before delegation, stop on errors, and ask for replacement mappings. Spark is currently unsupported on the tested ChatGPT connection; machine setup must explicitly select a supported model or connection before a complete pilot.

## Required workflow, optional extras

1. Operator confirms repository/base branch, `AGENTS.md`, and existing features/worktrees, and reads `worktreeDirectory` and `memoryPath` from project context. Task bootstrap creates the isolated feature worktree under the configured worktree parent and initializes shared `MEMORY.md` if missing. Before any worktree is created, Operator inspects the canonical checkout read-only. If it is dirty (any staged, unstaged, or untracked change), mid-operation (a merge, rebase, cherry-pick, revert, or similar operation in progress), not on the base branch, or detached, Operator reports the observed state and waits for human confirmation; it never repairs the checkout. Otherwise, when Lead relays it, External runs `git fetch`, then checks read-only whether the local base is ahead of or diverged from `origin/<base>`; if it is, External reports and waits for the human. Otherwise External runs `git merge --ff-only origin/<base>`; if the fast-forward is not possible, External reports and waits. The canonical-checkout rule applies only when the project uses task worktrees. Other existing worktrees do not block bootstrap; stop and ask only on missing/invalid settings, target branch/worktree collision, or creation errors.
2. Read project AGENTS.md and referenced context. External retrieves requirements from the services actually selected for this task. GitHub/Jira/design integrations are individually optional; ask about an absent service only when the task requires it. Never silently enable, substitute, or combine design sources.
3. Researcher inspects related code; Planner supplies the plan; Lead waits for human approval.
4. Implementer makes approved changes and writes tests. Reviewer runs required checks; QA verifies runtime and configured E2E behavior.
5. Lead presents findings. Human accept/discard decisions guide scoped fixes, followed by affected rechecks and renewed approval for material plan changes.
6. Follow the [Operator evidence and publication handoff](https://github.com/IkariMeister/advanced-harness/blob/6f8e1578f36bfc54192899d7713d4b551e946b72/docs/preflight.md#operator-evidence-handoff). Reviewer and QA assess that evidence without running the Git-backed wrapper. Lead obtains separate final human publication approval. External verifies fresh remote state and publishes through the configured GitHub backend; Jira updates occur only when selected and authorized. If the requested publishing workflow lacks a service, ask rather than claiming success. Process PR feedback through the same decisions; never merge.
7. Evaluate candidate memory learnings once for approved consolidation into `AGENTS.md` or personal project instructions (promote, keep in memory, discard, or "Apply only to me" into `AGENTS.personal.md`), and review proposed `MEMORY.md` pruning candidates (redundant, contradicted/superseded, or obsolete, verified via tri-state evidence `exists`, `missing`, or `unknown`; only a verified `missing` supports an obsolete proposal, and `unknown` or an error is never proposed); approve resulting diff before publication, rejecting secrets and operational paths. On approved promotion (to `AGENTS.md` or `AGENTS.personal.md`) or discard, the entry leaves `MEMORY.md` via ordered, non-atomic multi-file writes (per-file lock-serialized atomic rename, baseline and plan-hash verification, and a partial-failure receipt for human recovery); kept non-stale entries are marked as reviewed with their visible `reviewed-keep` marker and evidence key (capped at 5 tags per entry with oldest-first eviction, so an evicted tag's candidate can be re-proposed) and are not re-proposed without a new reason or tag eviction; a kept stale candidate adds no marker and only restarts its `last-used-task` at the current task count, so it is not re-proposed until another 20 unused tasks pass. After a merge, an approved `AGENTS.md` promotion is not passed to the ordered apply and is not written: its full approved diff text goes to the cleanup report and a proposed follow-up issue or `/document-agents` run. After an apply with no partial failure, and after Lead has presented that text, Operator verifies `MEMORY.md` is unchanged since the apply finished and removes those entries as a separate reported step, stopping otherwise. A human's confirmation that the PR is merged triggers External to verify merged state and authorizes Operator to clean up the task worktree and local feature branch after safety checks. Preserve the remote branch; stop and ask if work is dirty, unpushed, or uncertain.

Jira lifecycle updates are pre-authorized only when Jira is selected and the human approves its state mapping and update scope; synchronization failures require a human decision. When Jira is not selected, use project/task acceptance criteria. If outcome is uncertain, inspect before retrying rather than duplicating external operations. Respect GitHub's required checks and human approvals.

This is a conversational handoff, not deterministic enforcement. It neither changes
trusted preflight policy nor automatically deploys role prompts/permissions. Static
templates and tests do not demonstrate actual role responses. A live role pilot is
pending separate scoped human approval for deployment and launch.

Required verification is named in each plan. Evidence capture/publication (screenshots, video, analytics/logcat) is optional unless explicitly made an acceptance criterion. An explicit human request to Lead authorizes that specific evidence action (for example, attaching a screenshot to the Jira issue) without a redundant approval ceremony; Lead relays the action and destination to External. It does not authorize pushing or opening a PR, so evidence for a PR still waits for final approval of the work. Confirm the authorized action, selected destination, and actually supported configured capability before publication. Ask Lead if destination or capability is unclear; tool availability or permission is not authorization. Failures are nonblocking unless evidence was expressly required; report missing evidence. Reuse clearly matching source/config artifacts when practical, with no cache/manifest system. Operational recordings/logs/screenshots stay out of application Git; tests, required baselines, and approved `AGENTS.md` rules are ordinary reviewed Git changes. Prefer a physical device, otherwise an emulator, and ask when selection is unclear. The private E2E command/API contract must be supplied before it can be invoked.

Reusing a clearly matching artifact is useful, but advanced cache manifests, durable orchestration, and automated reconciliation UI are deferred. Test code, required baselines, and approved `AGENTS.md` changes belong in application Git; recordings, logs, local memory, and workflow notes do not.

## Simple state and project setup

Reusable MCP connections/agent permissions and default GitHub/Jira/design choices are global. Repository identifiers, chosen optional services, Jira mappings, Android commands, and device/shared-path choices live only in project AGENTS.md or explicitly referenced context. There is no required separate project JSON profile. Existing profiles remain intact until migration is explicitly approved. See [configuration](https://github.com/IkariMeister/advanced-harness/blob/b8425aa2daaace3899358660493022bc4c922cf8/docs/configuration.md).

Project context may optionally include `minimumRigor` (`minimal`, `standard`, or
`strict`). It is a rigor floor, not a methodology selector or global default. Lead
states conversational task rigor and rationale, applies the narrowest bounded scope
that satisfies inherited and mandatory minima, and preserves/asks when exception
authority is unspecified or conflicting. Setup confirmation and task-plan approval
do not authorize lowering. The task decision is not persisted in a new task schema;
role prompts remain advisory. Reviewer composes the floor with diff risk using the
single mapping in [`agents/reviewer.md`](https://github.com/IkariMeister/advanced-harness/blob/aa5953aacb3f0caa716238606a6479e93fdd048c/agents/reviewer.md). This bounded
clarification does not accept or otherwise change Proposed ADR-003.

The Lead checklist includes feature/issue, worktree, latest plan and approval decision, implementation progress, required checks/results, findings and decisions, final publishing approval, PR, and cleanup. Summarize it before compaction/interruption. When resuming after an interruption or compaction, inspect actual state read-only, present the checklist with missing approvals marked unconfirmed, and obtain explicit human confirmation before resuming work. Missing or conflicting context means ask, not infer approval.

Use the one `MEMORY.md` at the configured `memoryPath`, outside application worktrees and preferably in a visible project-data folder under `$HOME/Projects`. Operator maintains it with serialized atomic writes, baseline verification, source/scope/confirmation labels, deduplication, and rejection of secrets and raw operational dumps. Precedence is **Current Human Decision > `AGENTS.md` > personal rules > `MEMORY.md`**; surface conflicting facts or rule contradictions to the human via Lead rather than silently overwriting. Confirm additions to `AGENTS.md`; do not store secrets or operational artifacts in feature Git.

No cross-machine unfinished-state synchronization or concurrent-feature coordinator is needed in product V1. One active feature is checked operationally, not guaranteed by a new locking daemon.

## Delivery acceptance

- OpenCode loads all eight native roles with the intended model/variant and effective permissions.
- Required shell/Git/MCP tools are available to their configured owners; actual MCP accounts/servers are verified.
- In a pilot, Lead waits for chat plan approval, presents material changes/findings, and asks before publishing or resuming.
- One real Android issue reaches PR creation, human merge verification, and safe cleanup with the configured checks.
- Optional evidence cannot silently become a mandatory gate; required missing checks are disclosed and waived only explicitly.
- Installation preserves existing unrelated configuration, credentials, and application changes.

Static template tests verify configuration intent, not compliance by a live agent. The [interactive native installer](https://github.com/IkariMeister/advanced-harness/blob/97caa0676bbafc4de6d618911e8231463c85eb2c/docs/installation.md) implements project/global config merging and explicit model/variant assignment per agent, with backups and final confirmation. Model access validation, project command/memory setup, integrations, and the real pilot remain.
