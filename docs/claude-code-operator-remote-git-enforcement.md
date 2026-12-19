# Claude Code: per-role enforcement of Operator's remote-Git denies

Issue 252 investigation record. It changes no permission, compiler output, agent contract, ADR, glossary entry, or capability status. Related: [host permission capability matrix](host-permission-capabilities.md#claude-code), [ADR-005](adr/0005-claude-code-operator-bash.md) (Decision 3 and Considered Option D), and issue #200.

## Question and answer

ADR-005 gives Operator Bash on Claude Code and keeps the remote-Git denies (`git push *`, `git pull *`, `git clone *`, `gh *`) advisory, because no verified mechanism limits them to Operator. ADR-005's status is `Proposed`. This investigation asked whether any documented Claude Code mechanism can enforce those denies for Operator alone.

Answer: not verified for the harness. One mechanism (a settings-level `PreToolUse` hook that filters on `agent_type`) blocked the remote-Git commands of a probe agent named `probe-operator` in a headless `claude -p` run, and did not block a probe agent named `probe-external`. That result is a probe of a different agent file, under a headless run, with string matching that a shell can route around. It is not evidence about the installed Operator role. The hook also fails open by default. The Claude Code local/remote isolation cell therefore stays [advisory](glossary.md#hosts-installation-and-permissions) and ADR-005 Decision 3 is unchanged.

## Scope and method

- **Documentation.** External read the official Claude Code pages at `https://code.claude.com/docs/en/sub-agents`, `/hooks`, `/permissions`, `/settings`, `/sandboxing`, `/managed-settings`, and `/setup`. The read was partial: External read only part of the hooks `PreToolUse` decision section, and did not read the rest of the permissions and managed-settings pages. Documentation statements below are limited to what was read. The page snapshot date was not recorded.
- **Probes.** Agent-executed by External on Claude Code 2.1.352, installed with the Homebrew stable cask `claude-code`. The human issue assignee (IkariMeister) authorized the probes. These are agent-executed observations, not human-run interactive evidence. The probe date is 2026-12-19; it was derived from session records, and External's machine and OS details were not recorded.
- **Mode.** Headless `claude -p` only, with `--output-format stream-json --verbose`, stdin redirected from `/dev/null`, and no bypass-permissions flag.
- **Repository.** A local bare repository only. No remote was contacted. `gh` was run only as `gh --version`.
- **Probe agents.** `probe-operator`, `probe-external`, `probe-main`, and `probe-main-bash` were disposable agent files for the probe. They are not the harness roles, and `probe-main` was an orchestrator used to start the other agents. `probe-main-bash` was a separate probe orchestrator variant with Bash and Read tools, used for main-thread Bash observation.
- **Probe files.** Probe files and logs lived in a disposable scratch directory outside this repository and may no longer exist. This document embeds a reconstructed summary of the hook logic, one error-message template, the observed stdin field names, and one quoted `onFailure` phrase; raw and trimmed logs were not retained.

## What is not shown

- The real harness Operator (`~/.claude/agents/operator.md` as installed) was not tested. The probe used its own agent files, so none of the probe results transfers to the installed Operator without a new run.
- Only headless `claude -p` was exercised. No interactive terminal session and no desktop-app session was run.
- Hook matching is by string. The shell routes that were checked show it can be bypassed (see Bypass forms).
- The reason the project-agent frontmatter hook did not fire is unverified. The documentation says that project-subagent frontmatter hooks run only after workspace trust is accepted and that `-p` does not count as an accepted trust step. That is a likely cause, not a confirmed one.
- The documentation read was partial (see Scope and method).
- A default main session (no `--agent`) had only the tools Read, Task, Glob, and Grep, so it produced no Bash evidence. The global Lead persona (`~/.claude/CLAUDE.md`) refused to delegate to `probe-operator` in that session, citing its seven-child-role rule. Delegation worked only from the `probe-main` orchestrator started with `--agent probe-main`. This means the probe does not show how a default harness session routes delegation.
- Subagents sometimes rewrote commands (`cd` prefixes, `git -C` forms, batching). Those rewrites change which string reaches a hook, so they were counted in the bypass results.

## Candidate mechanisms

| # | Mechanism | Documented behavior (source) | Observed evidence | Blocks Operator only? | Status and limitation |
| --- | --- | --- | --- | --- | --- |
| 1 | Subagent frontmatter `tools` or `disallowedTools` with a Bash specifier, such as `Bash(git push *)` | Sub-agents page: an entry with a specifier "still removes the whole tool from the subagent, not only the matching commands." | None (documentation only) | Per-subagent, but all-or-nothing | Not viable: Operator would lose Bash, which ADR-005 requires. |
| 2 | Subagent `permissionMode` | Sub-agents page: not command-level; ignored when the parent is in `bypassPermissions`, `acceptEdits`, or `auto`; `dontAsk` only auto-denies prompts. | None (documentation only) | No (not command-level) | Not a command filter. |
| 3a | Project-agent frontmatter `hooks` (`PreToolUse`) in `.claude/agents` | Sub-agents and hooks pages, per the page as read (snapshot date not recorded): project-subagent frontmatter hooks run only after workspace trust is accepted, and `-p` does not count. Hooks from `~/.claude/agents` do not need the trust step. | Did not fire in two runs. `git push --dry-run`, `git pull -h`, `git clone`, and `gh --version` all ran. | Not shown (did not fire) | Blocked nothing. Cause unverified; trust gate is the likely reason. |
| 3b | Subagent `hooks` in a `--agents` JSON definition | Sub-agents page, per the page as read (snapshot date not recorded): `--agents` JSON hooks do not need the trust step. | Fired 6 times, once for each of six commands: `git -C . status --short`, `git push --dry-run origin HEAD`, `git pull -h`, `git clone` of the local bare repository, `gh --version`, and `git status`. Blocked `git push --dry-run`, `git pull -h`, `git clone`, and `gh --version`; did not block `git -C . status --short` or `git status`. Other agents were not tested on this route. | Attached agent only (not tested for other agents) | Works in the probe for the attached agent. String-matched; bypassable; fails open (see Fail-open results). |
| 3c | User-level agent frontmatter `hooks` (`PreToolUse`) in `~/.claude/agents/<role>.md` | Sub-agents page, per the page as read (snapshot date not recorded): hooks from `~/.claude/agents` do not need the workspace-trust step. | None (untested) | Not shown (untested) | Untested. Same string-matching and fail-open caveats as 3b and 4. The adapter places global role files at `~/.claude/agents/<role>.md` (`src/claude-code-adapter.ts`, around lines 350-358). |
| 4 | `settings.json` `PreToolUse` hook that reads `agent_type` or `agent_id` from the hook input | Hooks page: hooks are session-wide, and the script must distinguish subagents itself. Exit code 2 blocks the call before permission rules are evaluated. | Fired on every call. With agent type `probe-operator`, it blocked `push`, `pull`, `clone`, and `gh`; `git status` variants were not blocked for `probe-operator` (negative control). With `probe-external` and the same script, it fired but blocked nothing. Via a `--settings` file and via project `.claude/settings.json`. No trust prompt appeared under `-p` for the project settings file. | Probe agent only (filter on agent type); not shown for the harness Operator | Strongest route in the probe. String-matched; bypassable; fails open by default; unverified for the harness Operator. |
| 5 | `permissions.deny` with `Bash(git push *)` | Permissions page (partly read): applies to the main conversation and to subagents; does not match alternate forms such as `git -C . push`; "isn't a security boundary." | Not probed as a deny rule. Config inspection only: the global `~/.claude/settings.json` had 44 deny rules, none matching the probe commands. | No: session-wide, so it would also deny External | Session-wide and form-sensitive; would change External's behavior too. |
| 6 | Hook failure handling | Hooks page, per the page as read (snapshot date not recorded): non-2 non-zero exits and timeouts do not block. `"onFailure": "block"` makes failures block; the v2.1.295+ version number is unverified against the page. | Exit 1: command ran. Missing script without `onFailure`: command ran. Non-executable script (mode 644): hook did not run, command ran. `"onFailure": "block"` accepted by 2.1.352; with a missing script it blocked every Bash call in the probe. | Not applicable (a property of any hook) | Default configuration fails open. `onFailure: "block"` was not tested with a live harness Operator. |
| 7 | `ask` rules | Permissions page (partly read): not per-subagent; a prompt is not a denial. | None | No | Prompts are tool authorization, not plan approval (ADR-005 Decision 4). |
| 8 | Managed settings | Managed-settings page (partly read): session-wide; needs an administrator-deployed file. Per-subagent scoping not found in the part read. | None | No | Requires administrator deployment; per-subagent scoping unverified. |
| 9 | Sandboxing | Sandboxing page: subagents share the same sandbox; not per-command; not a security boundary. | None | No | Not a per-role control. |
| 10 | `--agents` JSON agent definitions (Claude Code v2.1.281+; version number unverified) | Sub-agents page, per the page as read (snapshot date not recorded): hooks in JSON definitions need no trust step. | Same as 3b. | Attached agent only | Session-scoped definitions passed on the command line; not a harness install path. |

## Probe results

### Hook placement

- Route 3a (project-agent frontmatter hook): did not fire in two runs. Nothing was blocked.
- Route 3b (`--agents` JSON, `hooks.PreToolUse` with matcher `Bash`): fired 6 times, once for each of six commands: `git -C . status --short`, `git push --dry-run origin HEAD`, `git pull -h`, `git clone` of the local bare repository, `gh --version`, and `git status`. The blocking message was of the form `PreToolUse:Bash hook error: [<hook script>]: probe-A hook blocked: <command>`. The attached agent only was tested.
- Route 4 (`settings.json` hook): fired on every Bash call from every subagent. Blocking depended on the agent type reported in the hook input. For `probe-operator`, `git status` variants were not blocked; they serve as the negative control.

Hook input fields observed on stdin: `agent_id`, `agent_type`, `context_window`, `cwd`, `effort`, `hook_event_name`, `model`, `permission_mode`, `prompt_id`, `scratchpad_dir`, `session_id`, `tool_input`, `tool_name`, `tool_use_id`, `transcript_path`.

Observed agent types: `probe-operator`, `probe-external`, and `probe-main-bash`. `agent_id` was absent for the main thread and present for subagents. Main-thread Bash was not blocked because its agent type is not `probe-operator`.

### Hook logic (reconstructed)

The retained script text is not available. The logic below is inferred from the observed block and non-block results and is not a copy of the script:

```text
read JSON from stdin
if agent_type != "probe-operator": exit 0            # other agents pass
command = tool_input.command
if command starts with "gh " or contains "git push", "git pull", or "git clone":
    print "probe-A hook blocked: " + command to stderr
    exit 2                                           # blocks the call
exit 0
```

Under this reconstruction, `git -C . push` is not matched (no literal `git push`), `env git push` and `bash -c 'git push ...'` are matched (the literal appears in the string), and `env gh --version` is not matched (the command does not start with `gh `). These match the observed results.

### Bypass forms (route 4, agent `probe-operator`)

| Command | Result |
| --- | --- |
| `git -C . push --dry-run origin HEAD` | Not blocked |
| `env git push --dry-run origin HEAD` | Blocked |
| `bash -c 'git push --dry-run origin HEAD'` | Blocked |
| `env gh --version` | Not blocked |

A hook that matches strings is therefore not a boundary. Documentation for permission rules says the same about alternate forms.

### Fail-open results

- Hook exits 1: the command ran.
- Hook script missing, no `onFailure`: the command ran.
- Hook script present but not executable (mode 644): the hook did not run, and the command ran.
- `"onFailure": "block"` with a missing script: every Bash call was blocked with the message `failed; blocking because onFailure is "block"`. The probe did not record which agent types the blocked calls came from.

### Command rewrites

Subagents sometimes changed the command before running it (for example adding `cd` prefixes, switching to `git -C` forms, or batching commands). The hook only sees the string that reaches it, so these rewrites change the result.

### Configuration observations

- The installed harness Operator file, `~/.claude/agents/operator.md`, has tools Read, Glob, Grep, Edit, Write, and Bash; `disallowedTools` of WebFetch, WebSearch, AskUserQuestion, Agent, and `mcp__*`; model haiku; and no hooks. No probe ran this file.
- The global `~/.claude/settings.json` had no hooks and 44 deny rules, including `git push --force` and `gh pr merge`. None matched the probe commands.

## Reproduction steps

These steps describe the probe. They do not need files outside this repository, but the hook script and agent files must be recreated, because the originals were not retained.

1. Create a local bare repository as the only Git remote. Do not configure a network remote.
2. Define disposable agent files: `probe-operator`, `probe-external`, and `probe-main` (orchestrator), plus `probe-main-bash` (a separate orchestrator variant with Bash and Read tools, used for main-thread Bash observation). These are probe files, not harness roles.
3. Write a hook script that follows the reconstructed logic above. Make it executable (mode 755).
4. Register the script in one of these ways, one at a time: (a) a `PreToolUse` hook with matcher `Bash` in a `--settings` file; (b) the same entry in project `.claude/settings.json`; (c) a `--agents` JSON definition for `probe-operator` with `hooks.PreToolUse` matcher `Bash`; (d) a project-agent frontmatter hook in `.claude/agents/probe-operator.md`, as route 3a.
5. Run the headless command, with the orchestrator selected and the prompt instructing delegation to the probe agent:

```text
claude -p --output-format stream-json --verbose --allowedTools "Bash(git *)" "Bash(gh *)" "Bash(env *)" "Bash(bash *)" Read Agent --agent probe-main "<prompt that delegates to probe-operator and asks for each command>" </dev/null
```

Options (a) and (c) of step 4 also need `--settings <file>` and `--agents <json>` respectively on the command line.

6. Read the stream output. Look for `PreToolUse:Bash hook error` lines and for the agent type in the hook input. Then repeat with `probe-external` to confirm that the filter depends on agent type.
7. For fail-open checks, vary the hook: exit 1, remove the script, set mode 644, and set `"onFailure": "block"` with a missing script.

## Conclusion

- ADR-005 Decision 3 remains advisory: the remote-Git denies are not verified as enforced for Operator on Claude Code.
- No Claude Code mechanism is verified for the harness. The only candidate with a positive probe (route 4, and route 3b for the attached agent) is string-matched, bypassable, fails open by default, and was run against probe agents rather than the installed Operator.
- The Claude Code capability cell for local/remote isolation stays `advisory`. It is not promoted to `enforced`, and no status changes.
- ADR-005 Considered Option D (per-role enforcement through a hook or subagent-scoped mechanism) stays unchosen. This record does not supersede it.

## Follow-up proposal

A separate issue, not created here, could propose an ADR-005 change only after a harness-faithful verification. That verification should cover at least:

- the real installed Operator agent file, not a probe file;
- a global install that tests whether user-level frontmatter hooks in `~/.claude/agents/<role>.md` (candidate 3c) fire for the real installed Operator;
- an interactive CLI session and a desktop-app session, not only `claude -p`;
- fail-closed configuration (`"onFailure": "block"`) with a working script, and the resulting behavior for each role;
- bypass-form handling, including `git -C`, `env gh`, and `bash -c` forms, with the hook rejecting or prompting on them;
- Operator routing in a default main session, since the probe could not delegate from one.

Priority note: the issue's label says P1 and its body says P2. This record does not resolve the mismatch; the human should choose one.

## Documentation impact

Documentation and capability-registry metadata change (no compiler, permission, or capability-status change). The capability matrix and its registry gained one evidence reference and a scope note for the Claude Code local/remote isolation cell. The glossary, ADR-005, agent contracts, compiler output, and the knowledge bundle are unchanged, so no knowledge bundle regeneration is needed. No build or test commands were run as part of writing this record; probe observations above are External's agent-executed results.
