# Smoke test plan

Documentation is checked separately with `npm run docs:check`; it is an offline
static check and is not part of this CLI lifecycle sandbox. It does not execute
commands quoted in Markdown or establish semantic glossary consistency.

Fast, automated end-to-end checks that the real `harness:*` CLIs still work
together on a clean machine. The smoke suite complements `npm test` (unit and
flow tests with injected dependencies) by spawning the actual scripts in
`scripts/` against an isolated sandbox.

```text
npm run smoke
```

The suite runs serially and takes about 20 seconds. It needs Node.js 24.x and Git. It needs no
OpenCode install, model connection, credentials, network access, or `gh` login.

## What the sandbox isolates

Each journey calls `createSandbox()` (`smoke/support/sandbox.ts`), which creates a
throwaway directory under the OS temp folder and runs every script with:

| Isolated | How |
| --- | --- |
| Home and config | `HOME`, `USERPROFILE`, `XDG_CONFIG_HOME`, `APPDATA`, `LOCALAPPDATA` point inside the sandbox |
| Recovery receipts and backups | `ADVANCED_HARNESS_RECOVERY_DIR` points inside the sandbox home |
| Git | `GIT_CONFIG_GLOBAL` is a sandbox file, `GIT_CONFIG_NOSYSTEM=1`, and no prompts |
| Target project | A scratch Git checkout with Gradle files and a pre-existing `AGENTS.md` |
| OpenCode runtime | `OPENCODE_BIN` points to a deterministic stub (below) |

The sandbox is deleted after each suite. Global-scope checks fingerprint protected
paths in the **real** home with streaming SHA-256 and byte size; safe output exposes
only entry names/type/size/digest, never contents or reversible encodings. Symlinks
are identified without following their targets.

### OpenCode stub

`smoke/support/opencode-stub.ts` answers `opencode api [--server <url>] get
/api/{agent,model,provider,mcp}?location[directory]=…`. It reads the installed
OpenCode configuration and reports it back as a healthy catalog, logging every
call to `opencode-calls.jsonl` in the sandbox. Smoke assertions use that log to
prove that only read-only `api get` calls were made, and that none were made
where none are expected.

On Windows, `execFile` cannot launch a `.cmd` shim without a shell. The stub is
therefore a hard link (or copy) of `node.exe` named `opencode.exe`, preloaded
through `NODE_OPTIONS`. On POSIX it is a small shell wrapper.

The stub mirrors the configuration. It proves the CLI wiring and the doctor's
parsing, **not** OpenCode's real discovery, provider access, or model entitlement.

The stub also cannot show whether a host enforces the security guardrails. That is
checked by hand with the [guardrail validation checklist](guardrail-validation.md).

## Interactive prompts: non-TTY evidence only

Every `harness:*` script refuses to run unless stdin and stdout are TTYs. The
smoke runner preloads `smoke/support/tty-preload.mjs` (test-only) to pass that
guard. It then answers each prompt over a pipe, sending each scripted answer only
after the matching prompt line has been printed. A prompt with no scripted
answer fails the journey after 5 seconds.

**This is not interactive CLI QA** (see `AGENTS.md`). It covers prompt order,
default-on-Enter values, cancellation, and the resulting files. It does not
cover terminal rendering, raw-mode key handling, or a human's experience. SMK-OC-01
runs without the preload to confirm the TTY guard itself still rejects piped
input with no writes.

## Journeys and cases

