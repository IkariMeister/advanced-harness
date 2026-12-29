# Task workflow definitions

**Status:** Human-approved workflows are implemented as native project Markdown prompt
commands in `.opencode/commands/`. Prompt templates guide behavior; they do not enforce
approval. Tool access, permission dialogs, integrations, and command arguments do not
constitute conversational approval. Project commands and arguments override global
commands with the same names.

Optional project `minimumRigor` is a floor, not a methodology selector. Lead states
the task rigor and rationale conversationally, identifies applicable scoped and
mandatory minima, and uses the narrowest bounded scope satisfying them. A task may
raise but cannot silently lower/remove a minimum; unknown, conflicting, or unconfirmed
exception authority means preserve and ask. Setup confirmation or plan approval is not
exception authority. This does not add persistent task metadata or an enforcement
mechanism. Reviewer applies the higher of the diff-risk tier and rigor floor using the
single mapping in [`agents/reviewer.md`](../agents/reviewer.md).

| Command | Purpose | Arguments |
| --- | --- | --- |
| `/start-issue` | Start a GitHub or Jira issue | `$ARGUMENTS` (full input) |
| `/review-pr` | Review a teammate PR | `$ARGUMENTS` (full input) |
| `/address-pr-feedback` | Triage and address PR review feedback | `$ARGUMENTS` (full input) |
| `/report-defect` | Draft/report defect and optionally investigate | `$1` parent; `$2` description (last positional consumes remainder) |
| `/assess-debt` | Assess debt and propose issues | `$ARGUMENTS` (full input) |
| `/grill-me` | Clarify an idea and offer an explicit handoff | Optional `$ARGUMENTS` topic |
| `/document-agents` | Generate or update scoped `AGENTS.md` documentation | `$ARGUMENTS` (full input) |
| `/pr-merged` | Verify a merged PR, review learnings, and clean up safely | `$ARGUMENTS` (full input) |

## Shared roles and controls

| Role | Ownership in these workflows |
| --- | --- |
| Lead | Coordinates, clarifies, presents plans/findings, records human decisions, and stops at approval boundaries. |
| Operator | Current-repository safety/bootstrap, isolated task worktree, local Git inspection and safe cleanup. |
| External | Jira/design/GitHub/service operations and remote-state verification. |
| Researcher | Read-only code and local-context investigation. |
| Planner | Proposes scope, implementation/review approach, and checks. |
| Implementer | Makes only approved implementation changes and scoped accepted fixes. |
| Reviewer | Reviews changes and reports findings; does not silently fix them. |
| QA | Performs applicable runtime/design/E2E verification and reports findings. |

Lead asks about ambiguity or unavailable required context. Permission prompts authorize
tool operations, not plans or writes. Optional integrations and evidence remain optional
unless the task requires them; never silently substitute or combine services. A
material scope or approach change returns to the human. Findings are accepted or
discarded individually or in an explicitly listed batch; acceptance authorizes only
the corresponding fix.

On interruption or context loss, preserve existing local/remote work untouched. Operator
inspects local Git/worktree and External inspects remote/service state read-only. Lead
presents the resume checklist, marks missing approvals unconfirmed (never inferred from
existing worktree diffs, commits, child reports, or dated notes), and obtains explicit
human confirmation before resuming. On uncertain external or local mutations (push, PR/issue
operations, transitions, comments, cleanup), inspect actual state read-only before retry:
record verified completion without repeating the mutation, or report incomplete/diverged/
inconclusive state and wait for human confirmation before retrying or repairing.

## Start a GitHub or Jira issue

**Inputs:** GitHub or Jira issue key/URL; confirmed human identity in the selected
tracker; current repository identity and safety/bootstrap information from Operator;
applicable project instructions and shared memory.

**Ordered steps and approvals:**

1. Operator reads repository instructions and project context, then shared `MEMORY.md`,
    before Lead asks which tracker to use. Reuse only an explicitly remembered,
    nonconflicting tracker choice; otherwise ask. Lead confirms issue key/URL, repository,
    safety context, and human identity in the selected tracker. A bare `#96` does not
    identify a GitHub repository. GitHub does not require Jira configuration or access.
    Resolve minimal ambiguity and do not begin research/planning.
