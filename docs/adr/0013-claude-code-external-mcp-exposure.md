# ADR-013: Expose MCP Tools to External Only on Claude Code Through Installer-Selected Server Prefixes

**Status:** Proposed\
**Date:** 2026-12-10\
**Project:** Advanced Harness\
**Decision scope:** How Claude Code exposes MCP tools to the External role: which MCP server prefixes it may use, how read-only allow rules are chosen and stored, and how other roles are denied MCP. Covers issue #279 only.

## Context

External is the harness role for remote services, including MCP tools. On Claude Code the MCP capability `mcp.tool` has no verified Claude tool identity in the harness's compiler, so before this decision External has no MCP tools there (the capability is reported as unsupported; see [ADR-005](0005-claude-code-operator-bash.md) for the Claude Code tool mapping this extends). Claude Code exposes MCP tools by server prefix (`mcp__<server>__<tool>`). The harness cannot list servers or tools on the user's behalf, and the wildcard semantics of `mcp__<server>__*` and of an `mcp__*` deny are not runtime-verified.

Without a decision, External cannot use the MCP servers a human has configured for it, and a naive mapping would let every subagent see every MCP server. A need for a decision exists now because issue #279 asks for MCP access for External on Claude Code.

## Decision Drivers

1. External uses the MCP servers the human selected, and nothing else.
2. No other role (Lead, Operator, Researcher, Planner, Implementer, Reviewer, QA) can see MCP tools.
3. No server or tool is guessed or discovered by the harness.
4. Only explicit, read-only allow rules typed by the human are written.
5. Cancelling the installer is a no-op; the change is reversible.

## Considered Options

### A. Keep MCP unmapped on Claude Code

External has no MCP tools. This is the current behavior, safe and simple, but it gives External no way to use configured servers on Claude Code.

### B. Allow `mcp__<server>__*` for External only, and deny `mcp__*` for every other role (chosen)

The installer records a selection of server prefixes. External's `tools` list gets `mcp__<server>__*` for each selected server. Every non-External role gets `mcp__*` in `disallowedTools`. Read-only allow rules that the human types are written to `permissions.allow` in `settings.json`. Nothing is written when the installer is cancelled. The selection is stored in a receipt field so doctor and update can read it.

### C. Declare MCP servers in External's agent frontmatter (`mcpServers`)

This would scope servers per subagent in Claude Code itself. It is not used here because the frontmatter form has not been verified against the installed Claude Code version, and it would add a second mechanism to reconcile with `tools`.

### D. Server-wide ask or allow for the selected servers

This is simpler but grants every tool a server exposes, including write tools, and it cannot express the read-only requirement. Rejected.

## Decision

Option B, with these conformance points:

1. **Selection.** The Claude Code installer asks, interactively only (no CLI flags), which MCP server prefixes External may use. Enter keeps the previous selection (none when there is none); `-` or `none` clears it. Input is normalized (`mcp__<x>__`, `mcp__<x>`, or `<x>` become `<x>`; characters outside `[a-zA-Z0-9_-]` become `_`). Empty values, whitespace, `*`, `__` within a name, a bare `mcp`, duplicates, and post-normalization collisions are errors; three invalid attempts stop installation.
2. **Allow rules.** The installer asks for read-only allow rules as full entries `mcp__<selected server>__<exact tool or trailing-* prefix>`. Server-wide rules (`mcp__<s>`, `mcp__<s>__`, `mcp__<s>__*`) and rules for unselected servers are rejected. No server-wide `allow` or `ask` is written.
3. **Compilation.** Only External, and only when the source policy grants `mcp.tool`, gets `mcp__<server>__*` in `tools`. Every other role, including Lead, gets `mcp__*` in `disallowedTools`. `code-mode.execute` stays unmapped. External's `mcp.tool` unsupported note is dropped when a server is selected and kept (as "no MCP server selected") when none is.
4. **Settings and doctor.** A changed selection replaces the earlier harness allow rules; `none` removes them. Doctor reports as a blocking issue any non-External role that can see an `mcp__` tool or whose `disallowedTools` lacks `mcp__*`. It reports as non-blocking warnings, which never change the exit status: each recorded server whose `mcp__<server>__*` is missing from External's tools, each malformed `mcp__` prefix in External's tools, and each malformed or server-wide `mcp__` allow rule under a recorded server. Allow rules for unrecorded servers are not judged.
5. **Receipts.** Claude Code install and update receipts are written as **receipt version 3**: the version 2 schema plus an optional `claudeMcp: { servers, allow }` field. Other hosts keep writing version 2. Installs from before this change have no `claudeMcp`; doctor and update fall back to External's installed `mcp__` tools and typed allow rules. A version 3 successor may extend a version 2 predecessor. A version 2 successor of a version 3 receipt is refused as a regression, since it would silently drop the selection record.
6. **Ownership.** `settings.json` remains a whole-file managed artifact. Uninstall restores it only when it is unchanged since install; a later user edit blocks the automatic restore. Ownership is not tracked per rule. (Proposed revision: [ADR-016](0016-claude-code-settings-per-entry-ownership.md), #295.)
7. **Documentation.** The installer discloses that MCP allow rules and the other `settings.json` rules apply to every Claude Code session when installing at global scope. `docs/host-permission-capabilities.md` describes MCP as supported for External only through explicit selection, with wildcard behavior unverified.

## Consequences

**Positive:** External can use the servers the human chose, with read-only allow rules; other roles are denied MCP by configuration; cancelling writes nothing; doctor makes a hand-added MCP entry visible.

**Negative:** Global-scope allow rules affect every Claude Code session on the machine, not only harness roles. A user edit to `settings.json` blocks the automatic uninstall restore until resolved by hand. Changing the selection or choosing `none` removes every `permissions.allow` rule under a previously selected server's `mcp__<server>__` prefix, including rules added by hand; non-MCP rules and rules for other servers are kept. Receipt version 3 is not readable by harness versions before this change, so `harness:uninstall --host claude-code` with an older version fails on a Claude Code install made by this version. The harness does not verify which tools a server exposes, so a mistyped name silently grants nothing.

**Neutral:** OpenCode, Codex, and Antigravity behavior is unchanged; they accept receipt version 3 only where they accept version 2.

## Adoption

Accepting this ADR would not by itself change Claude Code installs. The implementation plan for #279 must cover: the installer prompts and summary; the compiler mapping and Lead block; the settings merge; the doctor checks and warnings; receipt version 3 with its lineage rules; tests through the real installer, update, uninstall, and doctor flows; the smoke cases; and the documentation listed in #279. Rollback: revert the change and run `npm run harness:update -- --host claude-code`, or re-run the installer and choose `none`. Note that rollback of a version 3 receipt requires a version of the harness that reads it.

## Reconsideration

- A smoke test against a live Claude Code session shows that `mcp__<server>__*` or the `mcp__*` deny does not match as documented.
- Claude Code adds a per-subagent MCP control (for example `mcpServers` frontmatter with verified semantics), which would replace the tools-list mapping.
- Connector or server identifiers prove unstable across Claude Code versions, so stored prefixes stop matching.
- Operators report that global-scope allow rules in `~/.claude/settings.json` cause unacceptable cross-session effects.

## References

- [#279](https://github.com/IkariMeister/advanced-harness/issues/279): Claude Code External MCP exposure.
- [ADR-005](0005-claude-code-operator-bash.md): Claude Code tool mapping for Operator.
- Host capability matrix: [`docs/host-permission-capabilities.md`](../host-permission-capabilities.md).
- Compiler: `src/claude-code-compiler.ts`; selection and validation: `src/claude-mcp.ts`.
