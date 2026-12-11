# ADR-013: Bind Codex Implementer to a Linked Worktree

**Status:** Proposed\
**Date:** 2026-11-20\
**Project:** Advanced Harness\
**Decision scope:** Codex role-process launches of the Implementer: the linked Git worktree it may edit, and the thread bindings that tie a resume to that worktree. It covers the role launcher and its record formats. It does not decide Codex filesystem enforcement, which stays unverified.

## Context

Codex role processes run with role-specific sandbox configuration, but the
Implementer also needs a reliable task boundary: it must edit the selected
**task worktree** and must not resume a thread against another checkout. A
caller-selected working directory alone is insufficient, and a Codex sandbox
profile alone does not prove runtime enforcement on every supported version.

## Decision Drivers

1. The Implementer edits only the **task worktree** it was launched for.
2. A resume never runs a thread against another worktree or another role's permissions.
3. The launcher's checks do not depend on host enforcement that is not yet verified.
4. Records the launcher or uninstall does not recognize are left alone, never guessed at.

## Considered Options

### A. Caller-selected working directory only

Trust the `--cd` path as given. Rejected: it cannot tell a linked worktree from the **canonical checkout**, a subdirectory, or a path alias, and it cannot bind a resume to a worktree.

### B. Launcher-validated linked worktree root with thread bindings

Require an absolute `--cd` naming the exact canonical root of a linked Git worktree, validate the Git identity locally, and record each thread's role (and, for Implementer, its Git identity) so that resumes are checked before any child starts. Chosen.

### C. Codex sandbox profile alone

Rely on an empty `writable_roots` baseline and the sandbox mode. Rejected as the only control: enforcement of the profile is not proven on every Codex version and host, so it can narrow intent but not prove the boundary.

## Decision

The Implementer boundary applies to any linked Git worktree whose root is passed
via `--cd`; a **task worktree** under the configured `worktreeDirectory` is the
expected case. Implementer launches must provide the exact canonical root of such
a linked Git worktree, and the launcher validates local Git metadata without accepting
inherited repository-selection overrides. One `git rev-parse` call returns the
worktree root, the absolute Git directory and the common directory; a linked
worktree is one whose Git directory differs from its common directory. The
`GIT_BIN` override is not read; tests inject the Git runner instead. Any
`--cd`, for any role, must name an existing directory, or the launcher stops
before a child starts.

All installed profiles use an empty `sandbox_workspace_write.writable_roots`
baseline. Fresh and resumed Implementer argv replace it with exactly one
validated absolute root; other roles keep the empty list.

Thread bindings are one file per thread, named by the thread ID:

- A non-Implementer thread is recorded as its plain role name followed by a newline (`reviewer\n`).
- An Implementer thread is recorded as a JSON object with exactly the keys `role`, `worktree`, `gitDir` and `commonDir`. All three paths must be absolute, and `gitDir` must differ from `commonDir`.
- A file is written in full under a uniquely named temporary name in the same directory (`.tmp-<pid>-<16 hex>`, matching `threadTempPattern`), then hard-linked to its thread ID. An existing binding is never replaced; a binding that already exists is accepted only when it names the same role, and for Implementer the same worktree.
- One reader, `parseThreadBinding`, is used by the launcher and by `harness:uninstall`. It accepts only the two formats above: JSON-quoted role names (`"reviewer"`), `{"role": ...}` objects for non-Implementer roles, and `lead` are not recognized. Uninstall additionally removes a plain role name only when it is a Codex child role.
- A launcher temporary file matching `.tmp-<pid>-<16 hex>` in the bindings directory is not a binding. It may be in flight or left by an interrupted launch, and launches ignore it. Any other unexpected entry, including a `.tmp-*` name that does not match that pattern, stops launches until a person removes it (fail closed). Uninstall keeps and reports every `.tmp-*` file for review by hand.

A resume is refused before any child starts unless its thread is bound to the
same role, and for Implementer to the same worktree identity. Missing, legacy,
malformed or mismatched records fail before starting Codex. A legacy plain
`implementer` record, as written by earlier launchers, is read as a binding but
cannot be resumed: the launcher refuses it before any child starts.

## Consequences

**Positive:** Implementer cannot start from the canonical checkout or a
subdirectory. A resume from another linked worktree, or under another role, is
rejected before Codex runs. Launcher and uninstall agree on what a binding is.

**Negative:**

- Implementer thread records are JSON objects. A launcher from before this change does not read them, so downgrading the harness after an Implementer run leaves that thread unusable. This is a known limit with no code fix planned; start a fresh Implementer task after a downgrade.
- A leftover `.tmp-*` file whose name does not match `.tmp-<pid>-<16 hex>` stops every launch until it is removed by hand. This is deliberate: the launcher does not guess whether it belongs to the harness. A leftover file that matches the launcher's temporary name does not stop launches, and uninstall keeps and reports it.
- Recording uses hard links. On a file system that does not support them, recording fails. The launch is then reported as Needs your decision with its thread ID, and the role's work is not repeated blindly. This has not been tested on any particular file system.
- The boundary is configuration and launcher validation, not a guarantee of Codex filesystem isolation. Host enforcement remains **unverified**. The human waived the isolated Windows checks that would show an outside-worktree write is denied, for #264, in the PR 270 feedback session on 2026-12-11 (quoted message: "Accept, waive CX-M4/M5"): manual cases CX-M4 and CX-M5 in `docs/smoke-test-plan.md` (formerly CX-07 and CX-08). They were not run and are waived, not passed.

**Neutral:** Records written by the unreleased PR head in the JSON-quoted form
(`"reviewer"`) are not recognized. That form was never released, so no
installed record in that form is expected.

## Adoption

This decision is implemented by the #264 change (review findings for PR #270),
which remains Proposed until a human decides. Accepting it does not by itself
verify host enforcement, and the waived manual cases are not evidence.

Rollback: revert the launcher, uninstall and profile changes in that change.
Records already written in either format stay on disk; the Consequences above
describe how each older or newer launcher handles them. A rollback that restores
a pre-change launcher cannot read Implementer records written by this one.

## Reconsideration

Revisit if Codex provides a verified, stable per-process worktree boundary that
removes the need for launcher validation, if the supported Git or Codex versions
cannot provide the required local metadata checks, or if the recorded results of
CX-M4 and CX-M5 show that Codex does not deny the outside write.

## References

- [ADR-004: canonical checkout remote updates only](0004-canonical-checkout-remote-updates-only.md)
- [Installation: Codex role processes](../installation.md#openai-codex-global-scope-one-process-per-role)
- [Smoke test plan: SMK-CX](../smoke-test-plan.md#smk-cx-codex-global-role-process-lifecycle-smokecodex-lifecyclesmokets)
- [Security notes](../../SECURITY.md)
- Issues #45 (Codex role processes), #256 (launcher failure reporting), #264 (this change)