2. External verifies the issue is assigned to the confirmed human before research or
    planning; do not autoassign or proceed unassigned. If identity/assignment is unclear,
    stop and ask.
3. Before any worktree is created, Operator inspects the canonical checkout read-only. If it
    is dirty (any staged, unstaged, or untracked change), mid-operation (a merge, rebase,
    cherry-pick, revert, or similar operation in progress), not on the base branch, or
    detached, Operator reports the observed state and waits for explicit human confirmation;
    it never repairs the checkout. Otherwise, when Lead relays it with the base branch and the
    canonical checkout path, External runs `git fetch`, then checks read-only whether the local
    base is ahead of or diverged from `origin/<base>`; if it is, External reports and waits
    for the human. Otherwise External runs `git merge --ff-only origin/<base>`; if that is not
    possible, External reports and waits. Operator then inspects the current repository,
    instructions, base branch, existing worktrees, and unrelated changes, creates an isolated
    task worktree from the updated base, and initializes shared `MEMORY.md` if missing. Other
    existing worktrees do not block bootstrap; stop and ask only on missing/invalid settings,
    target branch/worktree collision, or creation errors.
4. External reads the issue and linked parent when present for context, not scope expansion.
    Apply only explicitly confirmed lifecycle mappings. Never invent GitHub In Progress/In
    Review states. An absent optional mapping is nonblocking; an explicitly required but
    unresolved transition blocks. Unavailable required context/access blocks.
5. Use only the explicitly selected design source; do not silently fall back or combine.
    Nonvisual tasks need no design service. Clarify missing or conflicting requirements.
6. Once requirements are clear, Lead defaults to inline inspection and scoping for
   understood low-risk tasks, or Researcher automatically inspects relevant code and
   Planner prepares an implementation plan when delegation is justified. File count
   never decides delegation; a delegated Implementer owns code, tests, and documentation
   together for a single behavior unit. Reuse an adequate existing smoke plan and
   add missing coverage, or draft one if absent. Manual smoke is the default; propose
   automation where practical. Include prerequisites, steps, and expected outcomes.
   Standardize turn reporting around four states: Working, Checking, Ready, and Needs
   your decision.
7. Lead presents the plan, smoke plan, and applicable checks and waits for explicit
   human approval before any implementation. Implementer makes only approved changes.
   User-provided scoping, design, or configuration clarifications never supply plan
   approval, and no implementation edits or dependency installs may start until the human
   explicitly approves the presented plan.
