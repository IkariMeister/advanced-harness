# ADR: Installation Profiles and the Solo Profile

**Status:** Proposed\
**Date:** 2026-12-30\
**Project:** Advanced Harness\
**Decision scope:** `--profile` for `harness:install` and `harness:update`, the `solo` profile for Claude Code at project scope, the receipt `profile` field, the solo CLAUDE.md block, and the rules for availability, defaults, and switching (#281, BH-079)

## Context

Installation so far deploys one shape: Lead plus seven child role agents (eight agents). Issue #281 adds a second shape, the **solo profile**, in which the human works with one **session agent** and no child role agents. It is smaller and easier to run, but it gives up separation of duties: no independent Reviewer, QA, or Operator role runs, so self-review replaces independent review.

Issue #281 also names a 5-role profile. It depends on #128, #129, and #228, which are not done, so it cannot be offered. [ADR-020](0020-installable-modules-and-presets.md) already made installation profiles orthogonal to modules and presets.

Claude Code is the pilot host. Its settings file (`.claude/settings.json`) applies to the whole session, so the project deny rules that block `gh pr merge` and destructive Git work for the single session agent as well as for child roles. OpenCode scopes permissions per agent, so a solo profile there would need new ownership handling. Global Claude Code settings reach every project on the machine, so a global solo install would change behavior outside the harness.

## Decision Drivers

1. The 8-role profile stays the default and its installs, receipts, and output stay unchanged.
2. No profile is ever enabled silently: a scripted run names its profile, and an interactive run asks only when it is offered a choice.
3. Blocked combinations fail before any write, with exit code 2 and a message that says what to do.
4. A solo install must not leave role files, a Lead block, or an `agent` key behind, and uninstall must restore the exact before-state.
5. The solo profile must not claim parity with 8-role. Its gaps are written down, not hidden.

## Considered Options

### A. Separate profile flag with a receipt field, solo only for Claude Code project scope

`--profile solo|8-role` is parsed before any write. The receipt gets an optional `profile` field, written only for solo so that 8-role receipts stay byte-identical. The solo block goes in `CLAUDE.md` with its own markers. Switching profiles is refused and is deferred.

### B. Solo as a module or preset

Rejected. Modules and presets select files, not the orchestration shape (ADR-020). Making solo a preset would let it combine with other modules in ways the profile logic does not expect, and would hide the separation-of-duties loss behind a file selection.

### C. Solo for every host and scope at once

Rejected for this change. OpenCode per-agent permissions need new ownership handling, and global Claude Code settings reach every session on the machine. Both are deferred until a comparison run exists (see consequences).

### D. Allow switching profiles in place

Rejected for this change. Switching changes which files exist, which receipt entries are owned, and which markers are present, so it is a migration with its own review and rollback. It is deferred (D7).

## Decision

### D1. Pilot scope: Claude Code, project scope only

`solo` is available only for `--host claude-code --scope project`. Every other host and scope exits 2 before any write. Its deny and ask rules are the same project settings rules that 8-role writes, and they apply to the whole session. OpenCode per-agent permission ownership and global Claude Code solo are deferred.

### D2. Receipt field

Receipts gain an optional `profile` field. It is written only when the profile is `solo`, so an 8-role receipt is byte-identical to one written before this change. The field is accepted on version 2 and version 3 receipts, but not 5-role. `solo` is accepted only when the host is `claude-code`. A successor receipt inherits the parent's profile. The receipt version does not change.

### D3. Solo block in CLAUDE.md

The solo profile writes one harness block to `CLAUDE.md`, never to `AGENTS.md`. Its markers are `<!-- advanced-harness:solo:start -->` and `<!-- advanced-harness:solo:end -->`, followed by the `@AGENTS.md` reference. It writes no `.claude/agents/*.md` files, no Lead block, and no `agent` key in `.claude/settings.json`. If an `agent` key already exists, installation fails before any write. The block text is compiled in code (`src/solo-profile.ts`), not kept in `agents/`, because the role loader is strict. If the other profile's markers are already present in `CLAUDE.md`, the installer fails closed before any write.

### D4. Defaults and prompting

`harness:install` asks for a profile only when `--profile` is omitted and solo is offered for the host and scope. Enter keeps 8-role. Scripted runs pass `--profile`. `harness:update` never asks: it keeps the recorded profile, and a differing `--profile` exits 2 with no writes and the message "switching not yet supported; uninstall, then install with --profile". The summaries show real counts: "8-role: 8 agents (Lead + 7 child roles)" and "solo: 1 session agent, 0 child roles".

### D5. Profile is orthogonal to presets and modules

Presets and modules select files as before. Solo's CLAUDE.md block includes the canonical-checkout rule only with the `git` module, the memory rule only with the `memory` module, and the preflight command only with the `preflight` module. Solo deploys `/grill-me` only when the `workflows` module is selected; in general the solo command set is the workflows module intersected with the solo set.

### D6. The 5-role profile is listed but unavailable

`--profile 5-role` is named in the help and the availability list as "not available on any host: needs #128, #129, #228". It exits 2 before any write. Its eventual module requirement (`skills`) is not checked, because the profile cannot be selected.

### D7. Switching is a migration and is deferred

Switching between profiles is not supported. The path is to uninstall, then install with the other profile. A later change may add a migration after this profile has run in practice.

### Addendum (review round F1-F9, #281): restored receipts and the global install refusal

This addendum records the approved review fixes. It does not change D1-D7 above.

- **Restored receipts are not an installed profile (D2, D4, D7).** An uninstall that restored `settings.json` leaves a restored head that keeps the predecessor's `profile` in its record. That head counts as no installed profile. An install with no `--profile` may choose either profile: where solo is offered it asks, and Enter keeps 8-role. An update with no `--profile` after an uninstall defaults to 8-role, still behind confirmation; solo needs an explicit `--profile solo`. A successor of a restored head takes the chosen profile without a switch. Older 8-role restored receipts allow solo the same way. Evidence for files that the uninstall removed or restored is not carried into the reinstall; settings ownership restarts from the current file, as before. The exceptions are the settings `config` entry, which carries over, and a preflight-runtime entry with an active digest whose file exists at reinstall time, whether unchanged or locally modified (#281 N1, R1). An unchanged kept file plans as identical or outdated; a locally modified one is refused in install mode or reported as a replacement candidate in update mode. Entries for removed files are not carried over.
- **Solo refuses a global Claude Code harness install (D1).** While a global Claude Code harness install is present, `harness:install --profile solo` and a solo `harness:update` exit 2 before any prompt, backup, or write. A global install is detected from an active receipt for `~/.claude/settings.json`, or from the harness Lead file or block in `~/.claude`; a restored global receipt does not count. Generic files in `~/.claude` do not count. The solo doctor reports the same condition as a problem if it appears after the install.
- **Agent key in the project's `.claude/settings.local.json` (D3).** It is treated like an agent key in `.claude/settings.json`: an install or update refuses, and the doctor reports it.
- **Role-path files (D3).** A file at a role path is a harness file only when it carries the harness preface or is in the receipt's managed files. Any other file is a non-blocking warning and is left alone.
- **Forced pushes (D1 guardrail).** The denied forms are `--force`, `-f`, `--force-with-lease`, and `+refspec`. Bundled short flags such as `git push -uf` are not matched on Claude Code; this stays a residual gap.

## Consequences

- **Separation of duties is lost in solo.** The single session agent does the work and reviews its own diff. The block says this, and the self-review rule states that it does not replace independent review. It is not a Reviewer rubric, and no Reviewer, QA, or Operator check is claimed.
- **Enforced versus instruction-only.** The session-wide project settings deny `gh pr merge`, sensitive credential paths, and destructive Git, and they prompt for `.env` reads. Conversational approval gates, self-review, remote Git push, pull, and clone, `gh` routes other than the merge, and bundled short force flags such as `git push -uf` are instruction only. `gh api` merge routes are not matched by the deny rules. Sensitive paths are denied only as the security guardrail list states; `.env` reads are an ask, not a deny.
- **Runtime not verified.** Claude Code's loading of settings, its deny-rule matching, and its discovery of `CLAUDE.md` content are not runtime-verified by this harness.
- **No parity claim.** Nothing in this change compares solo with 8-role on outcomes. Any claim that solo performs as well as 8-role requires a comparison run, which is tracked in a follow-up issue and is not part of this decision.
- **Doctor reads the profile from the receipt.** A stray role file, a stray `agent` key, a missing solo block, or missing deny rules are reported as issues.
- **Receipts remain compatible.** 8-role receipts are byte-identical to earlier receipts. How harness versions that predate the `profile` field read a solo receipt is not verified here.

## Reconsideration Triggers

- A comparison run (follow-up issue) shows that solo misses a defect class that 8-role catches, or the reverse.
- #128, #129, or #228 is completed, which makes 5-role available.
- A user needs switching in place, which would move D7 forward as a migration.
- OpenCode per-agent ownership is designed, which would move D1 forward for OpenCode.
- Claude Code changes how project settings or `agent` keys are read, which would change D2 or D3.

## Verification

Implementation and tests were written for this decision. Their results are recorded in the implementing change, not here; this ADR is Proposed and does not claim that the checks passed.

## Related

- [ADR-005](0005-claude-code-operator-bash.md): Claude Code Operator Bash and advisory denies.
- [ADR-013](0013-claude-code-external-mcp-exposure.md): Claude Code External MCP exposure.
- [ADR-016](0016-claude-code-settings-per-entry-ownership.md): Claude Code settings per-entry ownership.
- [ADR-020](0020-installable-modules-and-presets.md): Installable modules and presets, orthogonal to profiles.
