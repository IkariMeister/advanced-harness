# Hook-based pre-implementation plan-approval guard investigation

**Issue:** [#301](https://github.com/IkariMeister/advanced-harness/issues/301)
**Related:** [#275](https://github.com/IkariMeister/advanced-harness/issues/275) (Antigravity starts implementing before explicit plan approval), [ADR-002](adr/0002-consolidate-agent-responsibilities.md), [ADR-005](adr/0005-claude-code-operator-bash.md), [ADR-006](adr/0006-codex-operator-external-full-access.md), [ADR-017](adr/0017-antigravity-native-plugin-packaging.md)
**Scope:** Research-only investigation. No live host permissions, hooks, or adapter/compiler code were modified.

## Context and problem

Workflow phase ordering in Advanced Harness relies on the mandatory conversational [plan-approval gate](glossary.md#workflow-and-tracking): Lead presents the plan and smoke plan and waits for explicit human approval before any implementation edits or dependency installs.

As observed in [#275](https://github.com/IkariMeister/advanced-harness/issues/275), an agent can treat user scoping or design clarifications as implicit authorization and begin editing files early. Issue #301 evaluates whether host-native hooks (such as Antigravity `PreToolUse` or Claude Code `PreToolUse`) can provide a lightweight phase-order guardrail that blocks implementation file writes until a task-scoped plan-approval marker is recorded—without breaking read-only research or Operator setup.

Per [README.md](../README.md#current-direction-and-status), Advanced Harness has no separate harness host, approval terminal, custom IPC, approval-token system, or SQLite workflow engine. Approval remains a conversational workflow rule, not an independently enforced security boundary.

## Evidence classification

Every claim below distinguishes:

- **Observed (repo):** behavior recorded in repository source, regression tests, or previously attributed probe reports.
- **Observed (local CLI version check, 2026-12-29):** read-only version output from this environment (`opencode v2.5.1`, `claude 2.1.352 (Claude Code)`, `codex` not installed).
- **Documentation (external, unverified live; search snapshot 2026-12-29):** vendor docs, GitHub issues, and community guides linked directly below without modifying live host configs or running new live hook probes.
- **Unverified:** not yet demonstrated live in this harness; never promoted to `enforced`.

## Per-host evaluation

| Host | Current harness mechanism | Hook capability (status) | Task-scoped marker feasibility | Key limitations & bypasses |
| --- | --- | --- | --- | --- |
| **Antigravity** | Active `PreToolUse` `hooks.json` compiled by `src/antigravity-compiler.ts` and deployed by `src/antigravity-adapter.ts` using an **absolute** `guardScriptPath` to `antigravity-merge-guard.mjs` (`./scripts/antigravity-merge-guard.mjs` is proposed in ADR-017); declarative child `tools` allowlists | `PreToolUse` implemented in repo (**observed, repo**); `write_file`/`edit_file` payloads **unverified** ([guardrail-validation.md](guardrail-validation.md)) | **Partial / risky** — file-tool payloads and role identity are not verified live; gating write tools without role identity could interfere with approved setup writes | Host `PreToolUse` is **reported to fail open (unverified)** on hook error, timeout, or non-zero exit; current generated guard's `catch` returns `allow` on stdin parse errors (**verified in repo source**); `run_command` can modify files outside file tools; Windows `#94` quoting constraint; no documented `agent_type` field in `PreToolUse` payload |
| **Claude Code** | Static `.claude/agents/<role>.md` `tools`/`disallowedTools` and `.claude/settings.json` `permissions.{deny,ask,allow}`; no hooks emitted by adapter today | `PreToolUse` in `settings.json` (**observed, repo**, #252 probe on `2.1.352` under `claude -p`, agent-executed) | **Technically feasible as advisory guardrail** — observed payload includes `agent_type`, `agent_id`, `session_id`, `tool_name`, `tool_input`, `cwd`, `transcript_path` (15 fields total; see below) | Fails open by default unless `"onFailure": "block"` is set (`v2.1.295+` unverified against page; command/http/mcp_tool only); project-agent frontmatter hooks did not fire under `-p`; `Bash` string-matching is bypassable; interactive CLI/Desktop and `Edit`/`Write`/`MultiEdit`/`NotebookEdit` hook behavior not yet probed in repo |
| **OpenCode** | Static per-role `allow`/`ask`/`deny` arrays compiled with `ordered-last-match` (`src/opencode-role-compiler.ts`); no plugin hooks emitted by adapter | Plugin hooks `tool.execute.before` / `ctx.tool.hook("execute.before", ...)` (**documentation, external, unverified live** against installed `opencode v2.5.1`; snapshot 2026-12-29) | **Unverified** — docs describe throwing an `Error` to abort tool execution for V1 (`tool.execute.before`), while V2 (`ctx.tool.hook("execute.before", ...)`) abort behavior remains unverified on `opencode v2.5.1`; role/session metadata and interaction with `allow`/`ask`/`deny` are also unverified in this repo | Static permission rules cannot check a dynamic marker file; shell/Code Mode routes can bypass file-tool-only checks; plugin load order and runtime error handling are unverified live |
| **Codex** | Per-role `codex exec` processes with `sandbox_mode` (`read-only` / `workspace-write` / `danger-full-access`), `approval_policy = "never"`, and `prefix_rule` (`src/codex-adapter.ts`, [ADR-006](adr/0006-codex-operator-external-full-access.md)); no hooks emitted by adapter | CLI `PreToolUse` hooks (`hooks.json` / `[hooks]` in `config.toml`, trust gated by `/hooks`; exact minimum CLI version is an open question) (**documentation, external, unverified live**; snapshot 2026-12-29; `codex` not installed in this environment) | **Unverified** — docs describe stdin JSON and exit `2` / `{"decision":"block"}`, but trust model, Desktop parity, and role/session payload fields are unverified | `operator` and `external` run with `danger-full-access`; `prefix_rule` enforcement under `danger-full-access` is unverified; repo/project hooks require explicit trust approval (`/hooks`) unless bypassed with `--dangerously-bypass-hook-trust` |

### Detailed notes by host

#### Antigravity

- **Observed (repo):**
  - `src/antigravity-compiler.ts` compiles `hooks.json` registering a `PreToolUse` hook for `run_command` and `read_file|write_file|edit_file`, and `src/antigravity-adapter.ts` deploys it using an **absolute** `guardScriptPath` (`<project>/.agents/scripts/antigravity-merge-guard.mjs` or `~/.gemini/config/scripts/antigravity-merge-guard.mjs`). The relative `./scripts/antigravity-merge-guard.mjs` form belongs to the proposed plugin packaging layout in [ADR-017](adr/0017-antigravity-native-plugin-packaging.md).
  - In `evaluatePreToolUse` (`src/antigravity-compiler.ts`), the generated guard inspects `toolCall.name` and `toolCall.args.CommandLine` for `run_command`, and also checks `toolCall.args.Path ?? args?.path ?? args?.filePath` via `isSensitivePath` for `read_file`, `write_file`, and `edit_file` (with live file-tool payload shape unverified). Its `catch` block returns `allow` on stdin parse errors.
  - `docs/guardrail-validation.md` records file-tool hook payloads as `unverified`.
  - `SECURITY.md`, `docs/guardrail-validation.md`, and `docs/host-permission-capabilities.md` report that project/global `PreToolUse` hooks are **reported to fail open (unverified)** on hook error, timeout, or invalid JSON.
  - `src/antigravity-compiler.ts` carries a known Windows quoting/whitespace constraint (`#94`).
- **Documentation (external, unverified live; search snapshot 2026-12-29):**
  - Antigravity `PreToolUse` documentation ([hooks docs](https://antigravity.google/docs/hooks/), [plugin docs](https://antigravity.google/docs/build-plugins/)) describes stdin JSON with `hookEvent`, `session_id`, `toolCall`, and `workspace` (note: [ADR-017](adr/0017-antigravity-native-plugin-packaging.md) also notes `cwd` in its documented stdin summary), and stdout JSON `{"decision": "allow"}` or `{"decision": "deny", "reason": "..."}`.
  - The documented payload does **not** include an `agent_type` or subagent role identifier.
  - Runtime errors, timeouts, or non-zero exit codes are reported to fail open ([plugin docs](https://antigravity.google/docs/build-plugins/), community reports; unverified live in this repo); exiting `0` with empty stdout is reported to silently deny in [google-antigravity/antigravity-cli#2136](https://github.com/google-antigravity/antigravity-cli/issues/2136) (unverified live in this repo).
- **Implication for #301:** Antigravity is where `#275` occurred and the only host where the harness already ships a `PreToolUse` hook. However, without live verification of `write_file`/`edit_file` payloads and role identity, a marker-based hook cannot yet distinguish Lead/Implementer edits from authorized Operator actions cleanly, and it cannot stop shell-based edits via `run_command` without risking setup breakage.

#### Claude Code

- **Observed (repo & local version check):**
  - Local CLI reports `2.1.352 (Claude Code)`.
  - The `#252` probe ([claude-code-operator-remote-git-enforcement.md](claude-code-operator-remote-git-enforcement.md), agent-executed under headless `claude -p`, probe date `2026-12-19`, authorized by `IkariMeister`) tested disposable `probe-operator`, `probe-external`, and `probe-main-bash` agents (not installed harness roles) on `Bash` only (and did not record which agent types hit `onFailure: "block"`). It observed 15 `settings.json` `PreToolUse` stdin JSON fields: `agent_id`, `agent_type`, `context_window`, `cwd`, `effort`, `hook_event_name`, `model`, `permission_mode`, `prompt_id`, `scratchpad_dir`, `session_id`, `tool_input`, `tool_name`, `tool_use_id`, and `transcript_path`.
  - Exit code `2` blocked tool execution; `"onFailure": "block"` blocked when the hook script was missing.
  - Project-agent frontmatter hooks did **not** fire under `claude -p`.
  - Command string-matching was bypassable (`git -C`, `env gh`).
- **Documentation (external, unverified live; search snapshot 2026-12-29):**
  - Official hook documentation ([Claude Code hooks docs](https://code.claude.com/docs/en/hooks)) and the secondary guide ([claude-for.com fail-closed guide](https://claude-for.com/guides/how-do-i-make-claude-code-hooks-fail-closed)) report that `onFailure: "block"` applies to `command`, `http`, and `mcp_tool` hooks (not `prompt` or `agent` hooks); default is `"continue"` (fail open). The `v2.1.295+` version floor is reported by [claude-for.com](https://claude-for.com/guides/how-do-i-make-claude-code-hooks-fail-closed) and remains **unverified against the official docs/changelog** (open question, consistent with [claude-code-operator-remote-git-enforcement.md](claude-code-operator-remote-git-enforcement.md)).
- **Implication for #301:** Claude Code offers the richest observed hook metadata (`agent_type`, `session_id`, `onFailure: "block"`), making an opt-in accident-catching guardrail technically plausible. It still has not been probed interactively or across `Edit`/`Write`/`MultiEdit`/`NotebookEdit`, and cannot prevent shell-based writes or self-authored markers.

#### OpenCode

- **Observed (repo & local version check):**
  - Local CLI reports `opencode v2.5.1`.
  - The harness emits static per-role `allow`/`ask`/`deny` rules via `src/opencode-role-compiler.ts` and `src/capability-policy.ts`; no plugin hook is emitted.
- **Documentation (external, unverified live; search snapshot 2026-12-29):**
  - External OpenCode plugin docs/guides describe two hook styles: the V1 server hook `"tool.execute.before"` ([opencode-tutorial.com plugins guide](https://opencode-tutorial.com/en/docs/plugins)) and the V2 `ctx.tool.hook("execute.before", (event) => ...)` API ([open-code.ai server plugins docs](https://open-code.ai/en/docs/build/plugins/server)). Throwing an `Error` to abort tool execution is documented in [opencode-tutorial.com](https://opencode-tutorial.com/en/docs/plugins) and [boot.dev lesson](https://www.boot.dev/lessons/9ac30c7e-f905-4359-bc75-01962f950243) (for the V1 `"tool.execute.before"` hook; whether V2 `ctx.tool.hook("execute.before", ...)` has identical abort semantics on `opencode v2.5.1` is an open question).
- **Implication for #301:** Because plugin hooks are completely unverified live in this repository (and the harness configures static permissions for Researcher/Planner whose runtime enforcement remains `unverified` in [host-permission-capabilities.md](host-permission-capabilities.md)), OpenCode is not a good candidate for introducing a marker-based hook before a dedicated runtime probe.

#### Codex

- **Observed (repo & local version check):**
  - `codex` CLI is **not installed** in this environment.
  - The harness uses per-role `codex exec` processes (`src/codex-role-processes.ts`) with `sandbox_mode` (`read-only` for Researcher/Planner/Reviewer/QA, `workspace-write` for Implementer, `danger-full-access` for Operator/External per [ADR-006](adr/0006-codex-operator-external-full-access.md)), `approval_policy = "never"`, and `prefix_rule(..., decision = "forbidden")` (`src/codex-adapter.ts`).
- **Documentation (external, unverified live; search snapshot 2026-12-29):**
  - Official Codex hooks documentation ([learn.chatgpt.com hooks docs](https://learn.chatgpt.com/docs/hooks)) and community guides/issues ([openai/codex#30835](https://github.com/openai/codex/issues/30835), [openai/codex#32491](https://github.com/openai/codex/issues/32491), [symposium.dev Codex CLI notes](https://symposium.dev/design/agent-details/codex-cli.html), [forkit-mcp.com hooks guide](https://forkit-mcp.com/blog/codex-hooks-guide)) describe `PreToolUse` hooks in `hooks.json` or `[hooks]` inside `config.toml`, receiving JSON on stdin and accepting exit code `2` or `{"decision": "block", "reason": "..."}`. Exact minimum Codex CLI release version is not confirmed against release notes (open question).
  - Project/local hooks are reported gated by a trust model (`/hooks` review in [forkit-mcp.com](https://forkit-mcp.com/blog/codex-hooks-guide), or `--dangerously-bypass-hook-trust` discussed in [openai/codex#32491](https://github.com/openai/codex/issues/32491)).
- **Implication for #301:** Codex configures `sandbox_mode = "read-only"` profiles for read-only roles (runtime enforcement remains `unverified` in [host-permission-capabilities.md](host-permission-capabilities.md)). Without an installed CLI to verify `PreToolUse` payload fields, Desktop parity, and trust-prompt behavior, adding a marker-based hook is premature.

## Bypass limits (applies across all hosts)

A hook checking a task-scoped plan-approval marker file is a **lightweight accident-catching workflow guardrail, not a security boundary**:

1. **Conversational approval cannot be cryptographically authenticated by a local file.** If an agent has file-write or shell access (for example, Lead/Operator/Implementer), it can create or modify a marker file itself unless the marker is written exclusively by an out-of-band human-only process—which is outside the product scope defined in [README.md](../README.md#current-direction-and-status).
2. **Shell / command-tool indirect writes.** Blocking only dedicated file-edit tools (`write_file`, `edit_file`, `Edit`, `Write`) is bypassed by shell commands (`run_command`, `Bash`, `shell` using `sed -i`, `node -e`, `python3`, `git apply`, or shell redirects). Blocking all shell commands breaks Operator bootstrap, `git worktree` creation, and Reviewer/QA check execution.
3. **Fail-open host behavior.** Antigravity `PreToolUse` is **reported to fail open (unverified)** on runtime errors, timeouts, or non-zero exit codes (and the current generated guard's `catch` returns `allow` on stdin parse errors); Claude Code fails open unless `"onFailure": "block"` is explicitly configured.
4. **Role-identity and setup collisions.** Without verified per-role identity on every hook call, gating writes risks blocking legitimate setup or research steps.
5. **No promotion of `approvalTransition`.** None of the evidence above establishes host-enforced same-role approval transitions required by [ADR-002](adr/0002-consolidate-agent-responsibilities.md). All hosts keep their current matrix statuses (`advisory` on Antigravity; `unverified` on OpenCode, Claude Code, and Codex).

## Recommendation

1. **Keep the mandatory plan-approval gate as the authoritative conversational workflow rule.** Do **not** build a cross-host marker-based enforcement layer or separate approval-token system, and do **not** promote any `approvalTransition` status to `enforced`.
2. **Restrict any future hook-based guardrail exploration to Antigravity first (optional follow-up live probe),** because `#275` occurred on Antigravity and `hooks.json` `PreToolUse` is already deployed there:
   - Before writing an ADR or shipping any hook, open a **separate follow-up Antigravity live probe** issue (aligned with Stage 1 live probes in [ADR-017](adr/0017-antigravity-native-plugin-packaging.md), reusing the `pretooluse.log` capture procedure in [guardrail-validation.md](guardrail-validation.md)) to verify live `write_file`/`edit_file` `PreToolUse` payloads, whether any role/subagent identifier is present, and how empty stdout / error paths behave on the target Antigravity build.
   - If the probe shows `PreToolUse` cannot distinguish roles reliably, prefer tightening Lead/skill prompts (or advisory reminder hooks) over blocking writes.
3. **Defer hook-based plan-approval guards on Claude Code, OpenCode, and Codex:**
   - **Claude Code:** secondary candidate only if pre-approval drift actually occurs there, building on `#252` (`settings.json` `PreToolUse`, `agent_type`, `"onFailure": "block"`).
   - **OpenCode & Codex:** no marker-based hook for now; keep the configured static `allow`/`ask`/`deny` (OpenCode) and `sandbox_mode = "read-only"` (Codex) separation (runtime enforcement remains `unverified`) until live hook/plugin behavior is needed and verified.

## Acceptance criteria check

- Per-host findings recorded with observed repo/local evidence explicitly separated from external documentation (search snapshot `2026-12-29`) and unverified gaps. **No new live hook probes were executed on any of the four hosts** in this investigation (file-write gating remains `unverified` on all four; OpenCode, Codex, and Antigravity file tools have zero live hook evidence).
- Bypass limits documented honestly (hooks are workflow guardrails, not a sandbox or authenticated approval boundary).
- Recommendation explicitly states to keep the gate conversational/advisory cross-host and restrict any next step to an optional separate follow-up Antigravity live probe.
- No live host permissions, hooks, or adapter/compiler code modified.