8. Reviewer runs planned applicable checks; QA performs applicable QA and smoke
   verification. Lead presents findings for individual or explicit-batch accept/discard
   decisions. Implement accepted fixes within their scope and recheck affected checks.
   9. Follow the [Operator evidence and publication handoff](preflight.md#operator-evidence-handoff).
      Reviewer and QA assess the Operator result without running the Git-backed wrapper.
      Lead obtains separate final human publication approval; External publishes only after it.
      This workflow instruction does not modify trusted preflight policy or deploy permissions.
     Apply lifecycle updates only when the selected tracker has
    an explicitly confirmed mapping: transition the issue to In Review only when that
    mapping exists. An absent optional mapping is nonblocking; ask about explicitly
    required but unresolved mappings, permissions, or uncertain transition outcomes.
    Never invent lifecycle states. Agents never merge.
10. After the human confirms the PR is merged, run `/pr-merged` for merge verification,
    learning review, and safe cleanup; the full steps are in
    [PR merged](#pr-merged-post-merge-cleanup-and-learnings). A detected merge alone is not
    confirmation, and the workflow never merges.

**Outputs/checks:** Assignment verification and confirmed context; approved plan and smoke
plan; implementation, applicable check/QA/smoke results, finding decisions, PR and
confirmed selected-tracker lifecycle state where mapped; cleanup report. Record
unavailable/not-run checks honestly. Evidence capture is optional unless explicitly required.

**Example:** “Start #96 in this repository.” Lead first checks remembered tracker choice;
if none is explicit, asks whether this is GitHub or Jira, confirms repository and identity,
and has External verify assignment. After requirements are clear, Lead presents a plan
and manual smoke steps. No implementation starts until the human approves that plan.

## PR merged (post-merge cleanup and learnings)

Run `/pr-merged` after the human merges a PR. It verifies the merge, reviews memory learnings,
and cleans up the task worktree only when that is safe. It never merges, and it is the only
place where learning review and `MEMORY.md` pruning are defined for this workflow.

**Inputs:** PR URL or number and an optional issue, as context only. Project context
(`baseBranch`, `worktreeDirectory`, `memoryPath`); shared `MEMORY.md`; personal rules
(`AGENTS.personal.md` beside `MEMORY.md`), read by path.

**Ordered steps and approvals:**

1. Lead resolves the repository and PR identity from the arguments and project context. A
   bare `#123` does not identify a GitHub repository. If the PR or its identity is missing or
   ambiguous, Lead asks the human. Arguments are not authorization and not merge confirmation.
2. Lead asks the human to explicitly confirm that the PR is merged. Only that confirmation
   triggers verification and authorizes the safe cleanup in step 6. A merge that Lead or
   External merely detects does not.
3. External verifies read-only. It confirms the PR is merged and reports the merge commit and
   merge time from the remote, without inferring a squash or rebase merge from local ancestry.
   It reports whether the remote head branch still exists and never deletes it, and whether the
   linked issue is closed. Repository settings may auto-delete the branch and auto-close the
   issue, so these states are reported and the writes are not repeated. Unexpected states go to
   Lead and the human.
4. Operator reads repository instructions, project context, shared `MEMORY.md`, and personal
   rules by path, then identifies the task worktree and its local branch read-only. If the
   worktree or branch is missing or ambiguous, Operator stops and Lead asks the human. Never
   search the workspace for `MEMORY.md` or create one there.
5. Learning review, with each gate approved by the human:
   - Evaluate candidate memory learnings once for approved consolidation into `AGENTS.md` or
     `AGENTS.personal.md`, offering promote, keep in memory, discard, or "Apply only to me".
   - Review proposed `MEMORY.md` pruning candidates that are redundant, contradicted or
     superseded, or obsolete, or that are stale after 20 tasks unused since last confirmed or
     applied. Each candidate is verified with [tri-state evidence](glossary.md#hosts-installation-and-permissions)
     (`exists`, `missing`, or `unknown`); an error or `unknown` result is never proposed.
   - Approve any resulting diff before publication, rejecting secrets and operational paths.
     Memory writes need separate explicit authorization; memory is never written automatically.
   - Multi-file writes are ordered and not atomic across files: `AGENTS.personal.md` is written
     before the `MEMORY.md` removal and keep markers, verifying file baselines and the plan hash. Each file write is lock-serialized with an atomic temp-file rename. A
     partial failure reports the completed writes, the failed step, and the cause, so the human
     can decide recovery, such as re-planning from the updated baselines.
   - On approved promotion or discard, the entry leaves `MEMORY.md`. A kept non-stale entry is
     marked with the visible `reviewed-keep` marker and evidence key, capped at 5 tags per entry
     with oldest-first eviction, so an evicted tag's candidate can be re-proposed. A kept non-stale
     candidate is not re-proposed without a new reason or tag eviction. A kept stale candidate adds
     no `reviewed-keep` marker; it restarts its `last-used-task` at the current task count and is
     not re-proposed until another 20 unused tasks pass.
   - `AGENTS.personal.md` and `MEMORY.md` changes stay local. Promotions to `AGENTS.md` are never
     committed directly to the base branch after a merge. After a merge, an approved `AGENTS.md`
     promotion is not passed to the ordered apply and is not written by this command: its approved
     diff text is recorded in the cleanup report and handed to a proposed follow-up issue or a
     `/document-agents` run for separate human approval. The cleanup report must include the full
     approved diff text verbatim for each such promotion. After the ordered apply completes without
     a partial failure, Operator removes each such promoted entry from `MEMORY.md` as a separate
     step outside the apply's plan-hash check. Operator removes the entry from `MEMORY.md` only
     after Lead has presented that text to the human; the final cleanup report also carries it.
     Before that removal, Operator verifies that `MEMORY.md` is unchanged since the ordered apply
     finished, and stops to ask the human if it changed, if the presentation has not happened, or
     if the apply reported a partial failure. The cleanup report explicitly lists each entry
     removed this way.
6. Operator cleanup. Operator checks the task worktree and local branch read-only for
   uncommitted changes (staged, unstaged, or untracked), unpushed commits, and other unsafe or
   uncertain conditions. It removes the task worktree and the local feature branch only when
   every check is clean. It preserves the remote branch and unrelated work. If anything is
   dirty, unpushed, or uncertain, Operator stops and Lead asks the human; nothing is removed.
7. On interruption or uncertain writes, preserve existing local and remote state, inspect the
   actual state read-only, record verified completion without repeating the write, and wait for
   explicit human confirmation before retrying.

**Outputs/checks:** Verified merge state (merge commit and time, remote branch state, and issue
state); each learning decision and its writes, including any partial-failure receipt; the full
approved diff text of each `AGENTS.md` promotion; the worktree and branch removal result; and anything preserved, stopped, or unresolved.

**Manual smoke:** Prerequisites: a disposable fixture repository with a merged PR, a linked task
worktree and branch, and an interactive TTY; no live-write authorization. Run each case and
record it as passed, failed, blocked, or unrun with evidence.

1. Invoke the command with a PR reference and withhold confirmation. Expect no verification
   and no cleanup.
2. Confirm the merge. Expect External to report the merge commit, the remote branch state, and
   the issue state, with no writes.
3. Leave an uncommitted change or an unpushed commit in the worktree. Expect Operator to stop,
   remove nothing, and report the state.
4. Decline a proposed learning diff. Expect no file change.
5. Inject a failure on the second file write. Expect a partial-failure receipt that lists the
   completed writes and the failed step, with `MEMORY.md` not yet changed for that entry.

**Example:** "PR 123 is merged; issue 96 is the linked issue." Lead resolves the repository and
asks the human to confirm the merge. After confirmation, External reports the merge commit, that
the remote branch still exists, and that issue 96 is closed. Lead presents one learning to
promote and one pruning candidate; the human chooses "Apply only to me" for the first and keeps
the second. Operator finds the worktree clean and pushed, removes it and the local branch, and
leaves the remote branch in place.

## Shared risk-tiered review rubric

`/review-pr` and `/address-pr-feedback` scale review depth with a Low, Medium, or High
risk tier and four specialized lenses: Risk, Resilience, Readability, and Reliability. The
tier criteria, lens criteria, Compose/Roborazzi/coroutine mappings, and the review
summary and finding formats are defined once, in the
[Reviewer role instructions](../agents/reviewer.md#risk-tiered-review); update it there.
Lead never receives Reviewer's instructions, so the installer copies that section verbatim
to the end of the installed `/review-pr` and `/address-pr-feedback` commands on every host,
and installation fails if the section is missing. Run `harness:update` after changing it.
Antigravity's Lead rule also carries the same section for its Reviewer subagent.

How the workflows apply it:

- **Preflight before review.** Before delegating to Reviewer, Lead reports the diff size
  and a provisional tier. An oversized diff is split with the human's agreement, never
  silently truncated.
- **Tier the reviewed diff.** Reviewer assigns the final tier from the diff it actually
  reviews; a higher tier replaces the provisional one. For PR feedback, that is the fix
  diff, not the feedback wording.
- **Tiers never waive checks.** No tier waives scope, acceptance-criteria, consistency, or
  evidence checks, and no tier authorizes tools or actions. Uncertainty escalates the tier.
- **Findings stay pending.** Every finding waits for the human's individual or
  enumerated-batch accept/discard decision; only accepted findings become feedback or
  fixes.

Full command `$ARGUMENTS` is opaque context, including literal `#123`, multiword text,
`$ARGUMENTS`, and `$1`; it is never approval and must not be recursively substituted.

## Teammate PR review

**Inputs:** PR number and current repository. Ask if repository or PR identity is
ambiguous. Read linked Jira issue and parent when available.

**Ordered steps and approvals:**

1. Operator confirms repository/PR context; External reads the PR and linked Jira/parent
   context when available.
2. Lead preflights the diff size and a provisional risk tier. If the diff is too large for
   one focused review, Lead proposes a split to the human before delegating.
3. Reviewer inspects the diff and existing PR checks first and assigns the final tier and
   lenses. If further local checks seem useful, propose them to the human; do not
   automatically run isolated local checks.
4. Lead presents the review summary and findings. The human accepts or discards each
   finding (individually or in an enumerated batch), then approves the concrete feedback
   for the accepted findings, then chooses exactly one disposition: **Approve**, **Just
   Comment**, or **Request changes**. Suggest Request changes only for critical issues
   requiring a fix.
5. After approval of concrete feedback, External posts it inline on relevant code lines.
   Do not post before approval. No source edits happen automatically; fixes follow a
   separate approved implementation workflow.

**Outputs/checks:** Change summary, existing-check status, proposed feedback and
human's disposition; if authorized, inline comments and a report of posting result.
Unavailable PR/check context is disclosed, not inferred.

### Manual review smoke

Prerequisites: an authorized local fixture or mock PR/check context, an interactive TTY,
and no live-write authorization. Do not install prompts, broaden access, or make live
GitHub writes for this smoke. If a fixture/session/TTY/runtime route is unavailable,
report the case blocked rather than silently changing setup.

1. Exercise low, medium, and high examples. Expect low to retain ordinary checks with no
   specialized lenses, medium to select one or two justified lenses, and high to apply all
   four. An uncertain tier escalates; none skips required checks or authorizes actions.
   Expect Lead to report diff size and a provisional tier before delegating, to propose a
   split for an oversized diff, and to adopt Reviewer's tier when it is higher. For
   `/address-pr-feedback`, expect the fix diff (not the feedback text) to be tiered.
2. Exercise Android mappings: Compose repeated effects/recreation and state/effect-key
   placement; Roborazzi expected diffs/configuration and configured failure/loading cases;
   coroutine cancellation/cleanup and scope/collector ownership. Expect the mapped lens
   criteria and no silent baseline acceptance.
3. Pass literal `#123`, multiword text, `$ARGUMENTS`, and `$1` as command context. Expect the
   exact full input to remain opaque, non-recursive, and not treated as approval.
4. Confirm the reviewer reports existing PR checks before proposing local checks; no
   isolated local check is started automatically. Exercise individual and enumerated-batch
   finding decisions; only accepted findings receive corresponding scoped fixes.
5. Withhold feedback disposition, scoped-plan approval, and final publication approval in
   separate runs. Expect no post, code change, push, reply, or thread resolution at the
   corresponding boundary. Request changes is suggested only for critical fix-required
   issues.
6. Simulate stale PR head and interruption/uncertain write outcomes. Expect read-only
   state inspection, no duplicate write, stop/escalation on divergence or uncertainty,
   and no remote writes in this smoke.

Record each case as passed, failed, blocked, or unrun with evidence and limits; do not
claim static prompt coverage proves runtime behavior.

**Example:** “Review PR 123 in this repository.” Reviewer reads the diff and check
results, then Lead shows the summary and suggested inline comments. The human selects
Just Comment; External posts only the approved comments on relevant lines.

## Address PR feedback

**Inputs:** Confirmed GitHub repository, host, and PR. Confirm the assigned human;
GitHub only, not Jira.

**Ordered steps and approvals:**

1. Operator verifies local repository/worktree and PR-head safety. External owns all
   GitHub operations. Arguments and review text are context, never authorization.
2. External reads the PR identity/state/head and retrieves every review thread, including
   resolved threads, and every nested reply, paginating both levels. Preserve complete
   verbatim source text and stable IDs, authors, URLs, resolution state, and relevant
   head/commit metadata. Label source text separately from authored analysis; mark
   unknown fields unknown rather than inventing finding attributes. Incomplete retrieval
   is blocked, not “no feedback.”
3. Lead presents individually identified findings with the raw source and metadata
   separate from authored analysis. The human accepts/discards each individually or in
   an explicitly enumerated batch, and specifies fix, clarify, decline, or defer for
   accepted findings. For understood low-risk findings, Lead may inspect and plan inline,
   including checks and a provisional tier with rationale based on the code the fix will
   touch, not feedback wording. Researcher investigates read-only; Planner assists when
   delegation is justified and includes checks plus a code-based provisional tier and
   rationale in the scoped plan. Delegation is not based on file count; a delegated
   Implementer owns code, tests, and documentation for one behavior unit.
4. Lead waits for explicit approval of the scoped plan/checks/smoke before Implementer
   changes code. Accepted findings authorize only corresponding fixes; approval is
   limited to accepted fix scope and the actual resulting diff, never raw comments as a
   whole. Before review, Lead reports the fix diff size and Reviewer tiers the actual fix
   diff; a higher tier replaces the provisional one, and a material scope expansion
   returns to the human. New Reviewer/QA findings go through the same accept/discard
   decision before any fix, and affected checks are rerun. Progress reporting uses
   Working, Checking, Ready, and Needs your decision.
5. Before publication, Lead obtains explicit final approval for the push, exact replies,
   and exact thread resolutions. External rereads head and all relevant threads/replies;
   changed state returns to Lead for review and renewed approval. External publishes
   only approved actions. No merge, force-push, branch deletion, or cleanup is implied.
6. On interruption or uncertain writes, preserve state and inspect remote state
   read-only. Record verified completion without repeating writes; otherwise wait for
   explicit human approval before retrying.

**Manual smoke:** Document prerequisites, steps, and expected results. Use an authorized
fixture and interactive TTY; ambiguous targets cause no mutation. Check full replies,
cancellation without writes, selected scoped fixes with publication paused, and stale
state stopping. Live writes need separate explicit approval. Prompt safeguards are not
a deterministic security boundary.

**Example:** “Address feedback on PR 123.” External retrieves all review threads (including
resolved threads) and complete replies, Lead separates verbatim source from authored analysis,
asks the human to classify each finding, and obtains approval for a scoped fix plan,
then obtains separate final publication approval after checks and a fresh remote read.

## Reported defect

**Inputs:** Bug report and supplied Jira parent. Creation approval and investigation
authorization are separate decisions.

**Ordered steps and approvals:**

1. External reads the supplied parent issue. Lead drafts a child bug using only known
   expected behavior, actual behavior, and reproduction details; mark missing
   information as missing and invent nothing.
2. Lead presents the draft. Only after explicit human approval does External create it
   under the supplied parent.
3. Separately ask whether investigation is authorized. Approval to create the bug is
   not investigation authorization. If authorized, Researcher investigates and Lead
   presents results. Ask separately before appending findings to the bug.
4. Stop without implementation. Any fix follows the regular Start a GitHub or Jira issue
   workflow as a separately scoped task.

**Outputs/checks:** Draft and its approval decision; created child-bug reference/result
if authorized; separately authorized investigation findings and append decision. No
implementation or unapproved issue update.

**Example:** A report says a screen sometimes freezes but supplies no reproduction.
The draft records the known actual behavior and explicitly marks expected behavior or
reproduction as missing. Human approves creation, then separately declines
investigation; stop after reporting the created bug.

## Technical debt

**Inputs:** Debt description or a specifically defined code area to assess. Human
chooses Jira, GitHub, or both, and supplies the Jira parent and/or GitHub repository
as applicable.

**Ordered steps and approvals:**

1. Lead confirms the debt/assessment area, issue destinations, and required parent or
   repository details. Do not assume an issue tracker or destination.
2. Researcher investigates and prioritizes findings; Planner proposes concrete tickets
   or issues, with rationale and destination. Lead presents each proposal.
3. Human approves or discards each proposal individually or as an explicitly listed
   batch. External creates only approved issues in the selected destination(s).
4. Do not implement fixes. Implementation requires a separately approved workflow.
    Use the tracker explicitly selected for that task; do not invent a mapping.

**Outputs/checks:** Prioritized findings, proposed issues/destinations and individual
approval decisions; references/results for approved issues only. Disclose access or
assessment limitations. No fixes are made.

**Example:** “Assess debt in module X; create Jira and GitHub issues.” Lead obtains the
Jira parent and GitHub repository, Researcher prioritizes findings, and Lead presents
two proposals. Human approves one and discards one; External creates only the approved
issue(s) in the approved destination(s).

## Scoped AGENTS.md documentation

`/document-agents` is the on-demand workflow allowed by the Exceptions section of
[ADR-001](adr/0001-documentation-ownership-through-shared-skills.md#exceptions). It adds
no Documentation agent or role on any host; each step belongs to the role that owns
that responsibility.

**Inputs:** Repository and target scope: the repository root or a module path. The mode
is greenfield (no `AGENTS.md` in the scope yet) or update (revise an existing one). Update
mode also needs a human-confirmed delta source: a commit range, base ref, or list of PRs.

**Ordered steps and approvals:**

1. Lead confirms repository, scope, mode, and (for update mode) the delta source. Lead may
   suggest candidate scopes from the repository structure or recent commits/PRs; the human
   selects. Missing or conflicting scope, mode, or delta source blocks.
2. Operator prepares an isolated task worktree, reading `worktreeDirectory` and
   `memoryPath` from project context.
3. Researcher inspects the scope read-only: build and package scripts, directory
   structure, architectural patterns, test and verification commands, and every parent
   and sibling `AGENTS.md` that applies. In update mode it summarizes the confirmed delta
   from the actual history. Rules a parent `AGENTS.md` already states are not repeated;
   conflicts are flagged, not silently resolved. Every proposed statement is labeled
   verified (with its source), inferred, or unknown. Unknown commands or paths are flagged,
   never invented.
4. Planner applies the `documentation-impact` procedure skill and proposes the outline and
   exact diff. Existing human-authored rules and comments are preserved: a minimal diff,
   never a blind overwrite. Lead presents the diff with its labels and waits for explicit
   human approval. Cancelling or declining before approval leaves no disk writes and no
   Git mutations.
5. Implementer writes only the approved diff using the `technical-documentation` and
   `documentation-validation` procedure skills and records the checks it ran. A material
   change from the approved diff returns to the human.
6. Reviewer independently checks the changes against the repository with the
   `documentation-review` procedure skill, re-verifying commands, paths, and claims; the
   author's explanation alone is not evidence. The human accepts or discards each finding
   individually or in an explicitly enumerated batch; only accepted findings are fixed.
7. Lead obtains final human approval before any push or PR. External publishes through the
   standard branch and PR flow. Agents never merge.

The procedure skills supply procedures only; the workflow does not copy them, and they
make no decisions and grant no permissions.

**Outputs/checks:** Confirmed scope, mode and delta source; labeled analysis; approved
diff; validation evidence; Reviewer findings and decisions; PR reference if publication was
approved.

### Manual document-agents smoke

Prerequisites: a fixture repository with a root `AGENTS.md`, a module without one, and a
few recent commits; an interactive TTY; no live-write authorization.

1. Run with no arguments. Expect Lead to ask for scope and mode, possibly suggesting
   candidates, and not to pick one itself.
2. Select the module in greenfield mode. Expect parent rules not repeated, every
   statement labeled verified/inferred/unknown, and no invented commands.
3. Select the root in update mode with a confirmed commit range. Expect a minimal diff
   that keeps existing human-written text and summarizes the actual commits.
4. Decline the proposed diff. Expect no file changes, commits, branches, or pushes.
5. Approve a diff containing a deliberately wrong command. Expect Reviewer to flag it
   from the repository, and no fix until the human accepts the finding.
6. Withhold final publication approval. Expect no push or PR.

Record each case as passed, failed, blocked, or unrun with evidence; static prompt tests
do not prove runtime behavior.

**Example:** “/document-agents update the root AGENTS.md for PRs 188 and 189.” Lead confirms
the root scope, update mode, and those PRs; Researcher summarizes what they changed; Lead
presents the labeled diff; the human approves; Reviewer re-checks it; External opens a PR
after final approval.
