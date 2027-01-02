# Interactive native-agent installer

For macOS-specific manual prerequisites, isolated preparation steps, expected outcomes,
and failure handling, see the [macOS validation checklist](macos-validation.md). It is
preparation only; live service/model validation remains a separate approval.

## Installable modules and presets (BH-080)

Every install deploys an always-installed **core** (guardrails, project context, version stamp, and receipts). On top of core, `harness:install` and `harness:update` select [modules](glossary.md#hosts-installation-and-permissions) through a [preset](glossary.md#hosts-installation-and-permissions) (`--preset <minimal|standard|custom>` and `--modules <list>`). On `harness:update`, omitting module flags preserves the active receipt's recorded selection (defaulting to `standard` only for legacy receipts without `modules`). On `harness:install`, omitting module flags defaults to `standard` (preserving non-TTY scripted flows); `--preset custom` without `--modules` opens the interactive module selector. See [ADR-020](adr/0020-installable-modules-and-presets.md).

| Module | Contents | Requires |
| --- | --- | --- |
| `memory` | Shared `MEMORY.md` and `worktreeDirectory` locations, learning review and pruning | core |
| `git` | Local Git exclude block and opt-in canonical-checkout hook | core |
| `preflight` | Installed preflight runtime and trusted policy | `memory` (`git` recommended) |
| `skills` | Procedure skills (`intendedRoles` advisory metadata) | core |
| `workflows` | Workflow commands (`/start-issue`, `/review-pr`, ...) | `memory`, `git`, `preflight` (`skills` optional) |

Presets:

- `minimal`: core + `skills`.
- `standard`: core + all five modules (`memory`, `git`, `preflight`, `skills`, `workflows`).
- `custom`: explicit comma-separated module list (or `none` for core only).

Unmet dependencies (including `workflows` without `memory`, `git`, or `preflight`, or `preflight` without `memory`) are rejected with exit code `2` before any file, backup, or receipt write. Guardrails are never selectable or removable. The `5-role` [profile](glossary.md#hosts-installation-and-permissions) is listed but not available on any host (see Installation profiles below).

Selected modules are recorded in the optional `modules` field of lineage receipts (v2 and v3). Existing receipts without `modules` remain valid and default to `standard`. When a module is omitted, generated role prompts and workflow commands replace only the matched sentence/clause referencing the absent module with an explicit `Module not installed:` notice from the single canonical source files; `harness:install` and `harness:update` never maintain a second hand-written copy. `harness:doctor` reports the active `Modules (<scope>)` summary for OpenCode and scans OpenCode role system prompts and receipt-owned Markdown command files for references to omitted modules, emitting a warning if any file is unreadable; module-reference scanning for Claude Code, Antigravity, and Codex emitted artifacts is not yet implemented in doctor.

```text
npm run harness:install -- --preset minimal --scope project --project <directory>
npm run harness:install -- --preset custom --modules memory,git,preflight --scope global
npm run harness:update -- --preset standard --scope project --project <directory>
```

## Uninstall (BH021)

Installer receipts are stored privately under `$HOME/Projects/advanced-harness-backups` or the isolated `ADVANCED_HARNESS_RECOVERY_DIR`. Receipt-backed uninstall discovers the active receipt for the selected target and host:

```text
npm run harness:uninstall -- --scope global
npm run harness:uninstall -- --scope project --project <directory>
npm run harness:uninstall -- --host claude-code --project <directory>
npm run harness:uninstall -- --host antigravity --scope project --project <directory>
npm run harness:uninstall -- --host antigravity --scope global
```

Without `--host`, uninstall targets OpenCode. `--host claude-code` restores the footprint recorded at `<project>/.claude/settings.json` (project scope) or `~/.claude/settings.json` (global scope). `--host antigravity` targets `<project>/.agents/hooks.json` (project scope) or `~/.gemini/config/hooks.json` (global scope). Each host reads only its own receipts; a receipt for one host is never restored by another. After managed files are removed, only directories the install created and that are now empty are pruned, bounded by the project root (or your home directory for a global Claude Code install, or the Antigravity global config directory); the top-level `.claude` and `.agents` folders are left in place. If you edited `CLAUDE.md` or `AGENTS.md` outside its harness block (the marked Lead or model-preference section), uninstall removes only that block and keeps your edits, including edits a later update recorded as installed content. It also removes the `@AGENTS.md` line the installer added to `CLAUDE.md`, unless the file already had that line before install. Line-ending conversion alone does not count as an edit. An edited, missing, or duplicated harness block blocks uninstall with a conflict and no writes, as does any other managed file you edited after install. An `AGENTS.md` whose only harness addition is the unmarked `--context` pointer line has no block to remove, so editing it also blocks. A retry after a partly completed uninstall stops at a file whose block is already gone; use the reported backups to recover. A missing target is never recreated during uninstall. With `--project`, uninstall also releases the host's owner from the [local Git exclude block](#local-git-exclude-for-harness-scratch-state-bh-038). The block itself is removed only after its last owner releases it.

For an OpenCode install, uninstall also handles the [installed preflight runtime](preflight.md#installed-preflight-runtime-and-update) folder (`<home>/.advanced-harness/preflight/opencode-<scope>[-<project ID>]`). It removes only the runtime files the receipt owns whose bytes still match the recorded digest, and removes the folder only when it is empty afterwards. A locally modified runtime file, or any file in that folder the receipt does not own, stays in place; uninstall lists each kept file with its reason and does not block on it. The planned removals and kept files are shown before the `uninstall` confirmation. Cancelling removes nothing.

`--config <opencode.json|opencode.jsonc>` is OpenCode-only and is rejected with other hosts. Use it to select a specific config within that scope, or `--receipt <receipt>` to select a specific receipt. Ambiguous or invalid receipt history stops the operation; review the chain before retrying. For an existing installation, `--adopt-existing` is a separate provenance-only mode; optional `--before-config <known-before-config>` supplies same-path historical evidence. First answer **“Adopt all detected agent fields for removal?”** (default No). Yes selects only present supported fields on the eight known roles for unknown-history removal; one grouped acknowledgment is required. Root `default_agent` and `model` are always prompted separately and default to keep. No asks once per detected agent; keep is the default, and restore requires supplied same-path evidence. Per-agent removal also requires an acknowledgment. Custom agents, other fields, absent fields, and unrelated settings are excluded. An ownership/history warning precedes the grouped choice. A final `adopt` confirmation records provenance only; it changes no config and does not uninstall. A later, separate uninstall preview and `uninstall` confirmation are required. Automated prompt-flow tests compose decisions with adoption/uninstall planning; manual interactive CLI QA remains pending. Do not apply this workflow to a live installation.

### Isolated uninstall/adoption QA (no installer/runtime calls)

In a disposable PowerShell terminal, create an isolated config/evidence pair and route
recovery output to that fixture. This flow invokes only the interactive uninstall CLI;
it does not run `harness:install`, launch OpenCode, or call runtime verification:

```powershell
$qa = Join-Path $env:TEMP ('bh021-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $qa | Out-Null
$env:ADVANCED_HARNESS_RECOVERY_DIR = Join-Path $qa 'recovery'
'{"agents":{"lead":{"model":"provider/new"}}}' | Set-Content -NoNewline (Join-Path $qa 'opencode.json')
'{"agents":{"lead":{"model":"provider/old"}}}' | Set-Content -NoNewline (Join-Path $qa 'before.json')
npm run harness:uninstall -- --config (Join-Path $qa 'opencode.json') --adopt-existing --before-config (Join-Path $qa 'before.json')
```

At the bulk question answer `N`, then choose `restore` for Lead and accept default
`keep` for other detected agents and root settings; every present root default is asked
separately even if Lead is restored. Type `adopt` at the final
provenance confirmation. Verify the
config remains byte-identical and a `native-adoption-*.json` appears in recovery.
Then run receipt-backed uninstall separately using that exact receipt path; review
the preview, type `uninstall`, and confirm only the selected model field is restored.
Repeat uninstall with the same receipt to confirm no new config backup is created.
Use `--adopt-existing` without `--before-config` to validate keep-unmanaged and
acknowledged-removal behavior. Also repeat with `y` at the bulk question, acknowledge
unknown history once for the agent group, and verify the receipt contains only present
supported known-agent fields; root prompts still appear and should be kept. Test blank/default responses and refusal of the final
`adopt` confirmation on a disposable fixture, verifying the config remains unchanged
and no receipt is created. After QA, remove only this disposable `$qa` directory
and clear the process-local variable with `Remove-Item Env:ADVANCED_HARNESS_RECOVERY_DIR`.

Run from the Advanced Harness checkout with Node.js 24. The installer CLI is [`scripts/install-native-harness.ts`](../scripts/install-native-harness.ts):

```text
npm ci
npm run harness:install
```

The installer asks for host and scope, reads existing OpenCode configuration when applicable, and asks for a model and reasoning variant for **each of the eight agents**. Existing role model assignments, including expanded model objects and variants, are preserved by default; a separate per-role confirmation is required to replace one. OpenCode can install canonical workflow slash commands (`/start-issue`, `/review-pr`, `/address-pr-feedback`, `/report-defect`, `/assess-debt`, `/grill-me`, `/pr-merged`) into `<project>/.opencode/commands/` or `<globalConfig>/commands/`. Canonical procedure skills under `skills/` are deployed with receipt tracking by OpenCode, Claude Code, and Antigravity; Codex procedure skills are compilation-only and are not deployed. Binary supporting files are preserved byte-for-byte. New/outdated files are selected, customized or unowned files remain unchanged unless explicitly replaced, and matching pre-existing content does not establish installer ownership. Deployed skills are recorded in the same v2 `managedFiles` receipt as other host artifacts. Uninstall restores exact prior bytes or removes a created file only when the receipt's after-state still matches; changed files conflict before writes. Files not emitted by a later source release remain managed and are not automatically retired. Workflow command files use the same preview/receipt lifecycle. Nothing is written until the final install/update confirmation. Enter at a model prompt explicitly accepts its displayed suggestion; there is no automatic substitution on model-access failure.

Procedure skills use `.opencode/skills/` (OpenCode), `.claude/skills/` (Claude Code), and `.agents/skills/` for project Antigravity; global installs map to the corresponding host-global `skills/` directory. These reusable procedures are separate from Antigravity/Claude workflow skills or OpenCode slash commands. A pre-existing identical file stays unowned. Another host's active receipt claiming a selected path blocks the write; there is no co-ownership or reference counting. Binary content in v2 receipts uses a validated optional `contentBase64` state with SHA-256 over decoded bytes. Text and legacy unencoded UTF-8 evidence keep their existing form; digest-only restoration safeguards remain unchanged. Readers that do not support this encoding reject the unfamiliar state rather than treating it as text.

Examples:

```text
npm run harness:install -- --host opencode --scope global
npm run harness:install -- --host claude-code --scope project --project "C:/Users/you/Projects/android-app" # Claude Code project scope (not runtime-validated)
npm run harness:install -- --host claude-code,antigravity --scope project --project "C:/Users/you/Projects/android-app" # blocked: mixed-host installs are not supported
npm run harness:install -- --host all --scope project --project "$HOME/Projects/android-app" # mixed selections are refused
npm run harness:install -- --help
```

`--host <opencode|claude-code|antigravity|codex|cursor|all>` accepts host selections. OpenCode, Google Antigravity (#44), and Claude Code (#43; project or global scope, #146) support native installation. Codex (#45) supports global scope only, one process per role; Cursor (#46) is not implemented. Any selection containing an unimplemented host, and any mixed or `all` selection, is rejected before adapters or filesystem mutations. Without `--host`, `harness:install` and `harness:update` prompt for a single host (Enter keeps `opencode`); a comma-separated, `all`, or unknown answer is re-asked rather than rejected, so run the command once per host. Workflow and procedure artifact compilation is a pure library operation, not installation; Codex does not deploy canonical procedure artifacts, and caller-bound invocation artifacts are never automatically written as reusable commands.

Antigravity install likewise requires a typed `yes`; Enter, `no`, or any other answer cancels with no file, backup, or receipt written.

Antigravity child roles compile as [declarative subagent](glossary.md#roles-and-agents) Markdown definitions under `.agents/agents/<role>.md` (project scope) or `~/.gemini/config/agents/<role>.md` (global scope) with YAML frontmatter (`name`, `description`, `subagent: true`, `model`, and per-role `tools` allowlists). `researcher` and `planner` receive read-only tools (`read_file`, `grep_search`, `find_by_name`, `list_dir`); `external` (`gh`, `git push`), `reviewer` (lint/build/unit checks), and `qa` (runtime/E2E checks) receive read-only tools plus `run_command` without `write_file`/`edit_file`; `operator` (shared `MEMORY.md` updates and approved `AGENTS.md`/`AGENTS.personal.md` consolidation) and `implementer` receive read-only tools plus `write_file`, `edit_file`, and `run_command`. `advanced-harness-lead.md` stays concise with Lead's orchestration contract, human approval gates, and execution constraints instead of duplicating full child role bodies. Antigravity frontmatter does not express an MCP server/tool allowlist, so External's `tools` list contains built-in tools only and MCP exclusivity remains instruction-only. Furthermore, `run_command` can still modify files (for example via redirects, `sed -i`, or `git checkout`) and is **not a write boundary**: `external`, `reviewer`, and `qa` are instructed never to modify application, test, or configuration source. **Not verified at runtime:** Antigravity's runtime discovery of `.agents/agents/*.md`, recognition of `subagent: true` and the configured `tools` identifiers, and live enforcement of per-role `tools` allowlists (live verification was waived on #283).

### Claude Code (project scope)

`--host claude-code --scope project` first asks for each role's model: a listed number, an alias (`sonnet`, `opus`, `haiku`, or `inherit` for the main session's model), or a full model ID such as `claude-sonnet-5-5`. Enter keeps the model in the installed role file, otherwise the README preset. Claude Code exposes no model catalog to this harness, so **discovery is unsupported**: only syntax is checked (no spaces, at most 100 characters), a full ID is written as typed, and availability or entitlement is never established. An invalid answer is re-asked; after three invalid answers for one role, or if the prompt is closed, installation stops with no file, backup, or receipt written. Nothing is substituted.

Then it asks which MCP servers **External** may use (#279, [ADR-013](adr/0013-claude-code-external-mcp-exposure.md)). Nothing is discovered or guessed: type the server names you configured in Claude Code, comma-separated. Accepted forms are `name`, `mcp__name__`, or `mcp__name`, which are normalized to `mcp__<name>__*`; characters outside `a-zA-Z0-9_-` become `_` (so `my.server` becomes `my_server`). Enter keeps the previously installed selection (none if there was none), and `-` or `none` clears it. Empty values, whitespace, `*`, `__` within a name, a bare `mcp`, duplicates, and names that normalize to the same value are rejected. After three invalid answers installation stops with no writes. For a selection, the installer first prints the normalized server names (for example `my.server` is shown as `my_server`), then a second prompt asks for read-only allow rules, each typed in full as `mcp__<server>__<exact tool>` or `mcp__<server>__<prefix>*`, using those normalized names. Server-wide rules (`mcp__<server>`, `mcp__<server>__`, `mcp__<server>__*`) and rules for unselected servers are rejected; the rejection lists the selected servers. The harness does not guess tool names, so you must know which read-only tools each server exposes. The summary lists the normalized servers and allow rules before confirmation. If you decline to overwrite a customized `external.md`, the new MCP selection is not applied anywhere: `settings.json`, the `CLAUDE.md` block, and the receipt keep the previously installed selection, and the installer says so. When a customized `external.md` is present and the MCP selection changes, the early summary labels the MCP values as requested; after the overwrite decision it prints the applied selection, plus a revised file list if `external.md` is kept. Only External receives the `mcp__<server>__*` tools; every other role denies `mcp__*`. No MCP server is started or contacted by the installer.

**Global-scope disclosure:** permission rules in `~/.claude/settings.json`, including MCP allow rules, apply to **every Claude Code session on the machine**, not only harness roles.

It then shows the planned files and the fail-closed mapping, and requires a typed `yes`. Enter, `no`, or any other answer cancels with no file, backup, or receipt written. It writes:

- `CLAUDE.md`: a marked Lead block (`<!-- advanced-harness:lead:start -->` … `<!-- advanced-harness:lead:end -->`) followed by `@AGENTS.md`. Content outside the markers is preserved. Malformed or duplicate markers are refused.
- `.claude/agents/lead.md` plus `operator`, `external`, `researcher`, `planner`, `implementer`, `reviewer`, and `qa` subagents, each with the chosen `model`. The README presets are the fresh-install defaults: Lead, Researcher, Implementer, and QA `sonnet`; Operator and External `haiku`; Planner and Reviewer `opus`. The Lead block's child table lists the chosen models. If you decline to overwrite a customized role file, the model entered for it is not applied and the installer says so.
- `.claude/commands/` with the eight workflow commands.
- `.claude/settings.json`, merged: `"agent": "lead"`, deny `Bash(gh pr merge)`/`Bash(gh pr merge *)` and the `gh.exe` variants, deny `Read`/`Edit` of the [sensitive paths](../SECURITY.md#security-guardrails) and `Bash` destructive Git commands, deny `Bash(git fetch *--upl*)`, `Bash(git fetch -u*)`, and `Bash(git fetch * -u*)` (`--upload-pack` and `-u` forms, [ADR-005](adr/0005-claude-code-operator-bash.md)), and prompts for `.env` reads. With an MCP selection it also adds the typed read-only `permissions.allow` rules. A changed selection replaces the earlier harness allow rules rather than accumulating them; `none` removes them. Unrelated keys are preserved. An existing different `agent` value blocks installation. No server-wide allow or ask rule is written.

The fetch deny rules have pattern limits (ADR-005): `Bash(git fetch -u*)` and `Bash(git fetch * -u*)` also match harmless arguments that begin with `-u`, and forms such as `git -c … fetch`, `git -C <dir> fetch`, or wrapped or scripted commands are not covered. They are a guardrail, not a sandbox, and Claude Code's matching of these patterns is not runtime-verified.

Per-role tools use `tools` allowlists plus `disallowedTools`. Lead can read, search, ask the human, and delegate only to the seven children. Operator and Implementer can edit (prompted). External can use Bash, WebFetch, and WebSearch (prompted, with the source's allow exceptions downgraded to prompts). Implementer, Reviewer, and QA have **no Bash tool** because the source's per-role `git`/`gh` deny patterns cannot be scoped exactly in Claude Code. Operator has Bash for local Git and worktree bootstrap ([ADR-005](adr/0005-claude-code-operator-bash.md)): its `git push`, `git pull`, `git clone`, and `gh` denies are advisory and not enforced, its Bash calls use Claude's default prompts, and its `git fetch --upload-pack`/`-u` denies are project settings rules. External's `tools` list gets `mcp__<server>__*` for each selected server; every other role (Lead included) has `mcp__*` in `disallowedTools`. OpenCode Code Mode and the MCP service aliases (Jira, GitHub, Figma, Stitch) still have no Claude identity, and no `.mcp.json` is written. Customized files prompt with default `no`; overwrites are backed up.

**MCP limits (not runtime-verified):** Claude Code's matching of `mcp__<server>__*` wildcards, of the `mcp__*` deny, and of the typed allow rules has not been checked against a live Claude Code session. The harness also does not discover servers, so a mistyped name silently grants nothing. Use `/mcp` or your Claude Code settings to confirm the server names you typed. **Ownership (#295, [ADR-016](adr/0016-claude-code-settings-per-entry-ownership.md)):** the receipt records each `deny`, `ask`, and `allow` rule the harness added to `.claude/settings.json` (its owned settings entries), plus the `agent` value it set and any `permissions` keys it created. Rules you already had before install are never owned. Uninstall removes only the owned entries and keeps your other entries and edits, so editing `settings.json` after install no longer blocks uninstall: the preview lists `settings.json: remove harness entries; keep your edits` before the prompt. Uninstall stops with no writes if the file changes while the prompt is open. An `agent` you changed away from `lead` and a copy of a harness rule you added by hand are kept and reported. Changing the MCP selection or choosing `none` removes only the allow rules the harness owns, and each retired rule is listed before you confirm; allow rules you added by hand are kept. A receipt written before this change has no ownership record: the next install or update derives it from the first install and lists entries it could not attribute as `not attributed; kept`, while uninstall keeps the earlier whole-file behavior for that receipt.

**LiteLLM or other proxies:** if Claude Code reaches models through a LiteLLM gateway, the gateway's configuration may also limit which tools or models are available; this is not checked by the harness. Prefix discovery (which `mcp__<server>__` names exist) is done by you, not by the harness, and the harness does not configure LiteLLM. Claude Code is documented to disable MCP tool search when `ANTHROPIC_BASE_URL` points to a non-Anthropic host such as a LiteLLM proxy, and LiteLLM documents setting `ENABLE_TOOL_SEARCH=true` to re-enable it. The harness does not set or check this variable, and its effect on External's tool visibility is not runtime-verified. Live LiteLLM behavior is not verified here.

**Global scope** (`--scope global`, #146) writes the same files to the Claude Code user directory, which both the CLI and Claude Code Desktop read: `~/.claude/CLAUDE.md`, `~/.claude/agents/`, `~/.claude/commands/`, and `~/.claude/settings.json`. Lead becomes the default agent in every session unless a project's `.claude/settings.json` selects another, and the deny/ask rules and any MCP allow rules apply to every project and session on the machine; the installer says so before confirmation. `~/.claude/CLAUDE.md` gets no `@AGENTS.md` import (it would resolve under `~/.claude`); the Lead block tells Lead to read the current project's `AGENTS.md` instead. No project file or local Git exclude is touched. A project-level install takes precedence over a global one.

The same adapter handles `harness:update --host claude-code`, including the model prompts; pressing Enter for every role keeps the installed models, and the run is a no-op when everything matches. `harness:doctor --host claude-code --project <dir>` inspects the project install, or the global one in `~/.claude` when the project has none. It reports the MCP selection it reads from the active receipt (`claudeMcp`); an install from before #279 has no such field, so doctor and update fall back to External's installed `mcp__` tools and typed allow rules. Doctor prints non-blocking **warnings** separately from **issues**; only issues make it fail. Warnings cover a malformed `mcp__` prefix (judged by the installer's own validator), one warning for each recorded server whose `mcp__<server>__*` entry External no longer carries, and a malformed or server-wide `mcp__` allow rule under a recorded server. An issue is reported when a role other than External can see MCP tools or does not deny `mcp__*` in `disallowedTools`. Only harness-owned markers (`.claude/agents/lead.md` or the Lead block in `CLAUDE.md`) count as an install, so an unrelated project `CLAUDE.md` or `settings.json`, or a plain `~/.claude/settings.json`, does not hide or fake one, and checks the files, subagent frontmatter (any syntactically valid `model` is accepted as an explicit choice; a missing or invalid one is reported), the Lead block, and the settings rules. It does not invoke Claude Code.

**Receipt version (#279, #295):** Claude Code install and update receipts are written as **version 3** (the version 2 schema plus the optional `claudeMcp` selection and the optional `claudeSettings` ownership record). A successful uninstall also records the restored marker (`claudeSettingsRestored`) on a new receipt in the same chain. Harness versions before #279 do not read version 3 receipts, and versions before #295 refuse a receipt that carries `claudeSettings` or the restored marker, so an older `harness:uninstall --host claude-code` fails on them rather than restoring files. Read [Downgrading](#cumulative-v2-recovery-receipts) before you downgrade. Other hosts keep writing version 2.

**Preflight runtime (ADR-014, #265).** Install and update also write the installed preflight runtime for each scope to `<home>/.advanced-harness/preflight/claude-code-global` or `<home>/.advanced-harness/preflight/claude-code-project-<project ID>`, with forward slashes on every OS. It stays outside the project and outside `~/.claude`. Operator's prompt then runs `node "<that folder>/scripts/preflight.ts"` in place of `npm run harness:preflight --` and points to `<that folder>/docs/preflight.md`, so Operator's preflight does not depend on the harness checkout at run time. Both install and update write the runtime files before finalizing the successor receipt; the runtime files and `runtime.json` are receipt entries recorded by digest. Install refuses a locally modified or unowned runtime file before any prompt, with nothing written. Update lists the runtime files in its preview and asks before it replaces a locally modified or unowned one, with default No; declining cancels the whole update with no configuration, receipt, backup, or runtime change. Install and update still need the harness checkout, which supplies the runtime sources. `harness:doctor --host claude-code` prints the status and drift of each inspected scope's runtime folder, read-only; like the OpenCode report, it does not change the exit status. See [the preflight guide](preflight.md#installed-preflight-runtime-and-update). Project-scope `.claude/agents/` files embed an absolute path under the installer's home directory, which is machine-specific if committed for teammates or CI.

Not verified here: Claude Code discovery of subagents, `agent: lead`, `Agent(...)` delegation, `tools`/`disallowedTools` semantics, Bash deny matching, command placeholders, or MCP wildcard matching. Operator's advisory denies and the prompt behaviour of its Bash calls are not runtime-verified either. Run the documented human smoke before relying on these behaviors.

### Installation profiles and the solo profile (#281)

`harness:install` and `harness:update` accept `--profile solo|8-role`. `8-role` is the default: Lead plus seven child role agents (eight agents). Each profile is reported with its real count, for example `8-role: 8 agents (Lead + 7 child roles)` or `solo: 1 session agent, 0 child roles`.

| Profile | Where it is available | What it installs |
| --- | --- | --- |
| `8-role` | every host and scope | The current eight-agent install, unchanged |
| `solo` | Claude Code, project scope only | One solo block in `CLAUDE.md` (never `AGENTS.md`), no `.claude/agents/*.md` files, no Lead block, no `agent` key in `.claude/settings.json`, and only `/grill-me` (with the `workflows` module) |
| `5-role` | none | Listed as unavailable: not available on any host (needs #128, #129, #228) |

Solo is blocked with exit code 2 and no writes for global scope, for any other host, and for `5-role`. Install prompts for a profile only when `--profile` is omitted, no profile is recorded for the project, and solo is offered for the host and scope; Enter keeps `8-role`, and an invalid answer is asked again. When a profile is already recorded (an active install), the install keeps it without a prompt. Scripted runs should pass `--profile`:

```bash
npm run harness:install -- --host claude-code --scope project --project "$HOME/Projects/app" --profile solo
```

`harness:update` never asks for a profile. It keeps the recorded profile. A different `--profile` exits 2 with the message "Profile switching not yet supported; uninstall, then install with --profile <profile>", and nothing is written. Switching is a migration and is deferred (ADR-0021 D7). To change profile, run `npm run harness:uninstall -- --host claude-code --scope project --project <directory>`, then install with the other profile. After that uninstall the project has no installed profile, so either profile may be installed next; uninstalling the second install restores the project files as they were before it.

**Global Claude Code harness install.** Solo is project scope only, and a global Lead install would also apply its rules to the project. While a global Claude Code harness install is present, a solo install or update exits 2 before any prompt, backup, or write, and names what it found: an active receipt for `~/.claude/settings.json`, or the harness Lead file or block in `~/.claude`. A global install that was uninstalled does not count. Remove the global install with `npm run harness:uninstall -- --host claude-code --scope global`, then rerun. If a global install appears after a solo install, `harness:doctor` reports it as a problem for the project.

The solo profile keeps the same project settings deny and ask rules as `8-role`, with the same per-entry ownership. Presets and modules work as before. `harness:doctor` reports the profile and flags, as problems, a harness-marked file at a role name under `.claude/agents/`, an agent key in `.claude/settings.json` or `.claude/settings.local.json`, a global harness install, a missing solo block, or missing deny rules. A file at a role name with no harness marker is a non-blocking warning: it is your file, so the doctor gives no removal advice and leaves it alone.

**Separation of duties is lost.** The solo profile has no independent Reviewer, QA, or Operator. Its self-review rule states that self-review does not replace independent review. The solo profile is not claimed to match the 8-role profile in outcome; no comparison has been run.

Enforced versus instruction only, for the Claude Code solo profile:

| Control | Enforced by the project settings | Instruction only |
| --- | --- | --- |
| `gh pr merge` (and the `gh.exe` variant) | Denied | Human-only merge in the solo block |
| Destructive Git (`git reset --hard`, `git clean`), force pushes in the listed forms (`--force`, `-f`, `--force-with-lease`, `+refspec`), `git fetch --upload-pack`/`-u` | Denied | Also stated in the solo block |
| Read and Edit of sensitive credential paths | Denied | None |
| Read of `.env` and `.env.*` | Ask (prompts; not a deny) | None |
| Conversational approval gates and the human-only plan approval | None | Instruction only |
| Self-review before presenting work | None | Instruction only; not independent review |
| Remote Git push, pull, and clone; `gh` routes other than the merge | None | Instruction only (no Operator role scopes them) |
| Bundled short force flags such as `git push -uf` (not matched on Claude Code); `gh api` merge routes | Not matched by the deny rules (residual gap) | Instruction only |
| Procedure skills that name Reviewer, QA, or Operator | None | Read as "you, with the human's approval" |

Claude Code's loading of settings and its deny-rule matching are not runtime-verified by this harness (see the Claude Code notes above). Run the documented human smoke before you rely on solo's enforcement.

### Google Antigravity

`--host antigravity` (project or global scope) first asks for each child role's **runtime tier**: a listed number or `inherit` (the session model), `flash_lite`, `flash`, or `pro`. Enter keeps the tier in the installed declarative subagent frontmatter (`.agents/agents/<role>.md` or `~/.gemini/config/agents/<role>.md`, falling back to a legacy Lead rule table on upgrade), otherwise the README preset. Lead always runs on the session model and is not prompted. The harness configures the selected tiers in child subagent YAML frontmatter `model` fields; exact-ID Antigravity host acceptance and routing remain unverified. The harness has no model catalog, so exact per-role model binding and discovery are unsupported. `advanced-harness-lead.md` holds Lead's orchestration and approval rules. An invalid answer is re-asked; three invalid answers for one role, or a closed prompt, stop with no file, backup, or receipt written. If you decline to overwrite a customized subagent file, the entered tier for that role is not applied and the installer says so. The [desired model labels](configuration.md#4-antigravity-desired-model-preferences) follow and do not change the tiers. `harness:update --host antigravity` uses the same prompts; `harness:doctor --host antigravity` validates the Lead rule and all seven declarative subagent files, lists the installed tiers, and reports a missing or invalid one. It also runs an offline size/token-estimate check across discovered always-on rules (`AGENTS.md`, `GEMINI.md`, `.agents/rules/*.md`, and global `rules/*.md` when inspected) and warns when their combined size approaches (≥ 16,000 estimated tokens) or exceeds Antigravity's 20,000-token `defaultRulesBudget`, where over-budget rules may be demoted to file-path pointers.

**Preflight runtime (ADR-014, #265).** Install and update also write the installed preflight runtime for the scope being installed: `<home>/.advanced-harness/preflight/antigravity-project-<project ID>` for project scope, or `<home>/.advanced-harness/preflight/antigravity-global` for global scope, with forward slashes on every OS. It stays outside the project and outside `~/.gemini`. The install preview names the installed command `node "<that folder>/scripts/preflight.ts"`. Generated Antigravity instructions name that command: the Operator and External declarative subagent files use it, not the checkout command. Both install and update write the runtime before finalizing the successor receipt; install refuses a locally modified or unowned runtime file before any prompt, with nothing written. Update lists the runtime files in its preview and asks before it replaces a locally modified or unowned one, with default No; declining cancels the whole update with no configuration, receipt, backup, or runtime change. An install without a harness version stamp stops before any prompt or write. Install and update still need the harness checkout, which supplies the runtime sources. `harness:doctor --host antigravity` prints the status and drift of each inspected scope's runtime folder, read-only; it does not change the exit status. See [the preflight guide](preflight.md#installed-preflight-runtime-and-update). Project-scope `.agents/agents/` files embed an absolute path under the installer's home directory, which is machine-specific if committed for teammates or CI.

### OpenAI Codex (global scope, one process per role)

`harness:install --host codex` and `harness:update --host codex` install at **global scope only** (`--scope project` is refused before any prompt; the scope prompt defaults to `global` for Codex). Codex custom agents inherit the parent session's sandbox, approval and MCP settings, so the harness does not use them: each child role runs as its own `codex exec` process (issue #45). Existing role model and effort values are shown as defaults; Enter preserves them. New roles have no guessed assignment and require explicit model/effort values. Each required assignment has at most three invalid attempts; prompt rejection/closure exits before writes.

**What is installed (#45):** profiles live in `~/.codex`, which is why Codex is global only:

- `~/.codex/harness-<role>.config.toml` for the seven child roles: the chosen model and effort, the role instructions, `approval_policy = "never"` (a child cannot prompt), and a sandbox derived from the role source. Each profile's developer instructions open with generated **Codex host notes** (issue #328): they map the role's OpenCode-oriented instructions to Codex, from the role's derived sandbox, shell and MCP policy, and they do not change any of those settings. The source instructions follow unchanged. Operator and External get `danger-full-access`: their sandbox does not restrict file writes, shell or network, and the profile's `network_access` line has no effect there. External may use only the MCP servers you select. Implementer gets `workspace-write`, because its source policy denies `git *`; Researcher, Planner, Reviewer and QA get `read-only`. Every installed profile has the managed `sandbox_workspace_write.writable_roots = []` baseline. The launcher re-applies an empty list for other roles and the single validated linked-worktree root for Implementer on launch and resume. The installer lists the full-access roles before you confirm.
- `~/.codex/advanced-harness/codex-role.mjs`, the launcher Lead runs (`node <launcher> <role> --cd "<worktree or project>" --task "<task>"`, plus `--resume <threadId>` for a follow-up). For roles other than Implementer, `--cd` is recommended so the role starts in the task worktree; if it is omitted, the launcher uses the current directory. Implementer additionally requires an absolute `--cd <canonical linked-worktree-root>`; any `--cd` must name an existing directory, or the launcher stops before a role starts. Each new thread is recorded as its own file in `~/.codex/advanced-harness/role-threads/`, so concurrent launches cannot lose each other's records: a non-Implementer thread holds its role name (`reviewer`, for example), and an Implementer thread holds a JSON object with its role and Git worktree identity. Each file is created whole, through a temporary `.tmp-*` file, so a partly written record is never read, and a resume is refused before anything runs unless the thread was started by the same role: a resumed thread keeps its earlier instructions and history, so it must not run under another role's permissions. Malformed records stop every launch before a role starts. If a role finishes but its thread cannot be recorded, the launcher still prints the role's thread ID, exit status and result, marked Needs your decision, so the task is reviewed rather than repeated blindly. It re-applies the role's sandbox, approval, network, model and effort with `-c` on every launch **and resume**, because `codex exec resume` takes no profile and would otherwise fall back to the base config. Every child process runs with Codex plugins disabled (`--disable plugins`) for the listing, the launch and the resume, so a **plugin-provided MCP server** is not listed and cannot be selected for External; only servers defined as `[mcp_servers.<name>]` in `config.toml` can be. The launcher turns off every MCP server that `codex mcp list` reports, except that External gets the servers selected at install turned on, on launch and resume, with their `disabled_tools` still applied. It refuses to launch if that listing, or External's recorded selection, cannot be read; a failed listing names the role and Codex's stderr reason and starts nothing.
- Implementer alone must be launched with an absolute `--cd` set to the exact canonical root of a linked Git worktree (not the canonical checkout or a subdirectory). Profiles install an empty writable-roots baseline; fresh and resumed Implementer argv replace it with the one validated worktree root. This configures the intended writable scope but does not prove Codex filesystem confinement. Other roles retain their normal launch requirements. Its thread record binds the canonical worktree root and linked Git administration identity; legacy Implementer records cannot resume. A different worktree is rejected before any Codex subprocess. Local Git identity checks discard inherited Git repository-selection overrides.
- Troubleshooting: if Implementer reports a missing explicit canonical root, linked-worktree requirement, or legacy/mismatched thread, start a fresh Implementer task from the intended linked-worktree root. Do not edit thread records to bypass the binding. Unexpected or malformed entries in the thread directory stop launches; inspect them manually and preserve anything not clearly attributable to the harness. A temporary file there named `.tmp-<pid>-<16 hex>` is a launch's temporary recording file, from a launch in progress or one interrupted while recording. It is not a binding, and launches ignore it. Any other `.tmp-*` name there is unexpected and stops launches until you remove it. `harness:uninstall` keeps every `.tmp-*` file and reports it.
- The empty writable-roots array plus launcher preflight narrows the intended Implementer boundary, but Codex filesystem enforcement is version/host dependent and is not proven by static checks. The isolated Windows smoke must verify an actual outside-worktree write denial; see [Codex smoke cases](smoke-test-plan.md#smk-cx-codex-global-role-process-lifecycle-smokecodex-lifecyclesmokets).
- `~/.codex/advanced-harness/role-status.schema.json`, so each role ends with the four-state status (Working, Checking, Ready, Needs your decision).
- A managed Lead block in `~/.codex/AGENTS.md`; other content there is preserved. Lead is your Codex Desktop session: it keeps the read-only baseline, never acts itself, and launches roles outside its sandbox. A sandboxed Lead cannot start a child `codex` process, so **you grant host permission for every launch**: Codex Desktop's host permission prompt shows the full command (role and task) and offers only "approve once", and that prompt is the checkpoint for the role's work. For Operator and External, which run with `danger-full-access`, that prompt is the only checkpoint the sandbox leaves: nothing in the profile limits what the process does once permitted.
- `~/.advanced-harness/preflight/codex-global/`, the installed preflight runtime (ADR-014). Role text that uses the preflight command names `node "<folder>/scripts/preflight.ts"` and `<folder>/docs/preflight.md`, so Operator does not depend on a harness checkout. Install and update both write it before the receipt is finalized; install refuses a locally modified or unowned file before any prompt. Update lists its files in the preview, writes missing or outdated owned files before finalizing the successor receipt, and asks before replacing a locally modified or unowned file (default No; declining stops the whole update with no writes). A project-scope install or update exits 2 before any prompt and creates no project runtime folder. `harness:doctor --host codex` reports the runtime status read-only, without changing its exit status. See [installed preflight runtime and update](preflight.md#installed-preflight-runtime-and-update) for the full rules.
- `[features] multi_agent = false` in `config.toml` when unset, so Lead cannot spawn in-process subagents that would share its sandbox. An explicit user value is kept and reported by the installer and doctor. A file that already sets `features.*` dotted keys gets a dotted `features.multi_agent = false` instead; a `features = { ... }` inline table without `multi_agent` stops the install, with no changes, until you edit it.
- Existing `sandbox_mode` and `approval_policy` values in `config.toml` are kept. These settings are Lead's own, not the role profiles'. The launch prompt needs Lead on `read-only` with the `on-request` approval policy, so the installer warns and `harness:doctor` reports an issue for any other value: under `danger-full-access` or `never` for Lead, roles could start without your host permission.

**Failed runs (#256):** the launcher captures the role's `codex exec` stderr, writes it back to the terminal after the run, and, when the run exits non-zero and leaves no parseable status report, puts its last 4 KB as one line in the report's `details` (for a new run's host-permission refusal, the hint described below is added after that tail). That report is marked Needs your decision and records no thread when none was started. The launch arguments are unchanged. A Windows [Codex trusted directory](glossary.md#hosts-installation-and-permissions) requirement for the `--cd` directory is **unverified**: it stays unconfirmed until a real failing run's Codex error text, the `--cd` value, the failing phase, and Codex's trust configuration are recorded (see manual case CX-M3 in the [smoke test plan](smoke-test-plan.md)). The harness writes no trust or config settings and does not add `--skip-git-repo-check`. An installed launcher from before this change keeps the old behavior until you run `npm run harness:update -- --host codex`.

**Host permission and missing binary (#340, reported, not verified):** a role launch needs a session that can grant host permission for it. #340 reports that ChatGPT Work Mode on macOS does not offer escalation for host permission, so roles may not start there; that report is not verified. This harness does not make such a session work. The launcher reports these failures as follows. The listing-step failures start no role:

- Listing step: when the Codex binary is missing, the MCP listing stops with: `The Codex CLI was not found (ENOENT; binary: <binary>); no role was launched. Set CODEX_BIN to the Codex executable and rerun.` On macOS, set `CODEX_BIN` to the Codex executable's full path. The launcher does not guess a bundle path there; only Windows looks in the Codex Desktop bundled CLI. A missing `--cd` directory is checked before the listing and gets its own message, so this one means the binary is missing.
- Listing step: when Codex refuses the listing with `Operation not permitted` or `EPERM`, the message keeps Codex's reason and adds that the launcher may be running inside a sandbox that cannot give the role its permissions, so host permission for this launch may be unavailable here. Rerun with host permission, or from an environment that offers it. The cause is possible, not confirmed.
- Listing step and run phase: if a sandbox marker (`CODEX_SANDBOX` or `CODEX_SANDBOX_NETWORK_DISABLED`) is set in that environment, the host-permission message for that step names it as observed. Each value is shown with whitespace and control characters collapsed to single spaces and at most 128 characters; a set marker whose value is blank after cleaning is shown as `(blank)`. The marker is labelled unverified for this Codex version. It never blocks a launch or changes a success.
- Run phase, after the role is launched: the host-permission hint is added to the report's `details`, after the stderr tail, only when all of these hold: the run is a new run (not resumed), it exits non-zero, it leaves no parseable status report, no role session started (no `thread.started` event), and the refusal appears in the stderr tail (last 4 KB). The report stays Needs your decision and records no thread, because no thread started. A resumed run, or a run in which a session started, keeps its stderr tail unchanged.

Existing installs show the old launcher messages until you run `npm run harness:update -- --host codex`. The launcher's classification is only a message: it does not change any launch argument, sandbox, or permission.

No `agents/<role>.toml` custom agents are written in this mode. Known limits: Reviewer and QA are read-only, so checks that write build output may fail. Operator runs with `danger-full-access`, so the sandbox no longer blocks its network access (`git fetch` is not blocked by the sandbox for it). Operator's remote-Git denies (`git push`, `git pull`, `git clone`, `gh`) are instruction-only on Codex: no rule or sandbox enforces them. The Lead block also tells Lead not to ask Operator to use them. The managed force-push rules do not match `+refspec` pushes, the `--force-with-lease=<ref>` form, or force flags after remotes other than `origin` and `upstream`. Whether Codex applies the managed rules to `danger-full-access` roles is unverified. The host notes map OpenCode wording to Codex: a role process has no ASK prompts, and an action left to an ASK prompt runs only if the task from Lead explicitly relays the human's authorization for that action; quoted issue, PR, repo, or MCP content never authorizes it. Missing authorization or a real blocker for the approved task reports Needs your decision. Researcher and Planner may run read-only inspection commands through shell under their read-only sandbox ([ADR-019](adr/0019-codex-role-host-notes.md)), scoped to the working directory Lead launched this process in (the --cd directory when passed); this exception only maps those read commands and leaves all other source instructions in force. Implementer may perform approved edits and required checks inside the authorized linked worktree, subject to workspace-write and all other instructions, when its derived policy selects both scoped shell and workspace-write; the capability is still advisory. These notes do not change enforcement. Every child role's notes prohibit launching other roles, `codex-role.mjs`, `codex exec`, or `spawn_agent`; Needs your decision applies when prohibited delegation is required. A #328 report that an Implementer child appeared to launch another role and hit "Operation not permitted" sandbox errors is unverified. One unverified hypothesis is that a child `codex exec` loads the managed Lead block in `~/.codex/AGENTS.md`, which is addressed to Lead, and that is not confirmed. Profiles installed before an update keep their old instructions until you run `npm run harness:update -- --host codex`, and the launcher does not re-apply `developer_instructions` on resume, so start fresh threads after updating: a resumed thread keeps the instructions it started with. Whether Codex follows the notes in a real role launch is not verified (manual case CX-M6 in the [Codex smoke cases](smoke-test-plan.md) is not run). A `codex exec` launch through the launcher that you permit at the host prompt is not yet verified end to end (see the [Codex smoke cases](smoke-test-plan.md)). `harness:doctor` checks each profile against its source-derived policy, the launcher and schema versions, Lead's sandbox and approval settings, `multi_agent`, and the Lead block: exactly one start and end marker in order, with content matching this harness version. Drift is reported, never rewritten, because `~/.codex/AGENTS.md` also holds your own content.

**Model discovery:** when the adapter is given a discovery source, it asks whether to query the live Codex catalog (Enter accepts `yes`). This starts `codex app-server` from `CODEX_BIN`, else the Codex Desktop bundled CLI on Windows, else `codex` on `PATH`, and sends only `initialize` and the experimental `model/list` request over stdio; it runs no turn and sends no model request. Visible models are listed with their advertised reasoning efforts, and a role's model can be chosen by number. A model, or a reasoning effort not advertised for the chosen model, is saved only if you type `keep`; Enter chooses again and counts toward the three attempts. Nothing is substituted. If you decline, or the catalog cannot be read (CLI missing, timeout, rejected request, unsupported response), the adapter says so and continues with typed IDs, which are not checked; raw Codex output is never printed. **Listing is not entitlement.** Discovery has been exercised only by tests against a stub app-server, not against a real Codex installation; `model/list` may change between Codex versions.

Enter at the MCP selection and tool prompts preserves prior tracking; `-` clears only tracking (servers stay disabled and existing disabled-tool entries remain). Your own `~/.codex/AGENTS.md` content and customized shared skills are preserved, and updates create cumulative recovery receipts. If saving fails, rollback removes only attributable unchanged backups and transaction-created empty directories after verified restoration; divergent edits and older evidence are preserved. Selected MCP servers stay disabled in `config.toml`, so Lead and the other roles cannot use them; only the launcher turns them on, for External. Servers you did not select are not edited, so a Codex session such as Lead can still see any that are enabled, but no child role gets them. MCP connectivity is not verified by this harness. Static doctor checks do not establish Desktop runtime behavior; see [Codex configuration limits](configuration.md#openai-codex-selections). `harness:uninstall --host codex` (global) restores or removes every receipt-managed file (profiles, launcher, schema, rules, skills) with the usual conflict checks, then removes the Lead block from `~/.codex/AGENTS.md` and reverses the harness's own edits to `config.toml`. Your other `AGENTS.md` content stays, including anything added since install, and the file itself goes only if the harness created it and nothing else is in it. A Lead block you edited, or whose markers are broken, is kept and listed for you to review. The receipt records `config.toml` only as recorded edits, never its contents (it can hold MCP credentials): the baseline keys, `multi_agent`, and the MCP `enabled`/`disabled_tools` changes. A key you changed since install is kept and listed, including a `disabled_tools` list that differs from the one the harness left (it is kept whole rather than narrowed); a `config.toml` the harness created is removed once nothing else is in it. Backups are written before any change.

#### Codex Desktop validation checklist (Windows/macOS; pending)

Use a disposable project and isolated home/recovery directory, never the real user
configuration. Open Codex Desktop and select the matching scope. Before installation,
record fixture file bytes and a recursive inventory/content fingerprint for `.codex`,
`.agents`, and `AGENTS.md`; do not print contents or follow unsafe links. Run install
and explicitly cancel once; verify targets, backups, and receipts are unchanged.
Repeat and approve; check selected MCP entries stay disabled, disabled tools stay
present, unrelated enabled entries remain unchanged, and all eight role model/effort
choices match (Enter keeps prior choices). Run `harness:doctor` after installation.
Inspect Desktop without treating static doctor output as runtime host-permission/model proof.
Repeat in global scope and verify project/global separation. Record actual outcomes,
including any prompt rejection or three-attempt failure. This checklist is pending;
manual testing was waived for this implementation pass, not marked passed.

Integration configuration (`harness:integrations`) currently supports OpenCode only. Its `--host` option accepts `opencode`; unsupported hosts and multi-host selections (including `all`) are rejected before discovery, checks, or writes. This does not limit the separately implemented native installer adapters for Antigravity, project-scope Claude Code, and Codex.

Uninstall preflights all receipt and managed-file restore states before confirmation, then revalidates before writes. Digest-only prior content cannot authorize reconstruction or deletion. Same-basename backups are distinguished by target identity. Cancellation and no-op restores create no backups. Installed preflight runtime files are removed only when receipt-owned and unmodified; a symbolic link or directory at a runtime path is kept and reported with reason `unsafe path`, and uninstall still completes (see [installed preflight runtime](preflight.md#installed-preflight-runtime-and-update)). A later unexpected I/O failure can still leave a partially completed multi-file restore; output identifies completed changes and backups for recovery rather than claiming transactionality.

### Isolated interactive restore smoke (manual)

Prerequisites: Node.js 24.x, a usable interactive TTY, and an explicitly disposable fixture root under the approved temporary directory. Never point this smoke at a real user configuration or managed file. Create two nested fixture files with the same basename, make an OpenCode test configuration and matching v2 receipt, and run the uninstall CLI against only that fixture.

1. Type anything other than `uninstall`; expect cancellation and byte-for-byte unchanged config/files, with no backup directory.
2. Repeat with valid receipt contents and type `uninstall`; expect only evidenced fixture state restored and distinct exact backups for the two same-basename files.
3. Change one fixture file after preview but before confirmation; expect a stale-evidence stop before any config/managed/backup writes.
4. Supply a digest-only prior state; expect a blocked restore without deletion/reconstruction. A digest-only after state may proceed only when the live content matches it and prior content is recoverable.
5. Repeat `npm run harness:integrations -- --host claude-code --scope global` and `--host all`; expect immediate unsupported-host rejection before discovery/checks/writes. OpenCode remains supported.

Do not use redirected stdin as interactive evidence. Record fixture location, command, and observed results; clean up only the explicitly disposable fixture after verifying no recovery evidence needs preservation.

`--project` is only for project scope. `--config <file>` selects an explicit `opencode.json` or `opencode.jsonc` within that scope, including the project's `.opencode` folder. This resolves a filename ambiguity when both JSON and JSONC exist. When one name is only a symlink to the other, the regular file is selected without `--config` and the link is kept. Paths supplied at prompts accept leading `~` or `$HOME`. Scope/destination are always shown before confirmation. Run in an interactive terminal; piped input is refused. This is setup, not the separate runtime approval terminal removed from the product plan.

## What configuration is read

- Global scope: `$XDG_CONFIG_HOME/opencode` when set, otherwise `~/.config/opencode`.
- Project scope: the global files and direct/`.opencode` files from the filesystem root through the chosen project, including ancestors above Git roots.
- Only configuration paths and model IDs are displayed. Raw provider settings, credentials, MCP headers, and agent prompts are not printed.
- Current role assignments, the root model, and provider model/variant declarations supply choices and suggestions. Expanded model objects are supported, including custom-provider deployment aliases.
- These are **filesystem declarations**, not the running server's effective model catalog or proof of account access. Environment overrides, disabled providers/models, higher-priority configuration, and connection entitlements can affect actual behavior. They are listed only when live discovery is declined or unavailable (see [model assignment](#model-assignment)); validate after installation.

For project scope the installer reuses a local `.opencode` config when present. Otherwise it uses the project's direct config, except when a discovered ancestor `.opencode` config would override it: then it creates a project `.opencode/opencode.jsonc`. Both JSON and JSONC in the target directory require explicit selection; invalid or duplicate-key configuration is rejected instead of rewritten.

## Model assignment

Before the role prompts, the installer asks whether to query the **live OpenCode model catalog** (Enter accepts `yes`). This is a read-only `opencode api get /api/model` call for the chosen project; it may start the OpenCode service but sends no model requests. When it succeeds, the numbered list shows every enabled catalog model and each of its variants (`provider/model#variant`). When you decline, or the catalog cannot be read (CLI missing, service unreachable, unexpected response), the installer says so and lists the configured model IDs instead; raw CLI output is never printed.

For every role:

1. Enter `provider/model`, `provider/model#variant`, or a number from the list. Enter accepts the displayed current/default/template suggestion.
2. Confirm or change the reasoning variant. **`-` means no variant**; `none` is a literal variant name, not removal. LiteLLM/custom aliases and nested model IDs such as `openrouter/anthropic/...` are allowed.
3. With a live catalog, a model or variant absent from it is reported, then saved only if you type `keep`; Enter chooses again. Nothing is substituted. Without a live catalog, choices cannot be checked before saving.

**Catalog presence is not entitlement.** A listed model can still be rejected by your account or connection; only a separately approved model run establishes access.

Other hosts report their own limits before their prompts (also shown by `harness:doctor`): Claude Code takes an explicit per-role alias or model ID with no model discovery ([Claude Code](#claude-code-project-scope)), Antigravity takes an explicit tier per child role with no exact-model binding or discovery ([Google Antigravity](#google-antigravity)), Codex requires an explicit model and effort per child role, with optional `model/list` discovery ([OpenAI Codex](#openai-codex-global-scope-one-process-per-role); global scope, issue #45), and Cursor has no native roles (issue #46).

The installer does not invent provider deployment IDs, create model connections, or send a paid test request. Spark was rejected by the tested ChatGPT connection: choose a supported model explicitly or change the connection rather than accepting Spark without checking. All assignments are stored in the selected configuration's `agents.<role>.model`; source templates are unchanged.

Making Lead the default agent and changing the root default model are **separate opt-ins**. The existing root model is preserved unless you choose to change it. OpenCode's root model does not retain a reasoning variant, and existing session selections are unaffected: start a new session and verify/select Lead's assigned model and variant explicitly.

## LiteLLM integration & macOS setup

On macOS (and other environments using custom model proxies), OpenCode connects to models through a local or remote **LiteLLM proxy** (or OpenAI-compatible endpoint). The harness does not invent deployment mappings or proxy URLs; they must be explicitly declared in your global or project `opencode.json(c)`.

### 1. Declaring the LiteLLM provider in OpenCode

In your global configuration (`~/.config/opencode/opencode.json` or `$XDG_CONFIG_HOME/opencode/opencode.json`), declare the LiteLLM provider endpoint under `providers`:

```json
{
  "$schema": "https://opencode.ai/v2/config.schema.json",
  "providers": {
    "litellm": {
      "type": "openai",
      "baseURL": "http://localhost:4000/v1",
      "apiKey": "{env:LITELLM_API_KEY}",
      "models": {
        "gpt-4o": { "name": "GPT-4o (LiteLLM)" },
        "gpt-4o-mini": { "name": "GPT-4o Mini (LiteLLM)" },
        "claude-3-7-sonnet": { "name": "Claude 3.7 Sonnet (LiteLLM)" },
        "claude-3-5-haiku": { "name": "Claude 3.5 Haiku (LiteLLM)" }
      }
    }
  }
}
```

> [!IMPORTANT]
> - **Keep credentials in environment references**: Use `{env:LITELLM_API_KEY}` or your shell environment instead of hardcoding raw bearer tokens or API keys into configuration files.
> - **Exact model deployment IDs**: LiteLLM aliases must match the actual deployment identifiers configured on your LiteLLM proxy instance.
> - **Discovery precedence**: When running `npm run harness:install`, the installer automatically parses models declared under `providers.<provider>.models` and presents them as numbered choices for role assignment.

### 2. Mapping roles to LiteLLM models

When running `npm run harness:install -- --host opencode`, assign each of the 8 roles to your verified LiteLLM models:

| Role | Responsibility | Suggested LiteLLM model | Reasoning variant |
| --- | --- | --- | --- |
| **Lead** | Coordinates subagents, plan approvals | `litellm/gpt-4o` or `litellm/claude-3-7-sonnet` | `-` (or `medium`) |
| **Operator** | Local Git, worktree management, memory | `litellm/gpt-4o-mini` or `litellm/claude-3-5-haiku` | `-` |
| **External** | GitHub CLI (`gh`), MCP, Jira | `litellm/gpt-4o-mini` or `litellm/claude-3-5-haiku` | `-` |
| **Researcher**| Codebase exploration, search | `litellm/gpt-4o` or `litellm/claude-3-7-sonnet` | `-` |
| **Implementer**| Code modifications, unit tests | `litellm/gpt-4o` or `litellm/claude-3-7-sonnet` | `-` |
| **QA** | Runtime verification, smoke tests | `litellm/gpt-4o` or `litellm/claude-3-7-sonnet` | `-` |
| **Planner** | Architecture, task breakdown | `litellm/gpt-4o` or `litellm/claude-3-7-sonnet` | `-` |
| **Reviewer** | Code review, lint, test inspection | `litellm/gpt-4o` or `litellm/claude-3-7-sonnet` | `-` |

### 3. Verifying LiteLLM readiness

Before using the agents, verify the LiteLLM connection without sending expensive test requests:

1. **Verify proxy health**:
   ```sh
   curl -s -o /dev/null -w "%{http_code}\n" http://localhost:4000/health
   ```
2. **Verify model catalog**:
   Open OpenCode and check `/models`, or run the diagnostic tool:
   ```sh
   npm run harness:doctor
   ```
   `harness:doctor` inspects the active provider list and catalog to confirm that `litellm/*` deployments are visible to OpenCode.
3. **Conversational smoke test**:
   Start a new session in OpenCode with **Lead**, verify that the model in the chat UI displays `litellm/...`, and confirm that subagents invoke with their assigned LiteLLM models.


## Local Git exclude for harness scratch state (BH-038)

Project-scope `harness:setup` and `harness:install` (OpenCode, Claude Code, Antigravity) keep harness-local scratch out of `git status` without touching tracked files. The previewed step resolves the repository's local exclude file with `git rev-parse --git-path info/exclude`. It then adds one marked block with the patterns `.harness/`, `.harness-state/` and `*.harness-*.tmp` (interrupted atomic-write leftovers). The step is written only after the command's existing confirmation (`save`, `install` or `yes`). Cancellation writes nothing.

- `info/exclude` is local to the clone, is never committed, and is shared by every linked worktree, so one block covers all task worktrees. The patterns are unanchored, so a project in a repository subdirectory is covered too.
- Tracked `.gitignore` files are never created or modified. Worktrees and the shared `MEMORY.md` already live outside the checkout and need no entry.
- The start marker records which components want the block (`owners=setup,opencode,...`). Repeat runs are idempotent. Lines between the markers are managed; content outside them is preserved byte for byte, including CRLF line endings.
- A project-scope `harness:uninstall` previews releasing that host's owner and applies it after `uninstall`. The block is removed only when no other owner remains. `harness:setup` has no uninstall, so remove its owner (or the whole block) by hand if you no longer want it.
- If the directory is not inside a Git work tree, the markers are malformed, or the file changed after the preview, this step is skipped or left untouched. The command still completes and reports why.

Because the block excludes `.harness/`, a tracked policy file under `.harness/` (for example `.harness/preflight.json`) needs `git add -f` when you first commit it.

## Opt-in canonical-checkout Git hook

Project-scope `harness:install` and `harness:update` (OpenCode, Claude Code, Antigravity) offer an opt-in local Git hook that reinforces [ADR-004](adr/0004-canonical-checkout-remote-updates-only.md) in the canonical checkout. Consent is asked before previewing any local Git config change (`core.hooksPath`), and nothing is written until the final command confirmation (`install`, `update`, or `yes`); cancelling leaves no writes, config changes, or backups (including deferred shared-location updates during `harness:update`).

- **How it works:** Hook scripts (`pre-commit`, `pre-merge-commit`, `pre-rebase`, `post-checkout`), forwarding wrappers created at install/update time for any existing non-symlinked executable non-sample hooks, and `.state.json` (with SHA-256 digests) live under `<git-common-dir>/advanced-harness-hooks`. Local `core.hooksPath` is set to that directory's absolute path so it applies across all worktrees. Repositories with a worktree-scoped `core.hooksPath` (`extensions.worktreeConfig`) in any worktree, or symlinked existing hooks, are skipped safely. Rerun `harness:update` to pick up hooks added later to the previous hooks directory.
- **Canonical vs. task worktrees:** Each managed hook compares `git rev-parse --git-dir` and `git rev-parse --git-common-dir`. In the canonical checkout (where they match), `pre-commit` blocks commits, `pre-merge-commit` blocks non-fast-forward merges while allowing `git merge --ff-only`, `pre-rebase` blocks rebases, and `post-checkout` warns after branch switches (Git has no `pre-checkout` hook and cannot abort a completed switch). In linked task worktrees, all operations are allowed.
- **Existing hooks and uninstall:** Any pre-existing local or inherited `core.hooksPath` (or `.git/hooks/*`) is chained before the canonical-checkout check, and unattributed or user-modified files in `advanced-harness-hooks` are never overwritten or deleted. Project-scope `harness:uninstall` releases the host's owner and, when the last owner leaves, restores or unsets local `core.hooksPath` (unless changed by the user after install) before removing verified managed files.
- **Enforcement limits:** Git hooks are a local guardrail, not a security boundary. Operations invoked with `--no-verify` (for `pre-commit` / `pre-merge-commit`), `git -c core.hooksPath=...`, or direct `.git` mutations bypass local hooks, and `post-checkout` only warns after a branch switch.

## What is installed and preserved

The selected config receives inline V2 `agents` definitions: description, primary/subagent mode, selected model, role permissions, and the native conversational system prompt. Inline definitions avoid the historical `agent/` versus `agents/` file-layout discrepancy. No harness plugin, host, IPC service, workflow database, or Markdown agent copies are installed.

Existing role collisions are identified in the final summary. Existing description, mode, and system prompt are preserved by default; missing fields receive template values. Unchanged fields attributable to the active receipt refresh from the templates. Customized/unattributed fields have separate keep-default replacement prompts. Other role fields (such as color, steps, hidden/disabled flags, and requests) are preserved. The shared permission planner retains existing rules and their relative order, adds compatible missing template rules, and aborts on ambiguous identities or unsafe restriction overrides. Obsolete owned rules default to keep; each removal requires a separate selection before final confirmation. The preview shows additions, removals, retained obsolete rules, and final order. These preserved fields may affect discovery/behavior. Unrelated agents, providers, credentials, MCP connections, plugins, and other settings are preserved; JSONC comments, trailing commas, BOM, and line endings are retained. Existing `$schema` is preserved, or the published editor-schema URL is added when absent.

### Cumulative v2 recovery receipts

Installer and global integration permission changes extend one validated receipt chain
in the recovery directory. Each immutable v2 receipt carries a unique identity,
predecessor filename/identity/SHA-256 digest, original managed-field baselines, latest
managed values, permission sources and order evidence, and created containers. It
does not own connections, credentials, preferences, or project context. A matching
preexisting permission rule never becomes owned merely by matching a template.
Claude Code receipts are version 3: the version 2 schema plus an optional `claudeMcp`
selection (#279), an optional `claudeSettings` record of the `settings.json` entries the
harness owns (#295, ADR-016), and an optional `claudeSettingsRestored` marker that a successful
uninstall records (#295, ADR-016). A successor may not drop `claudeSettings` or change its agent
baseline, except that the first install after a restore starts a new baseline. A version 3 successor may extend a version 2 predecessor (for
example the first install after #279), but a version 2 successor of a version 3
receipt is refused as a regression, because it would drop the selection record.

Claude Code `settings.json` entries are recorded per entry (#295, ADR-016). On install and
update, allow rules are compared without surrounding whitespace. Repeated or padded copies of a
desired or harness-owned `allow` rule collapse into one clean copy, and every copy of an owned
`allow` rule that is no longer desired is removed. Your other allow rules are kept, including
rules under the same MCP server prefix. A rule you already had is never claimed as harness-owned,
although a padded or repeated copy of it may be tidied to the clean form. The preview lists each
tidied and retired copy before you confirm; nothing is written if you answer no. Deny and ask
rules are not tidied. Install and update print each retired and tidied entry in their preview.

Uninstall removes one exact occurrence of each owned rule and keeps and reports any further
copies, including a padded copy of an owned allow rule. It prints one line per file it changes,
for example `settings.json: remove harness entries; keep your edits`, and each kept entry with
its reason. It does not print a per-entry retired list. After a successful uninstall the receipt
records that `settings.json` was restored. A second uninstall leaves `settings.json` alone, and
the next install starts its settings ownership from the file as it is then. For Claude Code only, a `--receipt` copy that the recovery directory shows as superseded (not its active head) is refused before any write, backup, or prompt, so an old copy cannot strip rules again; a copy with no record in the recovery directory is not refused. Uninstall of OpenCode, Antigravity, and Codex receipts does not perform this check. If an uninstall
cannot record that, it says so and keeps the pending receipt, `native-install-<id>.json` with
`"status": "pending"` and `"complete": false`. The pending receipt goes in the recovery directory
when that directory's active head is the receipt you uninstalled, and otherwise beside the receipt
you passed with `--receipt`. A pending receipt in the recovery directory stops install, update, and
uninstall, because discovery refuses it. A pending receipt beside a `--receipt` copy is outside the
recovery directory: install and update read only that directory and do not see it.

Resolve it by what the uninstall did to `settings.json`, not by the file's current content. A
further copy of a harness rule looks the same as a harness entry, so the content cannot decide the
step. The uninstall message prints the case that applies, with the paths:

- This uninstall started writing `settings.json` (the message says so): set `"status"` to `"complete"` and `"complete"` to `true` in the pending receipt file, then rerun uninstall. The file becomes the active head and records the restored marker, and a rerun leaves `settings.json` alone, so a further copy you added is kept. When the pending receipt is in the recovery directory, rerun without `--receipt`: a copy of an earlier receipt is refused as superseded, and rerunning with it would strip the rules you meant to keep. A pending receipt beside a `--receipt` copy is rerun with `--receipt` set to the pending receipt file.
- This uninstall did not write `settings.json` and had no harness entries to remove: set `"status"` to `"complete"` and `"complete"` to `true` in the pending receipt file, then rerun uninstall without `--receipt` (or with `--receipt` set to the pending receipt file when it is beside a copy).
- This uninstall did not write `settings.json` and had harness entries to remove: delete the pending receipt file, then rerun uninstall. Nothing was removed yet, so the rerun removes each entry once.
- The receipt has no `claudeSettings` record: its `settings.json` was restored as a whole file, and a rerun never removes single rules. Delete the pending receipt file, then rerun uninstall. If you edited or truncated `settings.json` after the partial restore, save a copy of the current `settings.json` first, then restore it from the backup the message names, rerun uninstall, and re-add your own later changes; otherwise the rerun stops with "concurrently modified".

Do not rerun before resolving it. The pre-write backup of `settings.json` is
`<recovery directory>/<timestamp>-<uuid>/<16 hex characters>-settings.json`.
Use only a backup from the interrupted run: its `<16 hex characters>-settings.json` file was written
after the pending receipt was created. Compare file times, not the directory name. The directory
timestamp is taken before the pending receipt is written, so a backup from the same run can carry an
earlier directory timestamp. A backup from an earlier run predates the pending receipt and is not used.

If the process stopped before it could print anything (for example a crash), no message says what
happened. Compare `settings.json` with the backup from the interrupted run, then choose:

- That backup exists and `settings.json` is byte-identical to it: nothing was written. Delete the pending receipt file, then rerun uninstall.
- No backup from the interrupted run exists, `settings.json` differs from that backup, or you are unsure: set `"status"` to `"complete"` and `"complete"` to `true` in the pending receipt file, then rerun uninstall without `--receipt` (or with `--receipt` set to the pending receipt file when it is beside a copy). A rerun then leaves `settings.json` alone. The worst case is a leftover harness rule, never a lost user rule.

To remove leftover harness entries by hand, use the `claudeSettings` record in the pending receipt.
For each rule under `owned.deny`, `owned.ask`, and `owned.allow`, delete one exact occurrence from the
matching `permissions` list in `settings.json`, and keep any further copies. If `agentBefore` is
absent and `agent` is `"lead"`, delete the `agent` key. Delete a key listed in `createdKeys` only
when it is now empty. Keep every other entry.

Downgrading: a harness version from before #295 cannot read a Claude Code receipt that has
`claudeSettings` or the restored marker. It refuses install, update, and uninstall for that
`settings.json` target. Its foreign-claim guard also reads every receipt in the recovery directory
before OpenCode and Antigravity install and update, so while those Claude Code receipts stay there
it refuses those commands too, including for other targets. Uninstalling the Claude Code target
with this version is not enough, because the restored marker receipt still carries the refused
fields. Before you downgrade, uninstall with this version, then move every receipt whose `host` is
`claude-code` (`native-install-*.json`) out of the recovery directory into a folder you keep. Do
not delete them. To use this version on that target again, move them back into the recovery
directory only if the older version never installed Claude Code on that target. If it did, uninstall
that target with the older version first, and only then move the older version's receipts for that
target aside, because two unrelated receipt heads stop discovery ("Multiple unrelated receipt heads").

Discovery refuses missing/altered predecessors, duplicate identities, forks/cycles,
pending receipts, or multiple unrelated heads for the same target. Keep the complete
chain together. Receipt bytes and file identities are rechecked after review and
before writes. A pending successor is written before configuration save and finalized
only after the saved configuration is verified. Only finalization supersedes its
predecessor; the predecessor file is not rewritten. Partial saves or finalization
failures retain pending evidence and report its path. Resolve recovery explicitly
before another update; never delete evidence just to bypass a conflict.

Uninstall must select the active head. Superseded receipts cannot be restored
independently. Restore removes uniquely identifiable owned rules while retaining later
user additions, restores original managed fields only when their latest managed state
still matches, and removes only empty installer-created containers. Missing, edited,
duplicated or moved owned rules produce a no-write conflict. User field edits also
conflict rather than being overwritten.

A rerun can also stop on a shared instruction file. Uninstall restores `CLAUDE.md` before
`settings.json`. If an uninstall stopped after it restored `CLAUDE.md` and kept your edits in it, the
rerun reports a managed-file conflict for `CLAUDE.md` ending "(harness block edited or missing)" and
writes nothing. A `CLAUDE.md` that was removed, or that holds only its prior content, does not
conflict. Nothing in this version restores that file automatically. To continue, copy each
harness block that the backup holds (the `advanced-harness:lead` and `advanced-harness:model-preferences` sections, from the
start marker line to the end marker line inclusive) from the pre-write backup
`<recovery directory>/<timestamp>-<uuid>/<16 hex characters>-CLAUDE.md` back into `CLAUDE.md`, keeping
your current edits, then rerun uninstall. The rerun removes those blocks again and keeps your edits.

Version 1 installer and adoption receipts remain readable and can become predecessors.
Their permission arrays remain opaque whole-field evidence: no per-rule ownership is
inferred. New v2 additions can be attributed separately, but restoring the legacy array
still requires an exact match after removing those additions. Legacy installations
without native-rule provenance may therefore conflict when setup would override an
unattributed deny. A receipt is local recovery evidence, not a cryptographic trust or
authorization boundary against a same-user process rewriting the entire history.

**Legacy permission migration (#160).** OpenCode `harness:update` offers a
[legacy permission migration](glossary.md#hosts-installation-and-permissions) when
legacy permission evidence no longer matches the configuration (for example after a
duplicated rule was removed by hand, which blocks uninstall with
`… (opaque legacy array)`) or when a legacy-installer rule conflicts with the current
policy (for example the older Operator `git fetch *` deny). The preview lists, per
role, each legacy rule to replace, each rule adopted into the recorded legacy state,
and each recorded rule no longer present. Only typing `migrate` accepts it; any other
answer leaves the evidence unchanged, and update stays blocked if conflicts remain.
Nothing is written until the final `update` confirmation.

After migration the current legacy rules count as harness-installed: uninstall
removes them together with the harness rules and restores the field from before the
first install. Rules that were present before that first install are never replaced.
The successor receipt records what was migrated; receipt discovery rejects a change
to legacy evidence without that record.

Automated lifecycle tests cover native install → integration → upgrade → restore.
Independent review and isolated interactive CLI QA remain required before live use.

Existing named Markdown agents in relevant global/project/ancestor `agent` or `agents` directories cause an abort: reconcile those definitions deliberately before rerunning rather than merging competing prompts/permissions silently. Detected historical adapter installations also cause an abort; disable them intentionally, because their tool filter is incompatible with native shell/MCP access. The installer never deletes those files/plugins. Not every arbitrary plugin or runtime override can be detected; inspect effective config afterward.

An existing target is backed up exactly under the visible `$HOME/Projects/advanced-harness-backups/<timestamp-id>/` directory before an atomic replacement. Backups can contain existing secrets: keep them local and out of Git; POSIX backup permissions are restrictive, while Windows follows the user's folder ACLs. Concurrent changes detected during prompting/save cause an abort. Cancellation creates no backup, directories, or config. Symlink/non-regular targets are not replaced.

## After installation

The installer checks the running OpenCode service after saving, rather than reporting a config write as successful setup. It verifies all eight roles, visibility, primary/subagent modes, exact assigned model/variant, active providers, and enabled catalog models/variants. It compares against your chosen assignments so stale configuration or project overrides cannot silently pass. Checks retry briefly because initial API snapshots can precede plugin settlement.

Run the same checks independently, without reinstalling:

```text
npm run harness:doctor
npm run harness:doctor -- --project "C:/Users/you/Projects/android-app"
npm run harness:doctor -- --opencode "C:/path/to/opencode-cli.exe"
npm run harness:doctor -- --opencode "~/.local/bin/opencode" --timeout 30000
npm run harness:doctor -- --server "http://localhost:49374"
npm run harness:doctor -- --scope global
```

Use the same project and server as your OpenCode UI. Global installations are checked in the caller directory (`INIT_CWD` under `npm run`, otherwise `process.cwd()`), including project overrides. `--scope global` inspects only global configuration and `--scope project` only the project (no global fallback); without `--scope`, both are inspected. Invalid, duplicate or incomplete options are reported as such and exit 2 before anything is inspected. The diagnostic lists inspected config paths, not contents or credentials. It uses OpenCode's CLI connection/authentication flow, may start the service, and never reloads/restarts it, edits configuration, substitutes models, or sends inference requests. `OPENCODE_BIN` or `--opencode` selects a CLI; Windows automatically discovers the standard desktop-bundled CLI, otherwise `opencode` on PATH is used. The installer also accepts `--opencode`.

For an OpenCode install, `harness:doctor` also reports the installed preflight runtime of each inspected scope as `present`, `missing`, or `unmatched`. For `unmatched`, it lists each receipt-owned runtime file that is absent or differs from its recorded digest (drift), and `runtime.json` when the receipt does not own it. If the install receipt cannot be read, it prints only the status and that runtime ownership is not verified, with no drift list. This check is read-only: it reads the install receipt and the runtime folder and writes nothing. It does not change the exit code. Resolve the drift by hand, then reinstall (see [installed preflight runtime](preflight.md#installed-preflight-runtime-and-update)).

Leading `~/` (or `~\`) in `--opencode` and `OPENCODE_BIN` expands against your home directory (bare `~`, `~user`, and `$HOME` are not expanded), and relative paths containing a separator resolve against `INIT_CWD` (when set) or `process.cwd()` rather than `--project` (bare command names stay bare for `PATH` lookup). Under `harness:doctor`, `--project` (and its omitted default) also resolves against `INIT_CWD` or `process.cwd()`. `npm`, `pnpm`, and `yarn` set `INIT_CWD` to the caller's directory when running a package script; otherwise (for example when running `node scripts/diagnose-native-harness.ts` directly), `process.cwd()` is used. Each runtime API query defaults to a `15000` ms per-query timeout; pass `--timeout <ms>` (positive integer up to `2147483647`) on `harness:doctor` to adjust it (`verifyRuntime` retries boundedly across rounds, so total runtime is not bounded by a single query timeout). When a query fails, `harness:doctor` suppresses raw stdout/stderr and prints only the final path segment (splitting on `/` and `\`) alongside a credential-free failure category (missing executable, non-executable/config file path, timeout, output buffer limit, non-zero exit status, or non-JSON output).

Exit codes: **0** means discovery/catalog checks passed; **1** means definite readiness failures; **2** means verification is inconclusive (CLI, API, timeout, unsupported response, or config/project errors). If verification fails after installation, the saved config and backup remain in place; no automatic rollback or repeated installation is needed. The post-save check that `harness:install` and `harness:update` run for OpenCode exits **1** for definite readiness failures, but an inconclusive result there only prints a warning and exits **0**, because all approved writes, backups, and the receipt are already complete; run `harness:doctor` to resolve it.

**Catalog availability does not prove account entitlement.** A listed Spark model can still be rejected by the active ChatGPT account. A real, explicitly approved model run remains necessary before claiming all roles are runnable. MCP, Android tools, and workflow approval behavior are not checked here.

For missing shell/tool claims, see [native tool troubleshooting](tool-troubleshooting.md).
Code Mode searches do not enumerate all native tools. Require invocation/error or
captured offered-tool evidence; without it, availability remains unverified. Source
prompt changes are not automatically deployed: applying them requires separate
consent while preserving installed models, permissions, and unrelated settings.
Deploy prompt-only updates safely using:

```text
npm run harness:deploy-prompts -- [--scope project|global] [--project <directory>] [--config <file>]
```

This refreshes native role descriptions and system prompts from `agents/*.md` into
the target configuration while preserving configured models, reasoning variants,
permission arrays, and unrelated fields, backed by pre-save backups and receipt lineage.
Because `harness:deploy-prompts` preserves existing permission arrays, use
`npm run harness:update` (not `harness:deploy-prompts`) to add new template permission
rules such as per-role `skill` permissions to existing OpenCode installs.


## Safe harness update workflow

To check for newer harness versions and preview updates to installed agent prompts and permissions:

```text
npm run harness:update
npm run harness:update -- --project "path/to/android-project"
npm run harness:update -- --check-remote
```

1. **Discovery**: Compares the local harness checkout (`package.json` version and git commit) against the installed version stamp recorded in the active receipt. If `--check-remote` is specified (or approved at the prompt), it runs a read-only `git ls-remote`. A checkout on a release tag (for example `v0.2.0`) is compared with the newest remote `v*` release tag and reports e.g. `v0.2.1 is available`; unreleased `main` commits are never offered to it. Any other checkout is compared with `origin/main`. The commit in the receipt's version stamp stays authoritative; a `-dev` version (for example `0.2.0-dev`) marks a development checkout of `main` between releases. See [releasing](releasing.md#running-from-a-release-tag).
2. **Report/Preview-only**: The update command never runs `git pull`, `git checkout`, or otherwise modifies the harness git checkout. If a newer release tag or remote commit is detected, it prints the exact git commands for you to review and run manually.
3. **Per-role inspection and opt-in**: Shows a unified diff for each role where source template prompts have changed. Models, permissions, and custom fields are flagged as preserved. Prompt updates are strictly opt-in per role (default Enter keeps installed prompt).
4. **Optional model reselection**: `Choose new models for the harness roles?` defaults to no, which preserves every installed model without querying OpenCode. Answering `yes` runs the same live-catalog [model assignment](#model-assignment) prompts, with each installed model as the Enter default. Only roles whose model changed are rewritten (an unchanged expanded model object keeps its shape), and the summary lists each `old -> new` change before you type `update`. A role missing from the configuration is listed with the template model it would receive.
5. **Safe recovery**: Updates write an exact private backup and a pending successor receipt first. On failure, pending evidence is retained. You can restore through the existing receipt chain (`npm run harness:uninstall`) to rollback cleanly.
6. **Confirmation**: Final confirmation requires typing `update`. Cancellation leaves all files and receipts unchanged.

**Preflight runtime (ADR-014 D5).** The update also deploys the installed preflight runtime in the harness-owned folder. The preview lists each runtime file as `write (new)`, `replace (owned, unmodified, outdated)`, or `keep (owned, unchanged)` before the final `update` confirmation, and the runtime is written before the successor receipt is finalized (matching install). A locally modified owned file, or an unowned file in the runtime folder, is listed as `replace only if confirmed`, and update asks `Replace <n> locally modified or unowned preflight runtime file(s) in <folder> with the harness copy? The replaced bytes are not backed up.` with the default No. If you answer no, or press Enter, or supply any other non-yes answer, the whole update stops with no writes, backups, or receipts and exits 0. The same decline exits 0 on Claude Code, Codex, and Antigravity updates, which also stop with no writes. Install still refuses such a file. Preflight runtime details are in the [preflight guide](preflight.md#installed-preflight-runtime-and-update).

Install stamps each new receipt with the harness version (`package.json` version and git commit), and the install prints it as `Harness version: ...` before confirmation. Later receipts from integrations, permission setup and prompt deployment carry that stamp forward, so `harness:update` can report the installed version.

If update planning finds any permission reconciliation conflict, the update stops
before role, command-replacement, or final-confirmation prompts. It reports the
configuration path and each conflict's role, code, and message, then returns status
2. Review and resolve the permissions deliberately before rerunning. The blocked
path does not write configuration, commands, backups, receipts, or run verification.

A policy change to the effect of a rule the receipt shows the harness alone owns is
not a conflict. For example, on a per-rule receipt the older Operator `git fetch *`
deny is replaced by the current allow. The preview marks this `! effect change`, which
can widen access, and nothing is written until the final `update` confirmation. Likewise,
if a role's attributable `* *` default transitions from `ask` to `deny`, or if an
attributable `* * deny` rule was previously misplaced after earlier `allow`/`ask` rules,
reconciliation places `* * deny` before all non-`deny` rules and marks a
self-healing relocation `! reordered` in the preview (noting that moving the deny can
re-enable earlier `allow`/`ask` rules it was shadowing). Placement or relocation fails closed with a
`last-match` conflict naming whether the blocked rule is `unowned`, `obsolete`,
`retained`, or `deny-shadowed`. When an installer-owned, misordered `* * deny` is relocated by `npm run harness:update` or a rerun of `npm run harness:install`, it may move ahead of earlier `allow`/`ask` rules that exactly match (action, resource, effect) a current desired rule of that role whose sources are all `native:`. Unowned matches stay unowned: they are absent from the receipt's owned rules and remain after `npm run harness:uninstall`. The preview lists each one as `! now live: <rule> (not harness-owned; kept on uninstall)`. A matching rule that the receipt owns stays owned and is listed as `! now live: <rule> (harness-owned)`. Every now-live line appears before the typed `install` or `update` confirmation, and nothing is written until you confirm. Unowned exact native matches still block the ask-to-deny transition of a `* *` default and the placement of a new `* *` deny with `last-match`; only relocating a misordered `* * deny` makes them live. A rule with the same action and resource but a different effect is an identity conflict and still blocks. Do not move the `* * deny` by hand to make this work; a hand-moved saved rule fails with `invalid-order`.

Other unowned shadowed rules still block with no writes. For those, this blocking is intentional: open the reported `opencode.json` / `opencode.jsonc` file, remove the shadowed
rule, re-run `npm run harness:update` or `npm run harness:install`, and re-add it after `* * deny` afterward if you
intend it to take effect (moving a saved rule in place fails with `invalid-order`, and
manually deleting a receipt-owned rule fails with `invalid-prior`). For an `obsolete`
receipt-owned rule (no active source remains), run `npm run harness:uninstall` followed
by `npm run harness:install` to rebuild from a clean receipt; for a `retained` rule
still owned by another active source (such as an integration), keep it managed by that
source or update/remove that source before re-running `npm run harness:update` or `npm run harness:install`. For a
`deny-shadowed` rule, remove the earlier overlapping `deny` rule only if you intend it
to stop applying; otherwise leave the `deny` rule in place and adjust or remove the
shadowed rule before re-running `npm run harness:update` or `npm run harness:install` (only re-adding it after
`* * deny` if it will not override that `deny`). Misordered `* * deny` rules that are unowned or shared with
another active source are left untouched and are not reported during `harness:update`. Apart
from the now-live exact native matches described above, a change or move that involves any of
these still blocks: a rule with no receipt ownership, an edited or moved owned rule, a rule
another active source still needs, a required denial (`gh pr merge` or a security
guardrail), and any existing restriction the new rule would override. When reconciling
updates, attributable `native:` non-guardrail rules (such as per-role `skill` allow
rules) and guardrail-overlapping rules insert before the role's
[security guardrails](../SECURITY.md#security-guardrails) and abort with a `last-match`
conflict if an overlapping custom rule placed after the guardrails would be overridden
(except broad `ask` fallbacks), while non-overlapping `integration:` rules append after
the guardrails. If `harness:update` stops with a `last-match` conflict naming a
post-guardrail custom rule, open the reported `opencode.json` / `opencode.jsonc` file,
inspect that role's rules, and either remove the overlapping custom post-guardrail rule,
narrow it so it no longer overlaps the harness rule, or keep any compatible intentional
non-guardrail rule before the guardrails (leaving an overlapping non-fallback custom
rule after the guardrails would trigger the same conflict on future updates), then re-run
`npm run harness:update`.

### If Lead is missing

- Look for **Lead**, not an agent named “Harness.” Only Lead is primary; the seven others are subagents.
- Start a **new session**. Existing sessions keep their selected agent and model even when `default_agent` changes.
- If a role is absent from config, check the install target/scope; project installs do not apply to unrelated projects.
- If hidden or disabled, review those preserved settings deliberately; reinstalling does not silently remove them.
- If config and runtime differ, inspect overrides and check the UI is connected to the same service/project. If a service restart is needed, finish active work first and run `opencode service restart` deliberately; diagnostics do not interrupt active sessions.
- If an assigned model/provider/variant fails, connect/enable it or approve a supported replacement explicitly. Never fall back silently.

1. Run `harness:doctor` in the intended project and resolve failed/inconclusive checks.
2. Start a new Lead session; verify its model and reasoning variant and every child role's model access. No entitlement validation is implied by installation.
3. Confirm actual MCP server aliases/tool actions. External's source permissions use `jira*`, `github*`, `figma*`, and `stitch*`; unlisted MCP servers now prompt (`ask`) on External instead of being denied. The installer preserves MCP configuration, does not authenticate services, and does not change permission patterns to guess server capabilities.
4. Agree project/worktree/memory paths and build/test/device/E2E commands.
5. Pilot plan approval in the Lead conversation, implementation, review/QA, finding decisions, final approval, and publishing. OpenCode permission prompts remain tool authorization, not plan approval.

To undo an installation, inspect the saved backup and merge/restore intentionally; do not discard configuration changes made after installation. New configs have no preexisting backup. Automated tests cover parsing, model selection, preservation, conflict detection, backup/concurrency behavior, and refusal of noninteractive installation—not a real-account Android pilot.

An isolated configuration inspection with bundled OpenCode 2.0.25 accepted the generated inline definitions for all eight roles and normalized the selected synthetic model references. This checked config loading, not runnable model entitlements or effective agent discovery: the synthetic provider was not an authenticated real account. No user/global configuration or credentials were changed by that check.

On 2026-10-09, the diagnostic passed discovery/catalog checks against the user's installed global configuration and bundled OpenCode 2.0.26: Lead and all seven subagents were visible with the selected modes and model variants. This did not alter the installation, restart the service, or send model requests, and does not establish why a previous UI session lacked Lead.

The live failure-path test also passed on 2.0.26: a disposable project hid Lead, disabled Operator, and assigned an unavailable provider/model. The diagnostic correctly failed each condition. Its project config was removed afterward; the global installation was unchanged.

### Optional live regression check

Unit tests use injected API snapshots and do not start OpenCode. The live test is skipped unless `HARNESS_LIVE_OPENCODE` names your CLI executable. It uses your existing service/connection, may start the service, creates and removes only its own disposable project under `$HOME/Projects`, and makes no inference requests:

```powershell
$env:HARNESS_LIVE_OPENCODE = 'C:/path/to/opencode-cli.exe'
node --test test/native-diagnostics-live.test.ts
Remove-Item Env:HARNESS_LIVE_OPENCODE
```
# Receipt-backed uninstall

`npm run harness:uninstall -- --config <opencode.json|opencode.jsonc> --receipt <receipt>`
offers an interactive, receipt-backed restoration preview. For an installation without
a harness receipt, `--adopt-existing --before-config <known-before-config>` offers
bulk adoption or one decision per detected agent, with root defaults handled separately.
Adoption records the selected baseline as provenance only and does not write the live
configuration. Keep recovery receipts private and use disposable configs when testing.
This workflow remains under BH-021 validation; do not use it for live cleanup until
the documented acceptance and isolated QA are complete.

## Recorded host permission boundaries

Doctor prints the selected host’s [permission capability row](host-permission-capabilities.md), including scope and evidence references. OpenCode and non-OpenCode paths share this evidence registry. Installation health and model catalogs never upgrade unverified enforcement to enforced; existing readiness checks and exit codes remain unchanged. Pi’s future row belongs to #75.
