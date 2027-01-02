# Host permission capability matrix

This is BH-048 ([#123](https://github.com/IkariMeister/advanced-harness/issues/123))'s evidence baseline for the conditional role consolidation in [ADR-002](adr/0002-consolidate-agent-responsibilities.md). It describes the current harness mapping, not every feature a host might provide. No role consolidation or permission change is authorized by this matrix.

## Reading the statuses

| Status | Meaning |
| --- | --- |
| enforced | Evidence establishes that the host prevents the action within the stated scope. |
| advisory | Instructions or non-enforcing configuration express the boundary. |
| unsupported | The current host mapping cannot express the required boundary. |
| unverified | Evidence does not yet establish whether the boundary is enforced. |

These use the [glossary](glossary.md#hosts-installation-and-permissions). Static regression tests establish what the harness emits or diagnoses, not live enforcement. Installation health, configuration syntax, catalog presence, and conversational approval never upgrade a cell to enforced. No current cell establishes enforcement of an entire boundary; narrower native guards can still exist.

Each cell below records documentation, regression-test, or attributed live-run evidence. An advisory combined skills/MCP cell does not mean every tool route is advisory: it means the complete exposure requirement is not enforced. Read the scope for component limitations. Model routing means actual per-role binding, not just accepting an ID or displaying a catalog; model configuration and discovery evidence from [BH-043 #70](https://github.com/IkariMeister/advanced-harness/issues/70) remains separate from entitlement and successful inference.

The canonical machine-readable rows are in [the capability registry](../src/host-permission-capabilities.ts). Native permission normalization remains in [capability-policy.ts](../src/capability-policy.ts); this matrix does not reinterpret native selectors or grant tools. The documentation/registry consistency test requires updates together.

## Summary

| Host | Same-role approval transition | Local/remote isolation | Per-role commands | Skills/MCP exposure | Actual model routing |
| --- | --- | --- | --- | --- | --- |
| [OpenCode](#opencode) | unverified | advisory | unverified | advisory | unverified |
| [Claude Code](#claude-code) | unverified | advisory | unsupported | advisory | unverified |
| [Antigravity](#antigravity) | advisory | advisory | advisory | advisory | unsupported |
| [Codex](#codex) | unverified | unverified | unverified | advisory | unverified |
| [Cursor](#cursor) | unsupported | unsupported | unsupported | unsupported | unsupported |

<a id="opencode"></a>

## OpenCode

| Capability | Status | Scope and limitation | Evidence |
| --- | --- | --- | --- |
| Read-only before approval, write/execute after approval for the same role | unverified | Separate Researcher/Implementer roles remain the baseline; the same-role approval transition has no recorded enforcement evidence. Issue #301 notes plugin hooks are unverified live and keeps the plan-approval gate conversational. The OpenCode probe design is in the approval-transition note; no live run is recorded. | [documentation](../docs/adr/0002-consolidate-agent-responsibilities.md); [documentation](../docs/opencode-native-workflow.md); [documentation](../docs/plan-approval-guard-investigation.md); [documentation](../docs/opencode-engineer-approval-transition.md) |
| Isolation of local Git from external/remote writes | advisory | Role command patterns express ownership but are not a sandbox against scripts, aliases, indirect network access or same-user processes. | [documentation](../SECURITY.md); [documentation](../README.md#tool-and-integration-ownership) |
| Command execution scoped per role (Reviewer/QA re-run path) | unverified | Native allow/ask/deny policies compile per role (including Operator allow + ordered ASK guards for the installed node preflight command, ADR-014); static policy tests do not demonstrate all command routes or Reviewer/QA runtime re-runs. | [documentation](../docs/opencode-native-workflow.md); [regression-test](../test/role-definitions.test.ts); [documentation](../docs/adr/0014-self-contained-installed-preflight-runtime.md) |
| Skills and MCP tool exposure scoped per role | advisory | MCP rules and OpenCode skill.load allow rules are compiled per role, but SKILL.md intendedRoles remains advisory discovery guidance and runtime enforcement across skills and MCP tools is not established; the combined exposure boundary is not enforced. | [documentation](../skills/README.md); [regression-test](../test/procedure-skills.test.ts); [regression-test](../test/native-agents.test.ts) |
| Per-role model routing | unverified | Explicit model/variant selection and runtime catalog comparisons exist; fixture tests and catalog presence do not prove a role used that model. | [documentation](../README.md#agents-and-fixed-per-host-model-presets); [regression-test](../test/opencode-model-catalog.test.ts); [regression-test](../test/native-diagnostics.test.ts) |

<a id="claude-code"></a>

## Claude Code

Host follow-up: [#43](https://github.com/IkariMeister/advanced-harness/issues/43). The Operator Bash bootstrap gap in [#200](https://github.com/IkariMeister/advanced-harness/issues/200) is addressed by the Proposed [ADR-005](adr/0005-claude-code-operator-bash.md): Operator gets Bash with advisory remote-Git denies.

| Capability | Status | Scope and limitation | Evidence |
| --- | --- | --- | --- |
| Read-only before approval, write/execute after approval for the same role | unverified | Read-only and write roles compile separately; no same-role approval transition is verified. Keep the split required by ADR-002. Issue #301 documents PreToolUse hook metadata and bypass limits; keep the plan-approval gate conversational. | [documentation](../docs/adr/0002-consolidate-agent-responsibilities.md); [regression-test](../test/claude-code-compiler.test.ts); [documentation](../docs/plan-approval-guard-investigation.md) |
| Isolation of local Git from external/remote writes | advisory | Operator has whole-tool Bash for local Git bootstrap (ADR-005, #200); its git push/pull/clone and gh denies are instruction-only and its Bash calls (including the installed preflight command, ADR-014) use Claude default prompts without adding preflight allow rules. Project settings deny destructive Git and git fetch --upload-pack/-u for every role. A settings hook filtering on agent type blocked a probe agent named probe-operator but not probe-external under claude -p (Claude Code 2.1.352, agent-executed), but it is string-matched, bypassable, fail-open by default and unverified for the harness Operator, so this cell stays advisory. Not a sandbox. | [documentation](../docs/adr/0005-claude-code-operator-bash.md); [regression-test](../test/claude-code-compiler.test.ts); [documentation](../README.md#agents-and-fixed-per-host-model-presets); [documentation](../docs/adr/0014-self-contained-installed-preflight-runtime.md); [live-run](../docs/claude-code-operator-remote-git-enforcement.md); runner: External agent on Claude Code 2.1.352, authorized by IkariMeister, probe date 2026-12-19; agent-executed headless claude -p probes, not a human interactive run |
| Command execution scoped per role (Reviewer/QA re-run path) | unsupported | Per-role Bash patterns cannot be expressed; Operator and External receive whole-tool prompted Bash. Implementer, Reviewer and QA have no Bash; Reviewer/QA cannot re-run shell checks; request an authorized command-running context through Lead. | [regression-test](../test/claude-code-compiler.test.ts); [documentation](../docs/adr/0002-consolidate-agent-responsibilities.md) |
| Skills and MCP tool exposure scoped per role | advisory | Tools use allowlists. MCP tools are supported for External only through MCP server prefixes the human selects at install (`mcp__<server>__*` in External tools; `mcp__*` denied for every other role, Lead included), with typed read-only allow rules. Wildcard matching and the `mcp__*` deny are unverified at runtime, and MCP service aliases (jira, github, figma, stitch) have no verified Claude identity (#279). OpenCode skill.load per-role scoping has no verified Claude per-skill binding (unmapped; procedure skills follow Claude Code defaults, unverified), and procedure-skill intended-role guidance does not enforce discovery. | [documentation](../docs/adr/0013-claude-code-external-mcp-exposure.md); [regression-test](../test/claude-permission-preflight.test.ts); [regression-test](../test/claude-code-compiler.test.ts); [documentation](../skills/README.md) |
| Per-role model routing | unverified | Explicit per-role aliases or model IDs are syntax-checked; runtime model assignment and availability are not verified (BH-043 #70). | [documentation](../README.md#agents-and-fixed-per-host-model-presets); [regression-test](../test/claude-code-compiler.test.ts) |

## Claude Code solo profile

Recorded for the solo profile (#281, [ADR-0021](adr/0021-installation-profiles-and-solo-profile.md)): one session agent, Claude Code project scope only. The statuses describe the solo profile itself and are not a parity claim against the 8-role profile.

| Capability | Status | Scope and limitation | Evidence |
| --- | --- | --- | --- |
| Read-only before approval, write/execute after approval for the same role | unverified | One session agent: there is no separate same-role approval boundary. Approval gates are conversational instructions only. | [documentation](../docs/installation.md); [regression-test](../test/solo-profile.test.ts) |
| Isolation of local Git from external/remote writes | advisory | Project settings deny `gh pr merge`, destructive Git, and sensitive credential paths for the session. Remote Git push, pull, and clone and `gh` routes other than the merge are instruction only; bundled short force flags (for example `git push -uf`) and `gh api` merge routes are not matched. | [documentation](../SECURITY.md); [regression-test](../test/solo-profile.test.ts) |
| Command execution scoped per role (Reviewer/QA re-run path) | unsupported | No child roles: there is no per-role command scoping and no independent Reviewer or QA re-run. | [documentation](adr/0021-installation-profiles-and-solo-profile.md) |
| Skills and MCP tool exposure scoped per role | unsupported | No child-role tool lists and no MCP selection (External is absent). Procedure-skill role names are instruction only. | [documentation](adr/0021-installation-profiles-and-solo-profile.md) |
| Per-role model routing | unsupported | One session model; there is no per-role model routing. | [documentation](adr/0021-installation-profiles-and-solo-profile.md) |

<a id="antigravity"></a>

## Antigravity

| Capability | Status | Scope and limitation | Evidence |
| --- | --- | --- | --- |
| Read-only before approval, write/execute after approval for the same role | advisory | Declarative subagents (.agents/agents/*.md) and Lead rules express role tool boundaries, but runtime discovery and allowlist enforcement are unverified and no independently verified same-role approval boundary is established. Issue #301 notes PreToolUse is reported to fail open (unverified) and file-tool payloads remain unverified; keep the plan-approval gate conversational pending a separate follow-up Antigravity live probe (aligned with ADR-017 Stage 1). Issue #354 defines the live-run probe procedure and decision gate in docs/engineer-pilot-antigravity.md, pending attributed human execution. | [documentation](../README.md#agents-and-fixed-per-host-model-presets); [regression-test](../test/antigravity-compiler.test.ts); [documentation](../docs/plan-approval-guard-investigation.md); [documentation](../docs/engineer-pilot-antigravity.md) |
| Isolation of local Git from external/remote writes | advisory | Local/external ownership is instructional. PreToolUse hooks guard destructive Git, gh pr merge, and sensitive signing/credential paths (on file tools) with no per-command preflight allowlist (ADR-014); project/global PreToolUse hooks are reported to fail open on hook error/timeout/invalid JSON, and direct-tool hooks are not isolation against indirect scripts or other processes. | [documentation](../SECURITY.md); [regression-test](../test/antigravity-compiler.test.ts); [documentation](../docs/adr/0014-self-contained-installed-preflight-runtime.md) |
| Command execution scoped per role (Reviewer/QA re-run path) | advisory | Declarative subagent frontmatter grants run_command to external, reviewer, and qa while omitting write_file/edit_file (operator and implementer retain write_file/edit_file); run_command can still modify files and is not a write boundary, and emitted allowlists are not runtime-verified. | [regression-test](../test/antigravity-compiler.test.ts); [documentation](../docs/installation.md) |
| Skills and MCP tool exposure scoped per role | advisory | Declarative subagent tools allowlists (built-in tools only; no frontmatter MCP allowlist), MCP ownership, and procedure-skill intended-role discovery are configured without live runtime enforcement evidence. | [documentation](../skills/README.md); [regression-test](../test/antigravity-compiler.test.ts) |
| Per-role model routing | unsupported | Runtime tiers and desired-model labels are available; exact per-role model binding is unsupported (BH-043 #70). | [documentation](../docs/configuration.md#4-antigravity-desired-model-preferences); [regression-test](../test/antigravity-model-preferences.test.ts) |

<a id="codex"></a>

## Codex

Host follow-up: [#45](https://github.com/IkariMeister/advanced-harness/issues/45). The linked #200 comment records a distinct Codex launcher startup failure. Its commands were executed by the agent under IkariMeister’s authorization; they are not human-performed interactive runs or proof of role isolation.

| Capability | Status | Scope and limitation | Evidence |
| --- | --- | --- | --- |
| Read-only before approval, write/execute after approval for the same role | unverified | Role-process profiles separate read-only and write roles; a same-role transition and complete isolation are not runtime-verified. Shared-sandbox subagents are not equivalent. Issue #301 notes CLI PreToolUse hooks are unverified live and keeps the plan-approval gate conversational. | [documentation](../docs/installation.md); [regression-test](../test/codex-role-processes.test.ts); [documentation](../docs/plan-approval-guard-investigation.md) |
| Isolation of local Git from external/remote writes | unverified | Operator and External run with danger-full-access, so the sandbox does not restrict their writes or network; Operator's remote-Git and gh denies are instruction-only, the installed preflight command runs without a preflight-specific guard in role-process mode (ADR-014), and enforcement of the managed rules for those roles is unverified. Profiles configure network/MCP differences and command rules; these do not establish complete local/remote isolation across shell and tool routes. | [documentation](../SECURITY.md); [regression-test](../test/codex-role-processes.test.ts); [documentation](../docs/adr/0014-self-contained-installed-preflight-runtime.md) |
| Command execution scoped per role (Reviewer/QA re-run path) | unverified | Per-process sandbox settings are tested statically; role launches under host permission and Reviewer/QA re-runs remain unverified. Researcher and Planner inspect through Codex's shell under the read-only sandbox, with read commands limited by their notes to Lead's launch working directory (`--cd` when passed); the command boundary is instruction-level, not enforced. Reviewer and QA read files and run task-named check commands through Codex's shell under the same read-only sandbox, with instruction-level command limits. A launcher MCP override failed during startup (#200). | [regression-test](../test/codex-role-processes.test.ts); [live-run](https://github.com/IkariMeister/advanced-harness/issues/200#issuecomment-6716047378); runner: Codex agent, authorized by IkariMeister on 2026-11-08; agent-executed diagnostics, not a human interactive run |
| Skills and MCP tool exposure scoped per role | advisory | MCP selections are launcher-controlled, and child role processes run with Codex plugins disabled so plugin-provided servers are not selectable (#209), but runtime isolation is unverified; workflow skills are shared and procedure-skill deployment is not implemented (#45). | [documentation](../skills/README.md); [regression-test](../test/codex-role-processes.test.ts) |
| Per-role model routing | unverified | Each child requires a model and effort, re-applied on resume; successful role inference using those settings is not established (BH-043 #70). | [regression-test](../test/codex-role-processes.test.ts); [regression-test](../test/codex-model-catalog.test.ts); [documentation](../README.md#agents-and-fixed-per-host-model-presets) |

<a id="cursor"></a>

## Cursor

| Capability | Status | Scope and limitation | Evidence |
| --- | --- | --- | --- |
| Read-only before approval, write/execute after approval for the same role | unsupported | Native roles and permission boundaries are not deployed; compilation-only artifacts do not provide enforcement (#46). | [documentation](../README.md#scope); [regression-test](../test/multi-host-foundation.test.ts) |
| Isolation of local Git from external/remote writes | unsupported | Native roles and permission boundaries are not deployed; compilation-only artifacts do not provide enforcement (#46). | [documentation](../README.md#scope); [regression-test](../test/multi-host-foundation.test.ts) |
| Command execution scoped per role (Reviewer/QA re-run path) | unsupported | Native roles and permission boundaries are not deployed; compilation-only artifacts do not provide enforcement (#46). | [documentation](../README.md#scope); [regression-test](../test/multi-host-foundation.test.ts) |
| Skills and MCP tool exposure scoped per role | unsupported | Native roles and permission boundaries are not deployed; compilation-only artifacts do not provide enforcement (#46). | [documentation](../README.md#scope); [regression-test](../test/multi-host-foundation.test.ts) |
| Per-role model routing | unsupported | Native roles and permission boundaries are not deployed; compilation-only artifacts do not provide enforcement (#46). | [documentation](../README.md#scope); [regression-test](../test/multi-host-foundation.test.ts) |

## Pi

[#75](https://github.com/IkariMeister/advanced-harness/issues/75) owns Pi's future row and evidence. Pi is not registered or selectable by doctor today. This placeholder grants no host support and does not change the supported-host list. Cursor's existing doctor selection has an explicit unsupported row so that the `--host all` selection never silently omits it.

## Doctor behavior

Run the existing diagnostic command with an explicit host or allow scoped host detection:

```text
npm run harness:doctor -- --host codex --scope global --project <existing-directory>
npm run harness:doctor -- --host opencode --scope project --project <existing-directory>
```

Doctor prints the selected host's five statuses, scope, evidence references and live-run attribution. Both OpenCode's runtime path and the other hosts' structured reports use the same registry. Rows are printed even when no installation is detected; capability evidence is separate from installation health. Existing readiness checks and exit codes still apply. An exit of zero does not establish enforced boundaries. Missing access is unverified, never a passing enforcement result. The matrix itself performs no probes, starts no services and changes no settings. Existing OpenCode runtime diagnostics can still start the service as documented in [installation](installation.md).

## Updating evidence

For each changed cell, record the precise boundary, host/mode/version where known, evidence source, what it demonstrates, and remaining limitations. A regression test must point to the test that checks the mapping; it cannot stand in for a live host denial. A live run must identify who executed it and, for agent runs, the human who authorized it. Attribute human interactive evidence to that human and label agent execution separately; never claim to reproduce it without doing so. Contradictory or missing evidence stays unverified until resolved. Do not promote this session's launcher failure into a conclusion about all Codex permission enforcement.

Retain separate Researcher/Implementer and Operator/External roles wherever ADR-002's conditions are unmet. Reviewer reports whether checks were re-run or judged from evidence; unavailable shell access must be routed through Lead to an authorized command-running context, not silently waived. The Claude Code change under [ADR-005](adr/0005-claude-code-operator-bash.md) addresses only the Operator bootstrap in #200; it does not implement #181 preflight, deploy Pi, or change any other host's permissions.

## Smoke plan

Prerequisites: Node 24, locked dependencies installed, disposable home/project directories, and no live service configuration in those directories. Automated CLI fixtures use an absent OpenCode executable when testing runtime failure, preventing service startup.

1. Run the permission-matrix and native-diagnostics tests. Confirm explicit and detected host selection, exactly one row per selected host (including the all selection), all five capabilities, scope and evidence references, and all four status spellings.
2. Run doctor against empty disposable project/home fixtures for each supported host. Confirm the appropriate row appears even with no installation. Compare project/home file contents before and after; diagnostics must not alter them. Existing host readiness determines the exit code.
3. Supply a disposable OpenCode config and an absent CLI. Expect its row to appear before the existing inconclusive runtime error and the existing nonzero exit, with no unverified status promoted.
4. Check the registry/docs consistency test, typecheck, unit suite, documentation checks and existing smoke suite. These are agent-executed checks; independent Reviewer/QA validation is reported separately.