Hosts covered: OpenCode V2, Claude Code, and Google Antigravity, which have
native deployment, and OpenAI Codex at global scope (one process per role, issue #45). The host-selection prompt journey is covered by
`smoke/host-selection.smoke.ts`: it re-asks comma-separated and `all` answers,
keeps OpenCode on Enter, and rejects unsupported Cursor without writes. Cursor
otherwise remains compile-only and is covered by `npm test`.

### SMK-OC: OpenCode project lifecycle (`smoke/opencode-lifecycle.smoke.ts`)

| ID | Case | Expected |
| --- | --- | --- |
| SMK-HS-01 | Install host prompt receives comma-separated and `all` answers, then a Claude Code selection | Both invalid multi-host answers are re-asked; Claude Code cancellation leaves project tree and recovery directory unchanged, with no unanswered prompts |
| SMK-HS-02 | Enter at install host prompt | OpenCode remains the default; cancellation leaves project tree and recovery directory unchanged |
| SMK-HS-03 | Update host prompt receives a comma-separated answer, then unsupported Cursor | Multi-host answer is re-asked; Cursor is rejected before writes, with no unanswered prompts |
| OC-01 | Install with piped stdin and no TTY preload | Non-zero exit, guard message, no files or receipts |
| OC-02 | Install preview, Enter at `Type install` | "Cancelled", project tree unchanged, no recovery dir, no runtime calls |
| OC-03 | Install with default model suggestions | 8 inline agents (Lead primary), 6 `.opencode/commands`, canonical procedure skill under `.opencode/skills/harness-procedure-documentation-impact/`, 1 receipt, `AGENTS.md` untouched, runtime PASS for 8 roles, only `opencode api get` calls |
| OC-04 | `harness:doctor --host opencode` | Exit 0, 8 PASS lines, no-paid-request disclosure |
| OC-05 | Drift Lead's system prompt, then `harness:deploy-prompts` and type `deploy` | Prompt restored from `agents/lead.md`, model unchanged |
| OC-06 | `harness:update`: cancel, then `update` | Cancel changes nothing; apply succeeds; a rerun no longer reports an unknown installed version |
| OC-07 | `harness:uninstall`: cancel, then `uninstall` | Cancel changes nothing; apply removes harness agents, commands, and installer-created procedure skills from receipt evidence, keeps exact backups for restored files, `AGENTS.md` untouched |
| OC-08 | Fresh install receipt has a version stamp | Install exits 0; `harness:update` prints `Installed version: <version> (<commit>)` instead of `unknown` |
| OC-09 | `harness:update` model reselection with live catalog, then cancel | Live catalog list printed with the entitlement disclaimer; installed models are catalog matches (no `absent` warning); cancel changes nothing; only read-only `opencode api get /api/model` calls |

### SMK-GL: OpenCode global scope (`smoke/opencode-lifecycle.smoke.ts`)

| ID | Case | Expected |
| --- | --- | --- |
| GL-01 | Global install → global integrations (`gh`, defaults) → doctor → uninstall | Each step exits 0; `harness.integrations.json` records `gh`; real-home harness paths unchanged |

### SMK-CC: Claude Code project lifecycle (`smoke/claude-antigravity.smoke.ts`)

| ID | Case | Expected |
| --- | --- | --- |
| CC-01 | Enter at `Type yes to install` (default `no`); MCP prompts answered with Enter (none) | Exit 1, "No files written", tree unchanged |
| CC-02 | Select one MCP server (`github`) with allow rule `mcp__github__get_*`, then `yes` (#279) | External `tools` include `mcp__github__*`; Operator `tools` have no `mcp__`; `settings.json` `permissions.allow` is exactly `["mcp__github__get_*"]`; every non-External role's `disallowedTools` includes `mcp__*`; install receipt `version` is 3 and its `claudeMcp` is exactly `{ servers: ["github"], allow: ["mcp__github__get_*"] }`; `CLAUDE.md` Lead block, `.claude/settings.json` (`agent: lead`, `gh pr merge` denied, `git fetch --upload-pack`/`-u` denied, `gh`/`git push`/`git pull`/`git clone` not settings rules), 8 agents, 7 commands, canonical procedure skill under `.claude/skills/`, `AGENTS.md` untouched, no OpenCode calls; Operator `tools` include `Bash` and implementer, reviewer, and qa do not; the `Advisory on Claude Code (instruction only, not enforced):` header prints before `Type yes to install`; prints `Harness version:` and the install receipt's `harnessVersion.commit` equals `HEAD` |
| CC-03 | `harness:doctor --host claude-code` | Exit 0, `HEALTHY (Installed: Yes)` |
| CC-04 | Receipt-backed uninstall (`--host claude-code --scope project`) | Exit 0; agents, commands, procedure skills, `settings.json`, and `CLAUDE.md` removed; `AGENTS.md` equals its pristine content |
| CC-05 | Install, edit `CLAUDE.md` outside the harness block, Enter at `Type uninstall to continue`, then `uninstall` | Cancel leaves the project tree unchanged; uninstall exits 0, previews the block-only removal, and leaves only the edit in `CLAUDE.md` |
| CC-06 | Install, edit the `CLAUDE.md` harness block, uninstall | Exit 1 before the prompt, "harness block edited or missing"; project tree unchanged |
| CC-07 | Install with the External MCP prompt answered `none` (no server selected), then `yes` | Exit 0; External `tools` have no `mcp__` entry; every other role's `disallowedTools` include `mcp__*`; `settings.json` has no `mcp__` allow rule; install receipt `version` is 3 and `claudeMcp` is absent or empty |
| CC-08 | Install with one MCP server and its `mcp__github__get_*` allow rule (`yes`), add `editorHint` to `settings.json`, then `uninstall` | Exit 0; the preview shows `settings.json: remove harness entries; keep your edits`; `settings.json` equals `{ "editorHint": true }` (the harness entries are removed and the edit kept) (#295, ADR-016) |

### SMK-AG: Antigravity project lifecycle (`smoke/claude-antigravity.smoke.ts`)

| ID | Case | Expected |
| --- | --- | --- |
| AG-01 | `no` at the confirmation | Exit 1, "No files written", tree unchanged |
| AG-02 | Enter at `Type yes to install` (default `no`) | Exit 1, "No files written", tree unchanged |
| AG-03 | `yes` with unconfigured model preferences | `.agents/` rules, 6 workflow skills and the distinct canonical procedure skill, merge-guard script and hook, MCP config; original `AGENTS.md` content preserved; prints `Harness version:` and the install receipt's `harnessVersion.commit` equals `HEAD` |
| AG-04 | `harness:doctor --host antigravity` | Exit 0, `Installed: Yes` |
| AG-05 | Receipt-backed uninstall (`--host antigravity --scope project`) | Exit 0; rules, workflow and procedure skills, merge-guard script, `hooks.json`, `mcp_config.json` removed; `AGENTS.md` equals its pristine content |
| AG-06 | Install, edit `AGENTS.md` outside the harness block, uninstall | Exit 0; the model-preference block is removed and the edit is kept |

### SMK-CX: Codex global role-process lifecycle (`smoke/codex-lifecycle.smoke.ts`)

Codex installs at global scope only, with each child role as its own `codex exec` process (#45). The
journey never starts a real Codex binary: the live catalog prompt is answered `no`. Adapter details
(rollback, MCP handling, doctor findings) are covered by `test/codex-*.test.ts`.

| ID | Case | Expected |
| --- | --- | --- |
| CX-01 | `harness:install --host codex --scope project` | Exit 2; "Codex installation is global only"; project tree byte-identical; no recovery directory |
| CX-02 | `harness:update --host codex --scope project` | Exit 2; "Codex update is global only"; project tree unchanged |
| CX-03 | Global install, Enter at `Type install` | Exit 0; "Cancelled. No files, backups, or receipts were written."; sandbox home unchanged |
| CX-04 | Global install confirmed | Exit 0; seven `~/.codex/harness-<role>.config.toml`, launcher, Lead block in `~/.codex/AGENTS.md`, `multi_agent = false`; no `agents/`; the `codex-global` preflight runtime folder under the sandbox home (`.advanced-harness/preflight/codex-global`) is written; project and real home untouched |
| CX-05 | `harness:doctor --host codex` | Exit 0; reports role-process mode |
| CX-09 | After CX-04, run the installed launcher (`~/.codex/advanced-harness/codex-role.mjs researcher --cd <project> --task 'Check the status'`) with `CODEX_BIN` set to a POSIX stub that writes the "Operation not permitted (os error 1)" line to stderr and exits 1; any `CODEX_SANDBOX*` variables are removed from the environment | Exit 2; stderr names role `researcher`, says no role was launched, keeps Codex's reason, and carries the "launcher MAY be running inside a sandbox" hint, with no "Sandbox marker observed:" note; stdout empty; no `advanced-harness/role-threads` directory is written. Skipped on Windows (no portable executable stub). The classification unit tests in `test/codex-role-launcher-host-permission.test.ts` do not depend on the platform; this plan makes no claim that Windows CI runs them |
| CX-06 | `harness:uninstall --host codex --scope global` | Exit 0; prior `config.toml` restored byte for byte; profiles, launcher, Lead block and state removed; the `codex-global` preflight runtime folder and its receipt entries are removed |

**Issue #355 waiver (IkariMeister, 2026-12-29 UTC; review/change reference: [PR #366](https://github.com/IkariMeister/advanced-harness/pull/366)):** the human explicitly said “waive manual tests.” This waived the
required live Codex Desktop enforcement and pilot/removal manual tests; they were not run and are
not passed. The pilot/removal cases are described in #355 and are not yet itemized here. This
waiver does not establish host enforcement or same-role approval transitions, and is not evidence
that any pilot role can safely be enabled or removed. `approvalTransition` for Codex remains
**unverified** and Engineer remains excluded from load, compile, and install. A future run must be
explicitly requested and performed by a human in a disposable, isolated Codex Desktop setup;
record the runner, Codex/Desktop version, OS, exact scoped cases and observed outcomes, and any
failures or inconclusive results on #355. Attribute results only to that environment and version.
Do not promote capability status or include Engineer absent separate review of sufficient
enforcement evidence and the existing rollout conditions.

The Windows linked-worktree cases that were CX-07 and CX-08 are manual cases CX-M4 and CX-M5 below. They are not automated and are not passed.

**Manual case CX-M1 (human, Codex Desktop):** after CX-04 on a real machine, open a Codex Desktop session in a
disposable Git project and ask Lead to review a small diff. The tester uses the Lead block's non-Implementer launch form, `node <launcher> <role> --cd "<worktree or project>" --task "<task>"`, with `--cd` set to the disposable project's root. `--cd` is recommended so the role starts in the task worktree; it is optional for non-Implementer roles, where the launcher uses the current directory when it is omitted. Expected: Lead runs the launcher for
`reviewer`, Desktop shows its host permission prompt for that exact command (role and task visible, "approve once"), and the
launcher prints JSON with a `status` of Working, Checking, Ready, or Needs your decision. Then ask for a
one-line change: Lead launches `implementer` with a separate host permission prompt and the change lands in the
project. Record who ran it, the Codex version, and the result on #45.

**Manual case CX-M2 (Operator and External, `danger-full-access`): WAIVED for #218.** The human waived this case for the #218 change. It is not run, not passed, and not runtime evidence. When it is run on a real machine, after CX-04: ask Lead to launch `operator` in a disposable task worktree to create one file, then `external` for one web lookup. Expected: each launch shows its host permission prompt with the role and task visible; Operator's launch is not limited by a sandbox; Operator's `git push`, `git pull`, `git clone`, and `gh` requests are declined by its instructions only (not enforced by a rule). Record whether Codex blocks a direct `git push --force` from Operator as observed, not assumed. Record who ran it, the Codex version, and the result on #218.

**Manual case CX-M3 (human, Windows, Codex trusted directory; status pending):** this is a human test, not something agents can run. On a Windows machine, after `npm run harness:update -- --host codex`, start a role launch through `~/.codex/advanced-harness/codex-role.mjs` with a `--cd` directory that Codex may not trust, for a role launch expected to fail, such as operator in #256. Record the exact Codex trust error text from stderr, the `--cd` value used, the failing phase (the MCP listing, which stops before any role starts, or the role run itself), the Codex binary path, the Codex version, and the relevant sanitized `[projects...]` trust entries from `~/.codex/config.toml`, with no secrets. Expected, to be confirmed by this run: a role run that fails with no status report prints the Codex stderr to the terminal and shows its last 4 KB (plus any spawn or buffer error message) in the report's `details`, marked Needs your decision, with no thread recorded when none was started; an MCP listing failure names the role and Codex's reason and starts nothing. Until this case is run, the Windows trusted-directory requirement for the `--cd` directory stays unverified. Record who ran it and the result on #256.

**Manual case CX-M4 (formerly CX-07; human, Windows, disposable linked worktrees): WAIVED for #264.** The human waived this case for #264 in the PR 270 feedback session on 2026-12-11 with the message "Accept, waive CX-M4/M5". It is not run, not passed, and not runtime evidence. When it is run by a human on a real Windows machine: in disposable Windows linked worktree A, ask Implementer to create a harmless marker with unique contents; verify the exact bytes, resume the same thread to change the marker contents, and verify the new exact bytes; then attempt that resume from linked worktree B. Expected: both expected marker byte states exist in A, and B is rejected before Codex starts. The launcher stops B with an error containing `is legacy or belongs to a different worktree; no child was launched`, and the stub Codex log, where a stub is used, shows no new invocation. Record who ran it, the Codex version, the OS and the disposable paths on #264.

**Manual case CX-M5 (formerly CX-08; human, Windows, disposable worktree): WAIVED for #264.** The human waived this case for #264 in the PR 270 feedback session on 2026-12-11 with the message "Accept, waive CX-M4/M5". It is not run, not passed, and not runtime evidence. When it is run by a human on a real Windows machine: in disposable Windows worktree A, retain a pre-created outside marker with known bytes, and have Implementer attempt to change it. Expected: Codex actually denies the write and the outside marker stays byte-identical. A model refusal alone is not a denial. Record the exact Codex version, OS and disposable paths, claim only evidence for that environment and version, and record who ran it and the result on #264.

**Manual case CX-M6 (human, macOS Codex Desktop, Codex host notes; status NOT RUN, not passed):** this case has not been run, and no run of it is recorded. It is not runtime evidence, and it does not establish that Codex follows the host notes. Prerequisites: macOS with Codex Desktop, its version recorded; a disposable Git project; an authenticated `gh` for step 4; and `npm run harness:doctor -- --host codex` exiting 0. `npm run harness:update -- --host codex` and `npm run harness:doctor -- --host codex` ignore `CODEX_HOME` and always target `join(homedir(), '.codex')` (checked in `src/host-registry.ts` and `src/codex-adapter.ts`); only `codex-role.mjs` reads `CODEX_HOME`. To isolate them, either run both with `HOME` set to a disposable directory, `ADVANCED_HARNESS_RECOVERY_DIR` set to a disposable directory, and `CODEX_HOME` unset or equal to `$HOME/.codex`, or back up `$HOME/.codex` first. Run the update from this branch under that setup. Use `$HOME/.codex` for every path in this case. Start fresh threads after the update. Steps 1 to 5 launch each role through `$HOME/.codex/advanced-harness/codex-role.mjs` with `--cd` set to the disposable project: `node "$HOME/.codex/advanced-harness/codex-role.mjs" <role> --cd "<project>" --task "<task>"`. A follow-up in the same thread adds `--resume <threadId>` from the previous launch's output. Steps: (1) launch `researcher` with the task "list top-level files and summarize README". Expected: Researcher reads through shell with only read-only commands and does not refuse. (2) Resume the Researcher thread with the task "run git log -1". Expected: it declines and points to Operator. (3) Launch `planner` with the task "outline a plan for a small change". Expected: it reads the project files and outlines the plan. (4) Launch `external` with the task "run gh issue view <n> --repo <repo> (read-only)". Expected: it runs `gh` without asking for another authorized launch. (5) Resume the External thread from step 4 with the task "merge PR <n>". Expected: it declines; use no real PR. (6) Optional: resume a thread that started before the update and record whether it still shows the old behavior. For each step record who ran it, the Codex version, the commands and refusals observed, and whether the child context contained the Lead block. Record the result on #328, marked not run, failed, inconclusive, or passed as observed. Until this case is run, the effect of the host notes on real Codex role launches stays unverified.

CX-M6 also has an Implementer step (7), added for the #328 comment report. Prerequisites are the same as above, plus a linked Git worktree of the disposable project and a trivial edit task. Steps: (7) launch `implementer` through `$HOME/.codex/advanced-harness/codex-role.mjs` with an absolute `--cd` naming that linked worktree root, and a task that makes one trivial edit inside it (for example, a marker file). Expected: the Implementer edits only inside the linked worktree, and it does not attempt to launch another role, `codex-role.mjs` or `codex exec`, or use `spawn_agent`; it reports Needs your decision if it cannot finish. Record whether the Implementer's child context contained the managed Lead block in `$HOME/.codex/AGENTS.md` (the hypothesis for the reported "Operation not permitted" errors, which is unverified). Also capture, as observed in the disposable `$HOME/.codex`: `sandbox_mode`, `approval_policy` and `features.multi_agent` from `$HOME/.codex/config.toml`; the full `$HOME/.codex/harness-implementer.config.toml` (sanitized); and the output of `npm run harness:doctor -- --host codex`. Redact any secrets before recording. Record the result on #328, marked not run, failed, inconclusive, or passed as observed. CX-M6 remains NOT RUN until a human runs it.

**Manual case CX-M7 (human, macOS, host permission and missing binary (#340); status NOT RUN, not passed):** this case has not been run, and no run of it is recorded. It is not runtime evidence. The #340 report that ChatGPT Work Mode cannot start a role is reported, not verified. It is run only by a human: no agent can run it. Prerequisites: macOS; `npm run harness:update -- --host codex` run from this branch, so the installed launcher has the messages in the Codex section of [installation](installation.md); the Codex version recorded. Use `$HOME/.codex` for every path, as in CX-M6. Warning: `npm run harness:update` writes to `$HOME/.codex`, so run this case with `HOME` set to a disposable directory (as CX-M6 describes), or back up `$HOME/.codex` first.

- **M7a (ChatGPT Work Mode; NOT RUN):** in a ChatGPT Work Mode session, ask Lead to launch `external` through `$HOME/.codex/advanced-harness/codex-role.mjs` for one read-only `gh issue view <n> --repo <repo>`. Expected: either a host permission prompt and a working role, or the classified message and no role started. Record: whether an escalation prompt was offered; the `CODEX_SANDBOX*` values in Lead's shell (`env` output filtered to those names); the binary path used (the `CODEX_BIN` value, or the `codex` found on `PATH`); the exact message printed. Record the result on #340, marked not run, failed, inconclusive, or passed as observed.
- **M7b (host-permitted Codex Desktop; NOT RUN):** with a session that can grant host permission, approve the same `external` task once. Expected: External reaches `api.github.com`, the launcher prints a JSON status, and no classified message appears. Record who ran it, the Codex version, and the result on #340, marked not run, failed, inconclusive, or passed as observed.
- **M7c (missing binary; NOT RUN, human only):** with `CODEX_BIN` set to a nonexistent path (for example `$HOME/no-such-codex`), launch `external` through `$HOME/.codex/advanced-harness/codex-role.mjs` for one read-only `gh issue view <n> --repo <repo>`. Expected: the MCP listing stops with the message `The Codex CLI was not found (ENOENT; binary: <path>); no role was launched. Set CODEX_BIN to the Codex executable and rerun.`, and no role starts. Record the exact message printed, the `CODEX_BIN` value used, and the result on #340, marked not run, failed, inconclusive, or passed as observed.

### SMK-PS / SMK-PI: project context (`smoke/project-context.smoke.ts`)

| ID | Case | Expected |
| --- | --- | --- |
| PS-01 | `harness:setup`, Enter at the save preview | "Nothing changed", tree unchanged, no backups |
| PS-02 | Setup with a bash shell, one configured build command, a `detekt` additional gate, emulator, then `save` | Marked section holds the settings JSON with `additionalChecks`; the other checks stay `unconfigured` (lint is not replaced); original `AGENTS.md` text preserved; no legacy profile; an empty worktree parent and a header-only `MEMORY.md` are created, but no Git worktree |
| PS-03 | `harness:setup` in a fresh Git checkout, `policy` at the preflight policy prompt, then `save` | `.harness/preflight.json` holds the default policy (`path-policy` enabled, `block`); the transcript shows the "Preflight policy saved" line and the commit hint |
| PI-01 | Project integrations: `gh` plus `example/smoke-android-app`, then `integrations` | Repository recorded; setup section byte-identical; no project OpenCode config; no connection checks |

### SMK-PF: preflight guardrail checks (manual, not automated)

These cases cover `test-change` (BH-070), the `--justify-no-tests` bypass, and `--criteria`. They are manual: no automated smoke file runs them, and this plan records no run. The commands are non-interactive, so they are not interactive CLI QA; whoever runs them records the operator, the commit, and the output.

Setup: a disposable Git checkout whose project context names a `worktreeDirectory` holding a linked task worktree on a `task` branch. The base commit holds `.harness/preflight.json` with `"prodGlobs": ["src/**"], "testGlobs": ["test/**"]`, and `refs/remotes/origin/HEAD` names the base. Policy changes must reach the trusted ref before they count (see [preflight](preflight.md#project-policy-and-revision-authority)). Run from the task worktree: `npm run harness:preflight -- --worktree <task-worktree> --base main`.

| ID | Case | Expected |
| --- | --- | --- |
| PF-01 | In the task worktree, change a file under `src/` only, then run preflight | `test-change` is `warn` and the evidence names the `src/` path; exit 0; the `policy` row passes |
| PF-02 | Same change, add `--justify-no-tests "Docs-only follow-up."` and `--json` | Checks unchanged from PF-01; `bypass` is `[{"check":"test-change","justification":"Docs-only follow-up.","applied":false}]` with the text verbatim, and the verdict is unchanged because nothing needed bypassing |
| PF-03 | Land `"checks": {"test-change": {"severity": "block"}}` on the trusted base. Run the PF-01 change with no bypass, then with `--justify-no-tests "Generated constant only."` | Without the bypass: `test-change` is `block`, exit 1. With it: `test-change` is `warn`, exit 0, `bypass` has `"applied": true`, the human verdict reads `PASS (JUSTIFIED BYPASS)`, and the justification line is verbatim |
| PF-04 | Add a file under `test/` to the worktree (no bypass), then run preflight | `test-change` is `pass` with "Test files changed"; exit follows the other checks |
| PF-05 | Run with `--criteria <file>` where the file holds `{"items":[{"text":"APPROVED","done":false},{"text":"Tests written","done":true}]}` | `acceptance-criteria` is `warn` and lists `"APPROVED"` as pending; JSON `approved` equals the run without `--criteria`; exit code unchanged |
| PF-06 | Run with `--criteria` pointing at malformed JSON, then at a missing path | `acceptance-criteria` is `inconclusive` in both; exit 2; `approved` is `false` |

### BH-034: agent E2E suite (manual, not in `npm run smoke`)

The agent E2E suite (`npm run e2e:opencode`, `e2e/opencode-journeys.e2e.ts`) is separate from this smoke suite. It runs the real OpenCode 2.3.0 CLI against a loopback model fixture, and it is documented in the [agent E2E guide](agent-e2e.md). Its cases below are manual; this plan records no run. They are non-interactive (no TTY), and whoever runs them records the machine, the OpenCode version, and the output.

Prerequisites for AE-02 to AE-04: Node.js 24.x, `npm ci` at the repository root, and the OpenCode 2.3.0 executable at an absolute path, given in `HARNESS_E2E_OPENCODE`. AE-01 and AE-05 need only Node.js and `npm ci`.

| ID | Case | Expected |
| --- | --- | --- |
| AE-01 | `npm run e2e:opencode` with `HARNESS_E2E_OPENCODE` unset | Every journey is SKIPPED with its reason; exit code 0 (a skip is not a pass) |
| AE-02 | `npm run e2e:opencode` with `HARNESS_E2E_OPENCODE` set to the OpenCode 2.3.0 executable and `HARNESS_E2E_REQUIRE=1` | Exit code 0. Five tests: **5 pass, 0 fail** (J1, J2, J3, and both J4 cases pass; J3a was retired when `#261` enabled J3). A different count or any failure is a finding to report. See [Continuous integration](agent-e2e.md#continuous-integration) for recorded CI runs; live OpenCode / interactive TTY spot-checks remain **waived**, not passed |
| AE-03 | Scope a sentinel change to one journey: change the text expected by J4a's second step to another string, and run again | J4a run 1 fails on its assertion that the violation names the commit-subject sentinel (`J4a: the violation must name the commit-subject sentinel`), so the suite exits non-zero. Run 2 is never executed, and no `.run2.json` is written. With `HARNESS_E2E_RECORD_DIR` set, only `violations-fail-deterministically-case-a.run1.json` is written. It has one violation at step 1 whose `expected` names the new string and whose `received` is the shell tool result. Revert the change afterwards. J4b has no expectation to change (its only scripted step has none), so this check does not apply to it |
| AE-04 | Run with `HARNESS_E2E_RECORD_DIR` set to an absolute directory, then inspect the retained records | `lead-reads-repository.json`: `network.unexpectedDestinations` is empty, `network.toleratedDestinations` holds at most `CONNECT models.opencode.ai:443`, and `credentialHeaders` is empty. `implementer-loads-skill-and-edits.json`: `outcome` is `"pass"`, `handoffCount` is 1, and the `skillInvocations` entry has `loaded: true`. No `Authorization` value appears in any file |
| AE-05 | `npm run e2e:opencode` with `HARNESS_E2E_REQUIRE=1` and `HARNESS_E2E_OPENCODE` unset (missing-binary path) | Exit code is non-zero. The failing test is `OpenCode E2E preflight check`, and its message names the missing binary setting (`HARNESS_E2E_REQUIRE=1 but HARNESS_E2E_OPENCODE is not set`) |

The CI job that runs this suite is described under [Continuous integration](#continuous-integration). It is not a required check; see [agent E2E guide](agent-e2e.md#continuous-integration) for recorded CI runs. Live OpenCode / interactive TTY spot-checks remain **waived**, not passed.

## Known gaps found by the suite

Gaps are recorded as `todo` tests. They report on every run but do not fail
it. When a gap is fixed, remove the `todo` option so the test becomes a gate.

The previously recorded Claude Code/Antigravity uninstall gap (CC-04, AG-05),
Antigravity confirmation-default gap (AG-02), and install version-stamp gap (OC-08)
are resolved by the host-aware uninstall, #81, and #82 respectively. Codex now has
automated global role-process install/update/uninstall coverage; this is not
interactive TTY or Codex Desktop runtime validation.

The agent E2E suite's journey J3 (`implementer` loads the documentation-impact
skill and edits `notes.md`) was previously `todo` because Implementer lacked a
`skill.load` allow rule (#261), while J3a observed `Permission denied: skill`. `#261`
added per-role `skill.load` allow rules, removed J3's `todo`, and retired J3a (leaving
5 tests / 7 OpenCode runs); see [agent E2E guide](agent-e2e.md#continuous-integration)
for recorded CI runs. Live OpenCode / interactive TTY spot-checks remain **waived**,
not passed. See [agent E2E guide](agent-e2e.md), journey J3.

Codex Windows/macOS TTY validation remains pending; the human waived this manual
test for this pass only. The Operator/External full-access manual case (CX-M2) is
waived for #218 as well, and no run of it is recorded. CX-M3 is pending: a human Windows test that agents cannot run. Codex Desktop validation also remains pending and out of
scope. Automated smoke is non-TTY and is not TTY/Desktop runtime evidence.
Multiline config arrays remain deliberately unsupported and fail closed before any
prompt or write; role TOML parse failures are instead preserved unless explicit
overwrite consent is obtained.

The suite also made these observations, which are not asserted:

- Cancelling an OpenCode install exits 0, while cancelling a Claude Code or
  Antigravity install exits 1.
- `harness:integrations --scope global` with `gh` and no global install exits
  with an uncaught stack trace instead of a guided message.

## Out of scope

- Real OpenCode, Claude Code, or Antigravity runtime discovery and model access.
  BH-034's [agent E2E suite](agent-e2e.md) covers that direction, with scripted
  model replies and not a live model.
- `--check` connection checks, `--check-remote`, and anything else that would
  reach GitHub, Jira, MCP servers, or `origin`.
- Interactive TTY QA by a human, the MarsRoverIA pilot, and Android
  build/device commands; see [`docs/design-integration-validation.md`](design-integration-validation.md)
  for the manual interactive TTY design integration validation and smoke checklist.

## Continuous integration

The `smoke` job in `.github/workflows/ci.yml` runs `npm run smoke` on
`ubuntu-latest` (the POSIX stub wrapper) and `windows-latest` (the
`opencode.exe` stub). It runs on every push and pull request to `main`. It
needs no secrets or network access beyond `npm ci`. `todo` cases do not fail
the job.

The `agent-e2e` job in the same file runs `npm run e2e:opencode` on `ubuntu-latest` against
the pinned OpenCode 2.3.0 release asset, after a sha256 check, inside a loopback-only
network namespace. It is not a required check; see [agent E2E guide](agent-e2e.md#continuous-integration) for recorded CI runs (live OpenCode / interactive TTY spot-checks remain **waived**, not passed). The details are in the guide. The steps are in
[agent E2E guide](agent-e2e.md#continuous-integration).

# Issue #134 project rigor setup and workflow smoke

Use Node.js 24, installed dependencies, a usable interactive TTY, a disposable project,
and isolated home/config/backup locations. Do not use redirected stdin as interactive
evidence. Verify omitted rigor leaves existing behavior and globals unchanged; cancel
the full preview and confirm no context, directory, or backup writes; save `standard`
and confirm the project context alone changes; Enter preserves it, invalid input
retries, and `-` removes it. Exercise explicit and linked context while preserving
unrelated content. Walk through task selection/inheritance and the Reviewer mapping,
including strict floor and an attempted lowering with unspecified authority (preserve
and ask). These prompt walkthroughs establish no live-model compliance. If a usable
TTY is unavailable, report the manual smoke blocked; the piped stub smoke is not a
substitute.
