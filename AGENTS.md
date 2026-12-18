# Working on Advanced Harness

## Recovery and tracking

Before planning changes to this harness repository, read:

1. GitHub issues — known pending work, stable IDs, and current tracking state.
2. `README.md` — product scope and delivery overview.
3. `docs/configuration.md` — global connections/preferences versus project context.

Use these sources rather than assuming previous chat context or the user's memory is
available. Inspect current Git/configuration and relevant service state before
acting on a dated snapshot. Distinguish reported observations from fresh verification.

Issue entries and old snapshots are not authorization to implement, execute
project commands, change machine settings, publish, merge, or delete anything.
Confirm the latest scoped plan/approval when that context is missing. Never infer
successful checks, model entitlement, tool access, or completed external actions.

Keep GitHub issues current when an agreed feature, blocker, validation result,
deferral, or next action changes. Preserve stable IDs and unresolved work. Record
commit/PR references only after they exist; keep credentials out of recovery notes.
For project-scoped delivery tracking, mark an item complete when its PR is confirmed
open; track merge status separately. Never claim a PR is open
before External confirms it.

Repository settings may auto-delete a merged PR's remote branch and auto-close
its linked issue. After a merge, verify those states read-only through External
rather than repeating the writes, and report an unexpected state to the human.

The repository ruleset on `main` requires all pull-request review threads to be resolved before merge, so an unresolved thread blocks merge even when a review is approved. If a thread is unresolved, resolve it through the normal review reply and thread-resolution path, and do not merge while any thread remains unresolved.

Before marking a PR ready for review (including after addressing review feedback), check against `origin/main` and ensure there are no merge conflicts; a PR ready for review must not have merge conflicts.

## Publishing text

Commit messages, PR titles and bodies, and issue comments contain only the text the
human approved. Do not add attribution trailers (for example `Co-Authored-By`) or
other lines the human did not approve.

This repository is the harness tooling checkout, not the MarsRoverIA pilot app.
Preserve unrelated work in both repositories. Application project settings belong
only in the application's AGENTS.md or explicitly referenced context. This harness
repository uses the project settings below for its own Node.js development workflow,
not for MarsRoverIA. Reusable connections and defaults are global. Existing legacy
profiles require explicit migration consent.

<!-- advanced-harness:project:start -->
### Advanced Harness project settings

These settings describe this harness repository's Node.js development workflow, not
an Android application. Commands are workflow configuration, not implementation or
publishing approval. Build, lint, Roborazzi, and private E2E checks are unconfigured;
unconfigured does not mean waived or passed. The configured smoke command runs the
isolated CLI smoke suite with a stub runtime, not a live host, model, or service.
Device preference is ask and inert here; no Android device is configured. Settings do
not authorize implementation or publishing. Memory writes require separate
authorization.

```json
{
  "version": 1,
  "baseBranch": "main",
  "shell": "bash",
  "checks": {
    "build": { "status": "unconfigured" },
    "lint": { "status": "unconfigured" },
    "unit": { "status": "configured", "command": "npm test" },
    "roborazzi": { "status": "unconfigured" },
    "runtime": { "status": "configured", "command": "npm run smoke" },
    "e2e": { "status": "unconfigured" }
  },
  "additionalChecks": [
    { "name": "typecheck", "command": "npm run typecheck" },
    { "name": "docs-check", "command": "npm run docs:check" },
    { "name": "knowledge-check", "command": "npm run knowledge:check" }
  ],
  "device": { "preference": "ask" },
  "worktreeDirectory": "$HOME/Projects/advanced-harness-worktrees",
  "memoryPath": "$HOME/Projects/advanced-harness-memory/MEMORY.md"
}
```
<!-- advanced-harness:project:end -->

## Receipt-managed files

When implementing or testing receipt-managed file selections, use platform-aware
canonical file identity. When coalescing changes, preserve the earliest before-state
and latest after-state. Represent file absence separately from a present zero-byte
file. For foreign ownership, an explicitly absent after-state is not active ownership;
retain validation and pending-operation guards.

## Terminology

Use the meanings in `docs/glossary.md` in docs, ADRs, agent contracts, and issues.
Qualify ambiguous terms as the glossary does (for example "review tier", not "tier").
Add or change a term in the glossary in the same change that first uses it; meanings
from other projects do not apply unless the glossary adopts them.

## Testing interactive CLI flows

- Redirected stdin is not interactive CLI QA. If no usable TTY is available, report
  the blocker and attribute any interactive smoke evidence to the human who ran it;
  do not present it as independently reproduced.
- Cover the CLI-used confirmation flow in regression tests, including cancellation
  with no writes or backups, alternate contexts, and shell default-on-Enter/retry
  behavior. Prefer exercising the actual flow over testing isolated prompt helpers.

## Host adapters and diagnostics

- When changing a host's compiled artifact layout, update `src/host-registry.ts`
  (`configLocations` and `disclosures`), `src/host-permission-capabilities.ts`,
  `docs/host-permission-capabilities.md`, and `docs/glossary.md` in the same change,
  and assert in tests that `configLocations` covers every planned deployment path.
- Detect global harness installs from receipts or harness-named files rather than
  generic user directories. Validate declarative `tools` allowlists against the exact
  expected per-role set, and detect legacy Lead rules by structural markers rather than
  bare command names that may appear in negative prose.

## Documentation and ADRs

- In Markdown prose and command fences, `npm run docs:check` validates backticked paths starting with repository top-level directories (`docs/`, `agents/`, `commands/`, `skills/`, `src/`, `test/`, `scripts/`, `smoke/`, `e2e/`, `.github/`) against existing repo files. Prefix generated install-time paths that do not exist in the repo (such as `./scripts/antigravity-merge-guard.mjs` or `<plugin_dir>/scripts/antigravity-merge-guard.mjs`) or place them in a non-command fence such as `json`.
- Before numbering a new ADR, inspect open pull requests for `docs/adr/` files so concurrent PRs do not claim colliding ADR numbers.
- After rebasing or otherwise rewriting commits on a branch that changes a knowledge bundle source (`docs/glossary.md`, ADR-003, or `docs/opencode-native-workflow.md`) or a document those sources link to, rerun `npm run knowledge:generate` on a clean tree and commit the result. The bundle pins links to the last commit that modified the bundle source itself, not the last commit of each linked target file (see `docs/knowledge-bundle-generation.md`).
- When merging `main` into a branch conflicts in the generated `knowledge/glossary.md`, take either side as a placeholder in the merge commit, then run `npm run knowledge:generate` on the clean tree and commit the result separately. The bundle pins links to the last commit that modified the bundle source, which may be the merge commit.
- For OKF v0.2 knowledge bundle discovery and consumption, start at [knowledge/index.md](knowledge/index.md) and follow [docs/knowledge-bundle-generation.md#consuming-the-bundle](docs/knowledge-bundle-generation.md#consuming-the-bundle).
