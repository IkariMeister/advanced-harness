# ADR: Package Google Antigravity Installation as a Native Plugin

**Status:** Proposed\
**Date:** 2026-12-11\
**Project:** Advanced Harness\
**Decision scope:** Evaluating native Google Antigravity plugin packaging (`.agents/plugins/advanced-harness/` and `~/.gemini/config/plugins/advanced-harness/`) against loose-file installation, including hook and MCP coexistence, workflow and procedure skill namespacing, `hooks.json` placement and command resolution, migration, uninstall, and rollback implications.

## Context

The Google Antigravity [host](../glossary.md#hosts-installation-and-permissions) adapter currently installs Advanced Harness as loose files under `.agents/` (project scope) or `~/.gemini/config/` (global scope). Following issue `#283`, a loose-file installation writes:

- The Lead orchestration rule (`advanced-harness-lead.md`) under `rules/`.
- Seven [declarative subagent](../glossary.md#roles-and-agents) Markdown definitions (`<role>.md`) under `agents/`.
- Seven [workflow commands](../glossary.md#skills-and-commands) (`/start-issue`, `/review-pr`, `/address-pr-feedback`, `/report-defect`, `/assess-debt`, `/grill-me`, `/document-agents`) as `<id>/SKILL.md` under `skills/`.
- Canonical [procedure skills](../glossary.md#skills-and-commands) from `skills/` deployed into the same `skills/` root via `src/procedure-deployment.ts`.
- A standalone PreToolUse merge-guard script (`antigravity-merge-guard.mjs`) under `scripts/`.
- Manually merged `hooks.json` (adding `gh-pr-merge-guard` with an absolute path to the guard script) and `mcp_config.json` (merging `{}` into `mcpServers`).

Outside those host customization directories, the installer also manages desired model preferences (in `AGENTS.md` or a `--context` Markdown file for project scope, or `~/.gemini/config/harness.model-preferences.json` for global scope), opt-in local `.git/info/exclude` entries, an opt-in canonical-checkout Git hook (`core.hooksPath`), and private V2 [receipts](../glossary.md#hosts-installation-and-permissions) and backups under `$HOME/Projects/advanced-harness-backups` (or `ADVANCED_HARNESS_RECOVERY_DIR`).

Loose-file installation creates four structural frictions:

1. **Manual JSON merging and conflict blocks:** `mergeAntigravityHooksConfig` and `mergeAntigravityMcpConfig` read, validate, merge, and rewrite user-owned `hooks.json` and `mcp_config.json`. Malformed JSON or an unowned `gh-pr-merge-guard` entry blocks installation (`AntigravityConfigMergeError`). Even though Antigravity currently writes no MCP servers (`{}`), touching `mcp_config.json` still triggers file ownership checks and backup/restore overhead.
2. **Shared-directory collisions:** Loose workflow skills and procedure skills share `.agents/skills/` (or `~/.gemini/config/skills/`) with user skills and other harnesses (such as Codex global `.agents/skills/`), requiring foreign-claim guards (`assertNoForeignManagedFileClaims`) and risking accidental name collisions.
3. **No single-unit lifecycle toggle:** Users cannot disable or re-enable Advanced Harness in Antigravity as one coherent unit; disabling requires manually editing multiple loose files or running `harness:uninstall`.
4. **Absolute hook command paths (`#94`):** Loose `hooks.json` embeds an absolute path to `antigravity-merge-guard.mjs`, making project-scope `.agents/hooks.json` machine-specific and triggering issue `#94` on Windows, where Antigravity passes quoted `command` paths literally to Node (`MODULE_NOT_FOUND`) and rejects paths containing spaces.

Google Antigravity (v2.39.0+) supports Agent Plugins 1.1.0 ([Antigravity plugin](../glossary.md#hosts-installation-and-permissions)): self-contained plugin directories (`plugins/<name>/plugin.json`) bundling `rules/`, `agents/`, `skills/`, root `hooks.json`, and optional `mcp_config.json`, toggled as a unit via the Customizations UI (`config.json`) or `agy plugin enable`/`disable`, with `PLUGIN_ROOT` and `PLUGIN_DATA` environment variables exposed to plugin hooks and MCP servers. Issue `#284` evaluates adopting native plugin packaging versus retaining loose-file installation.

## Decision Drivers

1. **Eliminate manual JSON merging:** Avoid mutating user-owned `hooks.json` and `mcp_config.json` whenever possible.
2. **Isolate harness assets and enable atomic toggling:** Separate harness rules, subagents, workflow commands, procedure skills, and hooks from user customizations and cross-host shared directories while allowing users to toggle the bundle cleanly.
3. **Preserve workflow command and procedure skill ergonomics:** Keep `/start-issue`, `/review-pr`, `/address-pr-feedback`, `/report-defect`, `/assess-debt`, `/grill-me`, and `/document-agents` usable and discoverable alongside canonical procedure skills.
4. **Portable, Windows-safe hook command resolution:** Resolve `antigravity-merge-guard.mjs` relative to the plugin directory without machine-local absolute paths or the `#94` Windows quoting bug.
5. **Safe, reversible migration and receipt-backed uninstall:** Support explicit, consented migration from loose-file installations without duplicate active hooks/rules, preserve user customizations, and retain exact rollback.
6. **Honest verification boundaries:** Distinguish documented or observed host behavior from [unverified](../glossary.md#hosts-installation-and-permissions) runtime behavior without overstating enforcement.

## Considered Options

### A. Retain loose-file installation permanently

Keep deploying into `.agents/{rules,agents,skills,scripts,hooks.json,mcp_config.json}` and `~/.gemini/config/{rules,agents,skills,scripts,hooks.json,mcp_config.json}` with manual JSON merging.

- **Pros:** Zero migration complexity; preserves existing receipt target keys, `harness:doctor` checks, and `harness:uninstall` behavior unchanged.
- **Cons:** Keeps manual JSON merging and conflict failures on user `hooks.json` and `mcp_config.json`, retains `.agents/skills/` collision surface with user/Codex files, offers no single-unit enable/disable toggle, and retains machine-local absolute paths in project `.agents/hooks.json`.
- **Decision:** Rejected as the long-term target architecture.

### B. Switch immediately to native plugin packaging without prior live verification

Refactor `src/antigravity-compiler.ts`, `src/antigravity-adapter.ts`, diagnostics, and uninstall immediately to emit `.agents/plugins/advanced-harness/` and `~/.gemini/config/plugins/advanced-harness/`.

- **Pros:** Delivers plugin isolation and hook decoupling in one step.
- **Cons:** Several runtime behaviors critical to correctness are currently [unverified](../glossary.md#hosts-installation-and-permissions) in live Antigravity (project-scope plugin discovery, plugin-bundled `agents/<role>.md` discovery and `tools` allowlists, slash-command namespacing and `/grill-me` coexistence, project+global same-name `config.json` toggle interaction, and relative hook execution on Windows paths containing spaces). Shipping an unverified layout risks breaking active workflows or requiring a second migration.
- **Decision:** Rejected; verification must precede implementation.

### C. Adopt native Antigravity plugin packaging as the target architecture, gated on a bounded live runtime verification spike

Choose native plugin packaging (`.agents/plugins/advanced-harness/` for project scope and `~/.gemini/config/plugins/advanced-harness/` for global scope) as the target architecture, while gating any installer/compiler/receipt changes on a bounded pre-implementation live verification spike and a separate approved implementation plan.

- **Pros:** Eliminates manual `hooks.json` and `mcp_config.json` merging, isolates harness artifacts from user and cross-host directories, provides a single-unit UI/CLI toggle, enables plugin-relative hook commands that avoid `#94`'s quoting and portability problems, and validates runtime assumptions before changing installer or receipt contracts.
- **Cons:** Requires maintaining explicit migration from loose-file installs, updating receipt discovery, `uninstallPruneRoot`, and `procedure-skill-diagnostics`, and handling edge cases where a user deletes the plugin through Antigravity's UI outside `harness:uninstall`.
- **Decision:** **Chosen (Recommended).**

### D. Hybrid packaging (plugin rules/agents/skills with loose `hooks.json`)

Bundle rules, subagents, and skills in a plugin while continuing to merge `gh-pr-merge-guard` into root `hooks.json`.

- **Pros:** Avoids changing the receipt target key (`hooks.json`).
- **Cons:** Retains manual `hooks.json` merging, keeps absolute paths (`#94` exposure), and breaks single-unit toggling because disabling the plugin leaves the merge guard active (or fails to match plugin state).
- **Decision:** Rejected.

## Decision

Advanced Harness adopts **native Google Antigravity plugin packaging** (Option C) as its target architecture for `--host antigravity`, subject to the live runtime verification gate and phased adoption rules below.

### 1. Target plugin layout and out-of-plugin boundaries

Project-scope installs target `<project>/.agents/plugins/advanced-harness/` and global-scope installs target `~/.gemini/config/plugins/advanced-harness/`. Only used files and subdirectories are written:

```text
<plugin_dir>/
├── plugin.json                         # Required manifest (JSONC-parsed; supported fields only)
├── hooks.json                          # Plugin-root PreToolUse gh-pr-merge-guard hook
├── scripts/
│   └── antigravity-merge-guard.mjs     # Standalone merge and destructive-Git guard
├── rules/
│   └── AGENTS.md                       # Consolidated Lead orchestration rule (plain Markdown, no frontmatter)
├── agents/
│   └── <role>.md                       # Seven declarative child subagents (YAML frontmatter + instructions)
└── skills/
    ├── <workflow-id>/SKILL.md          # Seven workflow commands (start-issue, review-pr, ...)
    └── <procedure-skill>/...           # Canonical procedure skills + supporting files
```

Design constraints for the bundle:

- **Manifest (`plugin.json`):** Set `"name": "advanced-harness"` plus supported metadata (`displayName`, `version`, `description`, `suggestedPrompts` up to 3 entries, `repository`). Omit unknown top-level fields (Antigravity silently discards them) and never set `"disabled": true` for an intentional install.
- **Rules (`rules/AGENTS.md`):** Antigravity's built-in customization documentation (`agy-customizations` `rules.md`, mirrored at [Antigravity Rules docs](https://antigravity.google/docs/rules.md); Agent Plugins 1.1.0 / v2.39.0+, **unverified live**) recommends a consolidated `rules/AGENTS.md` inside plugins written as plain Markdown without frontmatter, active whenever the plugin is enabled, and documents a `24,000`-byte per-file cap and a `20,000`-token aggregate rules budget (`defaultRulesBudget`). Keep `rules/AGENTS.md` under those documented limits and avoid duplicating child subagent bodies.
- **Declarative subagents (`agents/<role>.md`):** Keep the seven child subagent definitions (`operator`, `external`, `researcher`, `planner`, `implementer`, `reviewer`, `qa`) with their YAML frontmatter (`name`, `description`, `subagent: true`, `model` tier, and `tools`). Whether Antigravity discovers and enforces `agents/*.md` and `tools` inside a plugin directory remains [unverified](../glossary.md#hosts-installation-and-permissions) until the pre-implementation spike.
- **Omit `mcp_config.json`:** Do not emit `mcp_config.json` inside the plugin. The Antigravity adapter currently installs no MCP servers (`{}`), `harness:integrations` supports OpenCode only, and moving user MCP entries into a plugin couples their lifecycle to the plugin toggle and namespaces their server/tool names.
- **Never edit `config.json` (bounded read-only check allowed):** Antigravity stores plugin enable/disable state in `~/.gemini/config/config.json` (mode `0600`, alongside `userSettings` and permission grants). The harness installer, updater, and uninstaller must never modify `config.json`; users toggle the plugin via Antigravity's Customizations UI (`customization://<dir>`) or `agy plugin enable` / `agy plugin disable`. Stage 2 `harness:doctor --host antigravity` (and `harness:install`/`harness:update` warnings) may perform a bounded read-only inspection of `plugins["advanced-harness"].enabled` in `~/.gemini/config/config.json` to flag an explicitly disabled plugin (reporting `unknown` if unreadable or absent and never reading or printing `userSettings` or permission grants; an enabled flag still does not prove live runtime activation).
- **Keep project/machine state outside the plugin:** Desired model preferences (`AGENTS.md` / `--context` or `~/.gemini/config/harness.model-preferences.json`), local `.git/info/exclude`, the opt-in canonical-checkout Git hook (`<git-common-dir>/advanced-harness-hooks`), and private V2 receipts/backups remain outside the plugin directory with their existing receipt protections.

### 2. Coexistence with user `hooks.json`, `mcp_config.json`, and multi-scope installs

- **Hooks coexistence:** Because Antigravity merges named hooks across active plugins and user/workspace root `hooks.json` at runtime, placing `gh-pr-merge-guard` inside `<plugin_dir>/hooks.json` eliminates manual JSON merging with `.agents/hooks.json` and `~/.gemini/config/hooks.json`. Malformed or conflicting user hooks no longer block `harness:install --host antigravity`.
- **MCP coexistence:** Omitting `<plugin_dir>/mcp_config.json` leaves user/global `~/.gemini/config/mcp_config.json` and `.agents/mcp_config.json` completely untouched.
- **Global plugin `name` namespace and project+global toggling:** Antigravity plugin `name` values share a global namespace where the first discovered plugin wins and a conflicting plugin can be dropped silently; workspace discovery takes precedence over global discovery. Furthermore, Antigravity's `config.json` `plugins` map keys toggle state by plugin directory name (`"advanced-harness"`). If both `.agents/plugins/advanced-harness/` and `~/.gemini/config/plugins/advanced-harness/` exist on the same machine, whether workspace discovery shadows global cleanly and how `config.json` directory-keyed toggling interacts across scopes must be verified in the Stage 1 spike (and documented/warned by `harness:doctor` if hazardous).

### 3. Namespacing impact on workflow commands and procedure skills

Antigravity's customization documentation (`agy-customizations` `plugins.md` and `agy-customizations/SKILL.md`, mirrored at [Antigravity Plugins docs](https://antigravity.google/docs/plugins.md); Agent Plugins 1.1.0 / v2.39.0+, **unverified live**) states that skills and tools exposed by a plugin are "namespaced if necessary to prevent collisions" and resolves customization priority as Workspace > Declared JSON configs (`skills.json` / `plugins.json`) > Global > Built-in. By contrast, **observed locally** in installed global plugins (`firebase`, `android-cli-plugin`), bundled skills currently expose their frontmatter `name` directly (for example `/firebase-basics`) rather than unconditional `<plugin>:<skill>` prefixing, while collision behavior across project+global plugins and loose skills can vary by Antigravity surface (IDE, 2.0 App, CLI) and remains unverified live.

Implications for Advanced Harness:

- **Workflow commands:** All seven [workflow commands](../glossary.md#skills-and-commands) (`/start-issue`, `/review-pr`, `/address-pr-feedback`, `/report-defect`, `/assess-debt`, `/grill-me`, `/document-agents`) are bundled under `<plugin_dir>/skills/<id>/SKILL.md`. Notice that `/grill-me` already coexists with a built-in Antigravity slash command in host distributions. Before implementation, the Stage 1 spike must verify whether plugin packaging leaves these seven slash commands invocable as `/<id>`, prefixes them (for example `/advanced-harness:<id>`), or changes collision precedence with built-in `/grill-me` or leftover loose skills.
- **Procedure skills:** Bundling canonical [procedure skills](../glossary.md#skills-and-commands) inside `<plugin_dir>/skills/<name>/SKILL.md` isolates them from `.agents/skills/` (preventing cross-host ownership conflicts with Codex global `~/.agents/skills/` or user workspace skills). `src/procedure-deployment.ts` and `src/procedure-skill-diagnostics.ts` will need plugin-aware root resolution and `plugin.json` footprint detection.
- **Precedence trap during transition:** Because workspace loose `.agents/skills/` outranks or collides with plugin skills, loose-file and plugin installations must never coexist unmigrated for the same scope.

### 4. `hooks.json` root placement and `PLUGIN_ROOT` command resolution (`#94`)

Antigravity's built-in customization documentation (`agy-customizations` `plugins.md` and `hooks.md`, mirrored at [Antigravity Plugins docs](https://antigravity.google/docs/plugins.md) and [Antigravity Hooks docs](https://antigravity.google/docs/hooks.md); Agent Plugins 1.1.0 / v2.39.0+, **unverified live**) documents two runtime assumptions that this design relies on and tests in Stage 1:

1. **Mandatory root placement (documented, unverified live):** Runtime plugin discovery strictly loads `hooks.json` from `<plugin_dir>/hooks.json`. Unlike `agy plugin install` imports of Gemini CLI or Claude Code extensions (which stage `hooks/hooks.json`), native plugins containing `plugin.json` do **not** run extension staging and silently ignore `hooks/hooks.json`. The harness must place `hooks.json` directly at `<plugin_dir>/hooks.json`.
2. **`PLUGIN_ROOT` and `cwd` semantics (documented, unverified live):** Antigravity's hooks documentation specifies that Antigravity injects `PLUGIN_ROOT` and `PLUGIN_DATA` as **environment variables** into hook subprocesses (`sh -c` on Unix, `cmd /c` on Windows) rather than text-substituting them into `command`, and executes each hook handler with its working directory (`cwd`) set to the directory containing `hooks.json` (`<plugin_dir>`), while passing the agent's workspace working directory in the stdin JSON `cwd` field. However, this documented `cmd /c` model is in tension with the `#94` observation (`src/antigravity-compiler.ts:357-362`): on Windows, quoted hook paths reached Node literally as `<cwd>\"<path>"`, which standard `cmd /c` quote-stripping would not normally produce. Whether Antigravity spawns hook processes via `cmd /c` or direct argument construction on Windows — and how relative paths resolve in both cases — must be confirmed empirically in Stage 1 rather than assumed.

Therefore:

- Using `$PLUGIN_ROOT` or `%PLUGIN_ROOT%` in `command` would split Unix (`sh -c`) and Windows (`cmd /c`) syntax and reintroduce Windows quoting/space-splitting hazards (`#94`).
- The target plugin `hooks.json` command uses an unquoted, space-free, plugin-root-relative path executed from `<plugin_dir>`:

```json
{
  "gh-pr-merge-guard": {
    "enabled": true,
    "PreToolUse": [
      {
        "matcher": "run_command",
        "hooks": [
          {
            "type": "command",
            "command": "node ./scripts/antigravity-merge-guard.mjs",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

- Because `./scripts/antigravity-merge-guard.mjs` contains no spaces, no quotes, and no machine-local paths, it is expected to work identically across POSIX and Windows (pending Stage 1 confirmation), contains no machine-local absolute paths, and is expected to avoid `#94`'s literal-quote `MODULE_NOT_FOUND` failure.
- Until the Stage 1 spike verifies `cwd` resolution, spawned Windows arguments, and `node ./scripts/antigravity-merge-guard.mjs` live on Windows (specifically when `<plugin_dir>` itself contains spaces, confirming `cwd`-relative resolution does not inherit `#94` issues), the compiler's existing `#94` Windows guardrails in `antigravityMergeGuardCommand` and `diagnoseAntigravity` remain unchanged.
- **Capability statuses unchanged, but failure mode shifts:** While `docs/host-permission-capabilities.md` statuses remain `advisory` / `unsupported`, the operational failure mode of the merge guard changes. Today's `#94` behavior (`src/antigravity-compiler.ts:357-375`) fails **loudly** by breaking every `run_command` when the guard path is invalid. Under Antigravity's documented fail-open behavior for user, workspace, or plugin `hooks.json` errors ([Antigravity Hooks docs](https://antigravity.google/docs/hooks.md); **unverified live**), a launch failure in the relative command (wrong `cwd`, missing `node` on `PATH`, or missing `./scripts/antigravity-merge-guard.mjs`) would instead leave `gh-pr-merge-guard` **silently inactive** unless caught by Stage 2 diagnostics/self-checks.
- **Workspace plugin trust boundary:** Removing machine-local absolute paths from project-scope `.agents/plugins/advanced-harness/hooks.json` does **not** make workspace plugins safe to load from untrusted repositories. Opening a cloned repository containing `.agents/plugins/advanced-harness/hooks.json` and `./scripts/` could execute repository-supplied commands, and under Antigravity's documented workspace-over-global precedence, a same-name workspace plugin (`name: "advanced-harness"`) could shadow and replace a user's global merge guard. Whether Antigravity prompts before trusting workspace plugins or running their hooks is **unverified live**. Stage 2 `harness:doctor --host antigravity` must therefore verify installed plugin file SHA-256 digests against the active V2 receipt's `managedFiles` and warn on unreceipted or modified workspace plugins (including when one shadows a global install).

## Consequences

**Positive:**

- Removes manual JSON merging, `AntigravityConfigMergeError` conflicts, and unnecessary `mcp_config.json` management from user configurations.
- Isolates all harness rules, subagents, workflow commands, procedure skills, scripts, and hooks into one namespace-bounded plugin directory per scope, reducing collisions with Codex and user `.agents/skills/` files.
- Enables users to toggle the entire harness in Antigravity via UI (`customization://<dir>`) or `agy plugin enable`/`disable` without uninstalling.
- Removes machine-local absolute paths from project-scope `.agents/plugins/advanced-harness/hooks.json` (subject to the workspace trust boundary above) and is expected to avoid `#94` Windows path-quoting/space failures in the command string.

**Negative:**

- Adds migration complexity (`loose-file -> plugin`) for existing Antigravity users, including surgical removal of `gh-pr-merge-guard` from shared `hooks.json`.
- Introduces an out-of-band removal vector: a user can delete `<plugin_dir>` via Antigravity's Customizations UI (`DeletePlugin`) without running `harness:uninstall`, leaving external managed artifacts (preference/context blocks, `.git/info/exclude`, or canonical-checkout Git hooks) behind until reconciled, or blocking uninstall if a managed file recorded with both `before` and `after` present was deleted.
- Requires updating receipt discovery, `uninstallPruneRoot`, `selectHostTarget`, `procedure-skill-diagnostics`, `host-registry`, and `update-cli-flow` instead of reusing the single `hooks.json` target assumption.

**Neutral:**

- Host capability boundaries in `docs/host-permission-capabilities.md` remain `advisory` (with `Per-role model routing` `unsupported`): plugin `hooks.json` is documented as failing open on errors (unverified live), `tools` frontmatter enforcement remains unverified, and exact per-role model binding remains unsupported.
- Desired model preferences, local `.git/info/exclude`, opt-in canonical-checkout Git hooks, and V2 receipts keep their existing locations outside the plugin.

## Adoption

Accepting this ADR makes native plugin packaging the project's target direction for Antigravity. **Acceptance does not change tooling, roles, permissions, receipts, or defaults, and does not authorize implementation.** Each stage below requires its own scoped implementation plan and explicit human approval.

### Stage 1: Pre-implementation live runtime verification spike (Required Gate)

Before editing `src/` for plugin packaging, verify all seven behaviors against a live Antigravity runtime (v2.39.0+) using disposable project and global test fixtures (never real user configs):

1. **Plugin discovery by scope:** Verify `<project>/.agents/plugins/advanced-harness/plugin.json` and `~/.gemini/config/plugins/advanced-harness/plugin.json` are discovered (`GetAllPlugins` / Customizations UI) and toggle cleanly.
2. **Rules and declarative subagents inside a plugin:** Verify `rules/AGENTS.md` loads without frontmatter when enabled and stops loading when disabled, and verify `agents/<role>.md` discovery, `subagent: true`, `model` tier, and `tools` behavior when bundled inside `<plugin_dir>/agents/`.
3. **Slash-command namespacing and collisions:** Verify how `/start-issue`, `/review-pr`, `/address-pr-feedback`, `/report-defect`, `/assess-debt`, `/grill-me` (alongside host built-in `/grill-me`), and `/document-agents` appear and invoke when packaged in `<plugin_dir>/skills/`, plus how canonical procedure skills load.
4. **Root `hooks.json`, `cwd` resolution, `PLUGIN_ROOT`, and relative guard execution:** Verify `<plugin_dir>/hooks.json` loads from the plugin root (not `hooks/hooks.json`), executes with process `cwd` equal to `<plugin_dir>` even when the agent's workspace `cwd` differs, receives `PLUGIN_ROOT` and `PLUGIN_DATA` as environment variables, and fires `gh-pr-merge-guard` with `node ./scripts/antigravity-merge-guard.mjs` on macOS/Linux and Windows — specifically including a workspace/home path containing spaces (`#94`) — returning `deny` for `gh pr merge`. Record the actual spawned `process.argv` and `process.cwd()` on Windows using a disposable probe hook to reconcile the `#94` quoting observation.
5. **Hook failure and launch-failure behavior (fail-open vs. fail-closed):** Induce both runtime errors (non-zero exit status, malformed stdout JSON) and launch failures (missing `./scripts/antigravity-merge-guard.mjs`, `node` absent from `PATH`, unexpected `cwd`) in a disposable plugin `PreToolUse` hook and record whether Antigravity logs the error and fails open rather than blocking `run_command`.
6. **Project + global same-directory interaction and stale `config.json` state:** Verify what happens when both `.agents/plugins/advanced-harness/` and `~/.gemini/config/plugins/advanced-harness/` exist simultaneously (`name` collision handling and `config.json` directory-key toggle behavior), and test whether a stale `plugins["advanced-harness"].enabled: false` entry in `~/.gemini/config/config.json` persists after deleting and reinstalling the plugin.
7. **Workspace plugin trust boundary:** Open a disposable workspace containing `.agents/plugins/advanced-harness/` (including `hooks.json`) and verify whether Antigravity prompts for workspace trust before loading workspace plugins or running their hooks, and confirm how a same-name workspace plugin interacts with a global install's merge guard.

### Stage 2: Implementation touchpoints (Separate approved plans)

Once Stage 1 passes (or reveals adjustments documented under Reconsideration), a separate approved implementation plan must update:

- **Compiler & adapter (`src/antigravity-compiler.ts`, `src/antigravity-adapter.ts`):** Emit `plugin.json`, `rules/AGENTS.md`, `agents/<role>.md`, `skills/`, `<plugin_dir>/scripts/antigravity-merge-guard.mjs`, and plugin-root `hooks.json`; remove `mcp_config.json` emission and root `hooks.json` merging for plugin installs; warn during install/update if `~/.gemini/config/config.json` records `plugins["advanced-harness"].enabled === false`.
- **Procedure skills & diagnostics (`src/procedure-deployment.ts`, `src/procedure-skill-diagnostics.ts`, `src/host-registry.ts`):** Update Antigravity skill root paths and `harnessFootprint` detection to recognize `<plugin_dir>/plugin.json` (and legacy loose installs during transition), update `HOST_CAPABILITIES.antigravity.configLocations` and `detectInstalledHosts`, verify plugin file SHA-256 digests against the active V2 receipt (flagging unreceipted/modified workspace plugins shadowing a global install), detect pending migration receipts or half-migrated dual-install states, perform bounded read-only disabled-state checks on `config.json`, and — **only after** the plugin's file digests match the active V2 receipt — run a local merge-guard self-check (`node ./scripts/antigravity-merge-guard.mjs` from `<plugin_dir>` with a synthetic `gh pr merge` payload asserting `deny`); for unreceipted or modified plugins, skip execution and report `"not self-checked"` (note also that a passing synthetic-payload check verifies Node availability and script behavior locally, not that Antigravity spawns the hook with the same `PATH` and `cwd`).
- **Update & uninstall plumbing (`src/update-cli-flow.ts`, `src/uninstall-target.ts`, `src/uninstall-cli-flow.ts`):** Replace `hooks.json`-only target assumptions (`checkAntigravityConfigMerge`, `selectHostTarget` — delegated to by `selectUninstallTarget` — and `uninstallPruneRoot`) with plugin-aware targets.
- **Documentation & tests:** Update `docs/installation.md`, `docs/configuration.md`, `docs/smoke-test-plan.md`, unit tests (including step-by-step migration interruption tests, plugin digest integrity checks, `config.json` disabled-state checks, and merge-guard self-checks), and smoke suites.

### Explicit migration implications (Loose-file -> Plugin)

Installing or updating into plugin packaging when a loose-file installation exists must follow strict safety rules:

1. **Ordered, non-transactional migration and recovery (no silent dual-installation):** Leaving loose `.agents/` or `~/.gemini/config/` harness files active alongside the new plugin would duplicate `advanced-harness-lead.md` rules, duplicate declarative subagents, allow loose workspace `.agents/skills/` to shadow or collide with plugin skills, and run `gh-pr-merge-guard` twice (`hooks.json` + `<plugin_dir>/hooks.json`). Because multi-file filesystem migration is **not atomic**, Stage 2 must enforce a defined ordering and recovery contract rather than assuming all-or-nothing execution:
   - **Preflight & concurrency guard:** Run `preflightAntigravityDeployment` after confirmation (`src/antigravity-adapter.ts:556`), write the `pending` successor receipt via `writePendingSuccessor` (`src/receipt-lineage.ts:255-267`), and then run `revalidatePendingSuccessor` and `preflightAntigravityDeployment` again inside the `try` block (`src/antigravity-adapter.ts:617-623`) before any managed-file write, refusing concurrent install/update runs or any installation that already has an unresolved `pending` receipt.
   - **Defined write order:** Write `<plugin_dir>` files first (so an early crash never leaves both the merge guard and Lead rules absent), then surgically remove retired loose files and `gh-pr-merge-guard` from root `hooks.json`, then call `finalizeSuccessor`.
   - **Interrupted migration recovery & diagnostics:** If an error is caught after writing `<plugin_dir>` and before retiring loose files, the installation is left in a **half-migrated dual-install** state; the adapter's `catch` block (`src/antigravity-adapter.ts:634-650`, which checks whether all managed files remain unchanged) together with `recoverFailedSuccessor` (`src/receipt-lineage.ts:291-300`, which checks the receipt's target config file) retains the `pending` successor receipt and private backups whenever any file has changed. A hard crash never reaches that `catch` recovery path: the leftover `pending` receipt stays on disk and blocks subsequent install/update runs until recovered. `harness:doctor --host antigravity` must surface any leftover `pending` receipt as well as coexisting loose+plugin footprints with explicit recovery instructions. Stage 2 must include automated tests injecting failures at each migration step (after pending receipt write, mid-plugin write, between plugin write and loose retirement, mid-loose `hooks.json` edit, and before `finalizeSuccessor`).
2. **Explicit consent and fail-closed conflict checks:** `harness:install` / `harness:update` previews every loose file to delete or edit alongside the new plugin files and requires explicit confirmation before any write. Customized or unowned loose files block automatic deletion unless the user explicitly consents, preserving private backups under `$HOME/Projects/advanced-harness-backups`.
3. **Surgical cleanup of shared JSON files:**
   - **`hooks.json`:** If the loose `hooks.json` contains only `gh-pr-merge-guard` and its recorded after-state matches, delete `hooks.json` (recording exact before-state backup). If unrelated user hooks exist, surgically remove only `gh-pr-merge-guard`, format/write the remaining user hooks with backup, and never leave a broken file.
   - **`mcp_config.json`:** If `mcp_config.json` has empty `mcpServers: {}` and matches the harness's recorded after-state (and was absent before install), remove it cleanly; if it contains any user MCP servers or pre-existed install, leave it completely untouched.
   - **Out-of-plugin files:** Preserve `AGENTS.md` / `--context` model preferences, `~/.gemini/config/harness.model-preferences.json`, local `.git/info/exclude`, and the canonical-checkout Git hook across migration.
4. **V2 receipt lineage and `uninstallPruneRoot`:**
   - `discoverReceiptChain` currently keys Antigravity receipts on `<project>/.agents/hooks.json` or `~/.gemini/config/hooks.json`. Migration must either maintain explicit dual-target lookup (checking legacy `hooks.json` receipt chain when planning a plugin target) or preserve target continuity so earliest `before` baselines are never lost, while keeping `validateV2Receipt`'s closed top-level key allowlist intact (any new top-level receipt field would require a receipt version bump).
   - Retired loose files removed during migration must be recorded in `managedFiles` with `after: { absent: true }` (per repository receipt rules, an absent `after` state does not hold active foreign ownership). Whether the migration receipt coalesces the earliest `before` baselines from the prior loose-file chain or records a standalone migration snapshot from the live loose-file state is an open Stage 2 design decision (see Rollback below).
   - `uninstallPruneRoot` in `src/uninstall-target.ts` currently returns `dirname(dirname(target))` for project scope (assuming `<project>/.agents/hooks.json`) and `dirname(target)` for global scope (assuming `~/.gemini/config/hooks.json`). For `<plugin_dir>/plugin.json`, `uninstallPruneRoot` must remain `<project>` (project scope) or `~/.gemini/config` (global scope), and `pruneInstalledDirectories` must allow pruning empty `<plugin_dir>` and newly created empty `plugins/` while still never deleting top-level `.agents/`.

### Explicit uninstall and rollback implications

1. **Receipt-backed uninstall (`harness:uninstall --host antigravity`):**
   - Must continue supporting unmigrated loose-file receipts as well as plugin-layout receipts until loose installs are retired.
   - For plugin installs, uninstall restores/removes `<plugin_dir>` files matching recorded after-states, prunes empty `<plugin_dir>` (and empty `plugins/` if created by the install), restores external managed preference/context blocks, releases `.git/info/exclude` and canonical-checkout Git hook ownership, and **never** edits `~/.gemini/config/config.json`.
2. **Out-of-band Antigravity UI `DeletePlugin` removal:**
   - Under `planV2Restore` (`src/receipt-lineage.ts`), `scripts/uninstall-native-harness.ts` (which permits an absent non-OpenCode target file), and `runUninstallFlow` (`src/uninstall-cli-flow.ts`), UI deletion (`DeletePlugin`) behaves differently depending on the receipt's `before` state:
     - **Fresh plugin install** (all `<plugin_dir>` files recorded with `before: { absent: true }`): `planV2Restore` classifies missing plugin files as `already restored` (not a conflict), `prepareManagedFilePlan` skips those absent files, and `runUninstallFlow` **continues** to remove the external preference/context block (or global `harness.model-preferences.json`), prune empty created directories, and release `.git/info/exclude` and canonical-checkout Git hook ownership. Until `harness:uninstall` runs, those external artifacts remain behind and `harness:doctor` reports the missing plugin files.
     - **Migrated or pre-existing-file install:** Missing files with `before: { absent: true }` still classify as `already restored`, and retired loose files with `after: { absent: true }` match `expectedAfter` and restore their `before` state. Only a managed file whose recorded `before` and `after` are **both present** (for example, a pre-existing file overwritten in place and later deleted out-of-band) fails `planV2Restore` with `concurrently modified` and **blocks** uninstall (`runUninstallFlow` exits `1` before running preference/context, `.git/info/exclude`, or canonical-checkout Git hook cleanup).
   - Stage 2 `harness:doctor` and `harness:uninstall` guidance should handle both cases: detect a missing `<plugin_dir>`, inform fresh-install users that running `harness:uninstall` completes external cleanup, and provide explicit recovery steps (without fabricating prior baselines) when a `concurrently modified` conflict blocks uninstall.
3. **Rollback:**
   - **Pre-implementation rollback:** Because this ADR is `Proposed` and makes no code changes, rollback requires no action.
   - **Supported post-adoption rollback via receipt-backed uninstall:** Run `npm run harness:uninstall -- --host antigravity --scope <project|global>`. This reverts `<plugin_dir>` and restores the active receipt's recorded `before` baseline without modifying `~/.gemini/config/config.json`. Note that Antigravity documents (`agy-customizations` `plugins.md`) that user toggle entries in `config.json` persist across plugin deletion and reinstallation, so a leftover `"advanced-harness": { "enabled": false }` entry can leave a later reinstall silently inactive until re-enabled via the UI or `agy plugin enable` (tested in Stage 1 and flagged by the bounded read-only doctor/install check above). What `harness:uninstall` restores on a **migrated** receipt depends on the Stage 2 migration-receipt design:
     - **Strategy 1 — Coalesced receipt chain** (extending the loose-file receipt and preserving earliest `before` baselines): because harness-created loose files had `before: { absent: true }`, retiring them with `after: { absent: true }` causes uninstall to remove `<plugin_dir>` and restore the **earliest pre-harness baseline** (leaving originally harness-created loose files absent while restoring any pre-existing user `hooks.json`/`mcp_config.json`). Returning to loose-file packaging afterward is not performed by `harness:uninstall`.
     - **Strategy 2 — Standalone migration receipt** (`before` captures the live loose-file installation, `after` records plugin files plus `{ absent: true }` for retired loose files): uninstalling that receipt removes `<plugin_dir>` and **directly restores the loose-file installation** from `before` (making any separate reinstall redundant or conflicting), while reaching the pre-harness baseline requires a second uninstall against the prior loose-file receipt.
   - **Open Stage 2 decisions (not yet implemented or defined):** (a) choosing Strategy 1 vs. Strategy 2 for migration receipts, and (b) if Strategy 1 is chosen, deciding whether returning to loose-file packaging is supported via a documented prior-release-tag checkout workflow or a temporary legacy install mode during a transition window.

## Reconsideration

Reopen this decision when any of the following observable outcomes occur:

- The Stage 1 live runtime verification spike fails on plugin discovery, plugin-bundled `agents/<role>.md`, or Windows relative hook execution (`#94`) without a clean workaround.
- Antigravity enforces forced plugin-name slash-command prefixing or unresolvable `/grill-me` shadowing that degrades workflow command usability beyond acceptable UX.
- Project+global same-directory `config.json` toggle collisions cannot be avoided safely (for example, requiring distinct global/project directory names rather than `advanced-harness`).
- Upstream Google Antigravity Agent Plugins schema, `hooks.json` discovery, or `rules/` budget limits change materially.
- Antigravity introduces enforceable tool/hook sandboxing that changes the capability conclusions in [Antigravity capability matrix](../host-permission-capabilities.md#antigravity).

This ADR is also reviewed at each milestone close.

## References

- [ADR Index and Lifecycle](README.md)
- [Glossary: Hosts, installation and permissions](../glossary.md#hosts-installation-and-permissions)
- [Interactive installer: Google Antigravity](../installation.md#google-antigravity)
- [Global connections and project context: Antigravity desired model preferences](../configuration.md#4-antigravity-desired-model-preferences)
- [Host permission capability matrix: Antigravity](../host-permission-capabilities.md#antigravity)
- [Security guardrails](../../SECURITY.md#security-guardrails)
- Issues `#284` (Antigravity native plugin ADR), `#283` (declarative `.agents/agents/*.md` subagents), `#94` (Windows `hooks.json` path quoting), `#44` (Antigravity host support), and `#70` (model selection limits)
- Antigravity customization documentation (Agent Plugins 1.1.0 / v2.39.0+, unverified live): [Plugins](https://antigravity.google/docs/plugins.md), [Hooks](https://antigravity.google/docs/hooks.md), and [Rules](https://antigravity.google/docs/rules.md)
