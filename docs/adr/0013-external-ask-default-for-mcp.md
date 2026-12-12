# ADR: External `* -> ask` Default for User-Installed MCP Servers

**Status:** Proposed

## Context

In OpenCode, MCP tool names are prefixed by the user's configured server key (for example `figma-dev-mode-mcp-server_get_code` or `firebase-mcp-server_*`). When `external` used `{ action: "*", resource: "*", effect: "deny" }`, any user-installed MCP server not matching a hardcoded rule was silently denied unless the user re-ran `harness update` or manually edited permissions.

## Decision Drivers

- Allow user-installed MCP servers on `external` to prompt (`ask`) without requiring a harness update or manual permission edits.
- Keep `edit`, `subagent` delegation, and unlisted `skill` loads denied on `external`.
- Preserve `external_directory` at `ask` so External can prompt for external-directory access when needed rather than failing silently.
- Restrict `mcp.tool` capability mapping (`<prefix>*`) to `external` and reject reserved action prefixes.

## Considered Options

1. **Keep `* -> deny` and hardcode more MCP prefixes:** Fails for arbitrary user-configured MCP server names.
2. **Set `* -> ask` on `external` with explicit `deny` for `edit`, `subagent`, and `skill`:** Prompts for unlisted MCP servers while keeping restricted capabilities denied.

## Decision

- Set `external`'s base catch-all rule to `{ action: "*", resource: "*", effect: "ask" }`.
- Explicitly `deny` `edit`, `subagent` delegation, and `skill` fallback (`*`) on `external` right after `*`, while keeping `external_directory` at `ask` and all trailing security guardrails (`gh pr merge`, sensitive `read` paths, destructive `git`) at `deny`.
- Restrict `mcp.tool` capability mapping (`<prefix>*`, `/^[a-zA-Z0-9][a-zA-Z0-9._-]*\*$/`, excluding reserved keys in `actionCapabilities`) in `src/capability-policy.ts` to `external` only.

## Consequences

- **Trade-off:** Every unlisted tool on `external`, including `question`, other built-in tools, and any user-installed MCP server's tools, now prompts (`ask`) instead of being denied.
- `edit`, `subagent` delegation, and unlisted `skill` loads remain `deny` on `external` under ordered-last-match.
- `external_directory` remains `ask` rather than `deny` so External can request external-directory access when explicitly approved by the user.

## Adoption and rollback

Applies to `agents/external.md` and `src/capability-policy.ts`. Rolling back requires restoring `* -> deny` on `external` and regenerating compiled role definitions.

## Reconsideration

Revisit if OpenCode introduces a dedicated MCP wildcard selector that does not widen non-MCP built-in tools.

## References

- `agents/external.md`
- `src/capability-policy.ts`
- `docs/installation.md`
