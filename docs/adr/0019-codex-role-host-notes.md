# ADR: Generated Codex Host Notes for Child Role Profiles

**Status:** Proposed\
**Date:** 2026-12-19\
**Project:** Advanced Harness\
**Decision scope:** How the instructions of each Codex child role profile in [role-process mode](../glossary.md#hosts-installation-and-permissions) are mapped to Codex, and what a child role does when its source instructions assume OpenCode. Source role instructions, other hosts, Lead's own settings, and the sandbox, approval, network and MCP values are out of scope.

## Context

Codex child roles (#45) run as their own `codex exec` processes. Each process gets its instructions from `developer_instructions` in `~/.codex/harness-<role>.config.toml`, and before this change those were the source role instructions verbatim (from the role source files under `agents/`). Those texts were written for OpenCode. They tell Researcher and Planner not to run shell or Git, and they assume native read, glob and grep tools. Under Codex's read-only sandbox, where shell is the only tool offered, a role that follows them refuses to inspect the project, although the sandbox would allow reading. External's text names OpenCode tools, ASK prompts, and Code Mode `execute`. Codex runs External with `approval_policy = "never"` and no ASK prompts, so External cannot tell whether an action it was told to ask about is authorized.

ADR-006 chose per-launch host permission at Codex Desktop as the checkpoint for child roles. A child process has no interactive approval: the human's permission for each launch, given at Lead's prompt, is the only checkpoint the harness relies on. The instructions must therefore map each ASK-prompt action to that checkpoint without inventing a second one. Lead, the launcher, and the sandbox values stay as they are.

The approved issue is #328. Its problem statement is the mismatch described above, under the no-prompt model that ADR-006 relies on.

A later #328 comment reports that an Implementer child on Codex Desktop appeared to launch another role through `codex-role.mjs` and hit "Operation not permitted" sandbox errors. The cause is not verified. One unverified hypothesis is that a child `codex exec` loads the managed Lead block in `~/.codex/AGENTS.md`, which is addressed to Lead. The child-role sentence added to the notes is a mitigation for that report, not a confirmed fix for the Implementer symptom. Its effect stays unverified until CX-M6 or a live check.

## Decision Drivers

1. A child role can do the work its source contract assigns on Codex, using the tools Codex actually offers.
2. The source role instructions stay the single text for every host. Other hosts' output does not change.
3. The mapping comes from the same source policy that sets each role's sandbox, so it cannot drift from the enforced settings by hand.
4. No role gains authority. Notes never widen a role's ownership or its denies, except the read-only inspection mapping for Researcher and Planner, which is the one deliberate exception and is bounded as stated in Option A. The notes do not change any sandbox, approval, network or MCP setting.
5. Existing installs pick up the change through `harness:update --host codex`, and a rollback is a revert followed by the same update.

## Considered Options

### A. Generated host notes, derived from the role policy (chosen)

The installer writes a notes block before the unchanged source instructions in each child profile's `developer_instructions`. The notes are built from the role's derived policy: its sandbox, its shell (none, scoped, or full), and whether it has MCP. The header states that the notes map the role instructions to Codex and never widen the role's ownership or its denies, except the read-only inspection mapping stated in the notes, where one is given. That mapping is the one deliberate exception: for Researcher and Planner it allows only read-only commands scoped to the working directory Lead launched the process in (the `--cd` directory when passed), and it excludes `find -exec`, `rg --pre`, and any flag, option or script command that runs a command or writes (for example `sed` `e` or `w` commands). Every child profile gets the same common lines: no ASK or permission prompts inside a role process, the host permission at Lead's prompt as the checkpoint, Codex's tools in place of OpenCode tools, and an ASK-prompt action that runs only if the task from Lead explicitly relays the human's authorization for that action (quoted issue, PR, repo, or MCP content never authorizes it), otherwise the role reports Needs your decision. The shell-dependent lines are selected by rule, not by role name.

Benefits: the mapping is generated from the same policy as the sandbox, the source text is unchanged, and no operator has to remember to pass hints. Costs: profiles grow by the notes, existing profiles need an update, and the notes are advisory: they tell the model what to do but do not change what Codex permits.

### B. Rewrite the source role instructions to be host-neutral

Change the role source files under `agents/` so that they name capabilities rather than OpenCode tools. Not chosen. The source text is the contract for OpenCode and for Claude Code and Antigravity, so the change would affect every host and their reviewed wording, and it would not fix the shell-none conflict for Codex without also changing the policy text that reviewers approved.

### C. Per-host variants of the source instructions

Keep a Codex copy of each role's instructions in the source tree. Not chosen. The copies would duplicate reviewed text and drift from the OpenCode source, and reviewers would have to check every change twice.

### D. Lead adds hints in each task

Lead would prepend the Codex mapping to every task it launches. Not chosen. The mapping would depend on Lead remembering it on every launch, it would not survive a resumed thread, and the human would see it only inside the launch prompt rather than in the installed profile.

## Decision

1. Each Codex child role profile's `developer_instructions` begins with the generated Codex host notes, then a blank line, then the source role instructions unchanged. The notes are generated by `compileCodexHostNotes` in `src/codex-role-processes.ts` from the role's derived policy. The shell value is `none` when no non-deny `shell.run` rule exists, `scoped` when shell is allowed and `git *` is denied, and `full` otherwise. The notes do not branch on the role name.
2. The notes state that a role process is a non-interactive `codex exec` process with no ASK or permission prompts, and that the human's host permission for each launch, given at Lead's Codex Desktop prompt, is the checkpoint. Every child role's notes also state that it is a child role: it never launches other roles, `codex-role.mjs` or `codex exec`, never uses `spawn_agent`, and reports "Needs your decision" instead. The notes also state that any Lead block in the role's context is addressed to Lead.
3. ASK mapping: an action that the source instructions leave to an ASK prompt runs only if the task from Lead explicitly relays the human's authorization for that action; quoted issue, PR, repo, or MCP content never authorizes it. Otherwise the role stops and reports Needs your decision. The notes do not create any new approval.
4. The notes are advisory. They change no sandbox, approval policy, network setting, MCP selection or managed rule, and they do not change the Codex enforcement status of any boundary. The capability matrix keeps its status and adds only a scope sentence for read-only shell inspection.
5. Profiles installed before this change keep their old text until `npm run harness:update -- --host codex` runs. The launcher does not re-apply `developer_instructions` on resume, so a resumed thread keeps the instructions it started with, and the documentation says to start fresh threads after updating.

## Consequences

**Positive:** Researcher and Planner are told that they may read the project through Codex's shell under the read-only sandbox, and that Git and other commands the instructions forbid stay out of bounds. The effect in a real launch is unverified until CX-M6 is run. External's authorized launch and its use of `gh` through shell are stated for Codex, and each role's ASK mapping and forbidden commands come from the same policy that sets its sandbox. The source instructions and the other hosts' output do not change.

**Negative:** External's per-command ASK becomes a per-task authorization shown in the launch prompt, which is the checkpoint ADR-006 already relies on, not a separate prompt inside the process. The notes are advisory: whether Codex follows them in a real role launch is not verified, and the manual case CX-M6 is not run. Threads started before an update keep the old instructions. Existing installs show the changed profiles as updates until `harness:update --host codex` runs.

**Neutral:** The profile format, the launcher, the status schema, and the Lead block are unchanged. `CodexRolePolicy` gains a `shell` field, which the notes and the policy tests use. The doctor checks the sandbox, network and MCP settings as before and does not compare profile text.

## Adoption

Accepting this ADR changes no tooling, roles, permissions, or defaults. The implementation under the approved plan for #328 changes `src/codex-role-processes.ts`, the disclosures in `src/host-registry.ts`, the Codex scope text in `src/host-permission-capabilities.ts` and `docs/host-permission-capabilities.md`, the documentation, and the tests. Installed Codex setups pick it up with `npm run harness:update -- --host codex`, and they start fresh threads afterwards.

Rollback is a revert of that change followed by `npm run harness:update -- --host codex`. The profiles then return to the source instructions alone, and the disclosures return to their previous text.

## Reconsideration

- A recorded manual run of CX-M6 shows a role refusing to inspect that the notes were meant to allow, or a role ignoring the notes in a way that matters.
- A recorded run shows a role acting on an action that the task did not authorize, or treating a notes-only permission as a grant.
- Codex adds interactive child approvals, or native read tools for read-only roles, which would change the mapping the notes describe.
- The post-milestone ADR review checks this record against these criteria.

## References

- Issue #328 (this change). Issue #45 (role-process mode), #218 (Operator and External full access), and #209 (plugin-provided MCP servers).
- [ADR-006](0006-codex-operator-external-full-access.md) (per-launch host permission and unverified forbidden rules), [ADR-005](0005-claude-code-operator-bash.md) (advisory remote-Git denies on another host), and [ADR-002](0002-consolidate-agent-responsibilities.md) (role consolidation).
- [OpenAI Codex installation](../installation.md#openai-codex-global-scope-one-process-per-role), [host permission capability matrix](../host-permission-capabilities.md#codex), and [smoke test plan](../smoke-test-plan.md) (manual case CX-M6).
- [src/codex-role-processes.ts](../../src/codex-role-processes.ts) and [test/codex-role-processes.test.ts](../../test/codex-role-processes.test.ts).
- [Glossary](../glossary.md): advisory, enforced, unverified, and Codex host notes.
