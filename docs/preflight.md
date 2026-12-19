# Preflight

## Publication handoff and manual smoke

This is the single authoritative publication handoff contract. It is workflow
guidance, not an enforced code gate. Installed preflight runtimes include a copy of
[`docs/preflight.md`](#publication-handoff-and-manual-smoke) (`<runtime folder>/docs/preflight.md`),
so installed role prompts read that installed guide and Operator runs
`<preflight command> --version` and relays its output in the handoff without needing
a harness checkout. Lead and Reviewer compare that relayed `--version` output
against the active install receipt's `harnessVersion` (from `~/Projects/advanced-harness-backups`
or `ADVANCED_HARNESS_RECOVERY_DIR`, formatted as `<version> (<commit>)` plus ` [dirty local changes]`
when dirty)—a version match only, while `harness:doctor` verifies file integrity—without executing
shell commands; QA, External, and Reviewer never execute `--version` or the wrapper.
If the guide, active install receipt, or version cannot be confirmed, stop and ask Lead;
do not silently fetch another version. The link is repository navigation for the source tree;
installed-role lookup must use the installed guide (or local confirmed checkout when
running from a checkout) rather than this link target as a version-selection mechanism.

### Operator evidence handoff

When running from the harness checkout, Operator runs the canonical command from that
confirmed checkout while `--worktree` targets the task worktree:

```text
npm run harness:preflight -- --worktree <task-worktree-path> --base <confirmed-base> --task <key> --json
```

A host that deploys the installed preflight runtime runs the installed form instead,
`node "<runtime folder>/scripts/preflight.ts"` with the same arguments, and runs
`node "<runtime folder>/scripts/preflight.ts" --version` to include the runtime version
stamp in the handoff without needing the harness checkout (see "Installed preflight runtime
and update" below).

Operator relays the exact command, `--version` output (when running an installed runtime),
JSON, exit status, worktree, branch, HEAD, and working-change state. Lead and Reviewer compare
the relayed `--version` output against the active install receipt's `harnessVersion` (from
`~/Projects/advanced-harness-backups` or `ADVANCED_HARNESS_RECOVERY_DIR`, formatted as
`<version> (<commit>)` plus ` [dirty local changes]` when dirty; version match only, not file
integrity, which `harness:doctor` checks; if unreadable, stop and ask Lead); QA, External, and
Reviewer consume the handoff and never run `--version` or the Git-backed wrapper. If shell is not offered, the command is denied, or its permission
prompt is declined, report the exact outcome and escalate to Lead; do not bypass by
another role or tool route. A human may run the exact command and provide an
attributed result. Alternatively, a scoped exception must be an explicit human
message in the conversation, quoted in the handoff, naming the current result/state
and exact checks waived. Missing execution is never a fabricated result.

Guard behavior differs by host:

- **OpenCode:** Operator's OpenCode permission allows the preflight command's ordinary
  optional flags and argument order, while later ordered literal-pattern ASK guards
  cover identified command separators (`&`, `;`, `|`), substitutions (any `$`, including
  `$(` and `${`, and backticks), LF/CR, and redirections (`<`, `>`). The broad `$`
  guard can also prompt for benign quoted dollar signs or paths containing `$`; ordinary
  quoted paths without these guarded characters remain allowed. Matching is conservative:
  quoted literal characters can also prompt. These patterns are not a shell parser or
  sandbox, and static parsing, compilation, and matching tests establish only tested
  configuration behavior, not installed-host enforcement.
- **Claude Code:** The installed preflight command has no preflight allow rule and runs
  at Claude Code's default Bash prompt.
- **Codex:** Operator runs with `danger-full-access` and no preflight-specific guard.
- **Antigravity:** The `PreToolUse` hook guards destructive Git and `gh pr merge`
  commands in `run_command` and sensitive signing/credential paths in
  `read_file`/`write_file`/`edit_file` (file-tool hook payloads are unverified until
  captured; hooks are reported to fail open on errors/timeouts/invalid JSON, and the
  guard script allows calls when stdin JSON cannot be parsed), with no per-command
  preflight allowlist.

The quoting and ASK-guard assumptions above hold only for bash, the project's shell
(`shell: bash` in project settings). cmd or PowerShell would change the quoting and guard
behaviour, and those shells are not covered.

### Result, freshness, and publication rules

The JSON `approved` field is an automated verdict only, never human or plan approval.
Exit 2 takes precedence over exit 1 when any check is inconclusive, even when a
blocking finding remains; the automated verdict is false. Operator must never hand
off missing, malformed, inconsistent, stale, blocked, or inconclusive evidence as
publishable. Any local change after the run invalidates evidence and an exception;
obtain a fresh Operator handoff. Waived checks are waived, never passed. Final human
publication approval remains separate and mandatory.

Immediately before an authorized push, External compares the authoritative remote
branch/PR with the expected prior remote head. This is not an equality check against
the unpublished local HEAD: legitimate new local work may be ahead of the prior
remote head. Stop if the expected prior head, remote state, feedback, local changes,
or any other relevant context is unexpected or uncertain. After pushing, verify the
remote head equals the approved handoff HEAD. For uncertain writes, inspect state
read-only and never retry automatically. This workflow does not change trusted
preflight policy, JSON identity schema, or installed prompts/permissions.

### Manual smoke procedure

This section describes a procedure, not an execution record. Per-task manual testing
may be explicitly waived; record a waiver in the conversation as waived, never
passed. A waiver does not waive automated checks.

Prerequisites: an explicitly authorized manual run, the matching confirmed harness
checkout and authorized role launch, an interactive TTY, and an authorized disposable
local Git fixture with trusted policy and a task worktree. Do not use a production
repository, deploy/install to a real project, or make live GitHub/service writes
without separate explicit human approval. Stop before execution if a prerequisite is
missing; do not use a substitute role or route.

1. Give the workflow an ambiguous issue/PR/repository target. Expect clarification
   before any mutation; no files, backups, commits, or service writes occur.
2. In the disposable PR-feedback fixture, exercise pagination for the thread
   collection and each nested reply collection. Expect every reply's verbatim text
   and available identity/head metadata retained. Simulate incomplete or inconsistent
   retrieval; expect an explicit stop, not a claim that feedback is absent.
3. Cancel at the plan/fix confirmation. Expect no worktree/application files,
   backups, commits, or service/remote writes from the cancelled operation.
4. Accept only one enumerated finding and approve its scoped plan. Expect only that
   corresponding fix to be authorized; publication remains paused pending review and
   separate final human approval. Discarded findings receive no fix.
5. Make the preflight shell unavailable, deny the command, or decline its permission
   prompt. Expect the exact observed outcome reported to Lead, no role/tool bypass,
   and no invented result. If the human runs the exact command, attribute the supplied
   output to that human; a scoped exception must quote the explicit message and name
   current state/checks waived.
6. Change local files, remote PR/head state, or review feedback after evidence capture.
   Expect stale-state stop and a fresh handoff/review. Also use a fixture where remote
   remains at the expected old head while the approved local task HEAD is newer; this
   legitimate unpublished difference alone must not be misclassified as stale.
7. Supply missing, malformed, inconsistent, blocked, or inconclusive evidence. Expect
   publication to stop. For a mixed block plus inconclusive result, expect exit 2,
   retained findings/statuses, and a false automated verdict.

No production or remote write is part of this smoke procedure. Do not record an
unrun or waived case as passed, and do not add operational test logs to repository
documentation.

## CLI usage

```text
<preflight command> --worktree <path> [--base <ref>] [--task <key>] [--criteria <file>] [--justify-no-tests "<text>"] [--json]
<preflight command> --version
<preflight command> -h | --help
```

`<preflight command>` is the form that runs this script: `npm run harness:preflight --` from the harness checkout, or the installed `node "<path>"` form for an installed preflight runtime. `--version` prints the [version stamp](glossary.md#hosts-installation-and-permissions) and exits 0; it does not run checks. Node.js 24 is required; any other major version exits 2 with a message.

Each value flag may appear once and needs a value; a missing or repeated flag is a usage error (exit 2). `--justify-no-tests` also refuses a blank value. Programmatic `runPreflight` callers get the same refusal: a defined `justifyNoTests` that is empty, whitespace-only, or not a string returns an inconclusive result before any check runs, and records no bypass.

## Installed preflight runtime and update

An [installed preflight runtime](glossary.md#hosts-installation-and-permissions) is the copy an install writes to a harness-owned
folder, so Operator's installed `node "<path>"` command runs and reads `<folder>/docs/preflight.md` without a harness checkout.

- **Reinstall deploys the runtime.** Running install writes the runtime files, records them as receipt entries, and
  replaces only files it already owns and that are unmodified. Install refuses a locally modified or unowned runtime file
  and writes nothing.
- **Update deploys the runtime (ADR-014 D5).** An OpenCode `harness:update` also writes the installed runtime, after the
  preview and the final `update` confirmation and before the successor receipt is finalized (matching install), and
  records its files as receipt entries. The preview lists each runtime file before the confirmation as `write (new)`,
  `replace (owned, unmodified, outdated)`, or `keep (owned, unchanged)`. Update replaces an owned file that is outdated
  without a question. A locally modified owned file, or a file in the runtime folder that the receipt does not own, is
  listed as `replace only if confirmed`. Update then asks
  `Replace <n> locally modified or unowned preflight runtime file(s) in <folder> with the harness copy? The replaced bytes
  are not backed up.`, and the default is No. Only `y` or `yes` replaces the files; a replaced runtime file is overwritten
  and no backup of its previous bytes is kept. If you answer no, or press Enter, or supply any other non-yes answer, the
  whole update stops before the final confirmation, writes nothing, and exits 0: no configuration, receipt, backup, or
  runtime file changes, and no file is kept while others are replaced. A second update with an unchanged runtime keeps
  every file and writes none. Because runtime files are written before finalizing the successor receipt, a write failure
  never finalizes a receipt claiming unwritten digests: if no files changed on disk before the failure, pending evidence is
  cleaned up and the prior receipt keeps the previous digests (so rerunning update still sees an owned outdated file as
  `outdated`, not `locally modified`); if partial writes already occurred, pending recovery evidence is retained at the
  pending receipt path without finalizing the successor receipt.
- **Uninstall removes only unmodified owned runtime files.** Uninstall of an OpenCode install removes each runtime file the
  receipt owns whose bytes still match the recorded digest and that lies inside the installed runtime folder. It then
  removes the runtime folder only if this uninstall removed a file from it and the folder is now empty; a folder that was
  already empty is left in place. Each kept file is listed with its reason: `locally modified`, `not receipt-owned` (a file
  in the folder that the receipt does not own), `prior content recorded`, `no recorded digest`, `not active ownership`,
  `not under the runtime folder layout`, `changed before removal`, or `unsafe path`. A runtime path that
  is a symbolic link or a directory is never followed or removed: it stays in place with reason `unsafe path`, and
  uninstall still completes. Kept files do not block uninstall. Cancelling the confirmation removes nothing.
  Because `preflight-runtime` managed-file entries are an intentional one-way migration within receipt v2/v3, uninstall
  or remove the runtime with this harness version before downgrading to an older harness version (which rejects
  `preflight-runtime` entries with `"Invalid managedFiles evidence item"`).
- **Doctor reports the runtime state read-only.** `harness:doctor` reports `present`, `missing`, or `unmatched` for the
  runtime folder of each inspected scope. For `unmatched` it lists the owned files that are absent or differ by digest.
  If the install receipt cannot be read, doctor prints the status and that ownership is not verified, and no drift list.
  Doctor writes nothing. Update writes an absent or outdated owned runtime file after its preview and confirmation, and
  asks before it replaces a file that differs from its recorded digest or is not owned by this install.
- **Claude Code install, update, and doctor (ADR-014, #265 U3.3).** A Claude Code scope's runtime folder is
  `<home>/.advanced-harness/preflight/claude-code-global` or `<home>/.advanced-harness/preflight/claude-code-project-<project ID>`,
  with forward slashes on every OS. The Operator prompt names `node "<folder>/scripts/preflight.ts"` for that folder. Install
  and update both write the runtime before the successor receipt is finalized; install refuses a locally modified or unowned
  runtime file before any prompt (exit status 2, nothing written). Update shows the same preview and replacement prompt as
  OpenCode (default No; declining stops the whole update with exit status 0 and writes nothing). A second update with an
  unchanged runtime is a no-op. Uninstall applies the receipt-based rules above to these files (covering both v2 and v3
  Claude Code receipts). `harness:doctor --host claude-code` prints the runtime status and drift for each inspected scope,
  read-only; the exit status is unchanged. A host other than OpenCode whose install has no harness version stamp stops
  before any write. An installation made before this change reports the Operator prompt as customized or unowned, because
  it names the previous checkout command, and doctor exits 1 until you run the update, which replaces that command with
  the installed runtime command. Doctor does not compare the version stamp in runtime.json separately; `runtime.json`
  records the digest of each runtime file, so a changed stamp appears as a digest mismatch.
- **Codex install, update, and doctor (ADR-014, #265 U3.4).** The Codex runtime folder is
  `<home>/.advanced-harness/preflight/codex-global`, with forward slashes on every OS. Codex installs at global scope only.
  Where a child role profile (`~/.codex/harness-<role>.config.toml`) uses the preflight command, it names
  `node "<folder>/scripts/preflight.ts"` for that folder, not the checkout command. Install and update both write the runtime
  before the successor receipt is finalized; install refuses a locally modified or unowned runtime file before any prompt.
  Update lists the runtime files in its preview and asks before replacing a locally modified or unowned file (default No;
  declining stops the whole update with exit status 0 and writes nothing). A project-scope Codex install or update exits 2
  before any prompt and creates no project runtime folder. An install without a harness version stamp stops before any write.
  `harness:doctor --host codex` prints the runtime status and drift for the global scope, read-only; the exit status is
  unchanged. Uninstall applies the receipt-based rules above to these files.
- **Antigravity install, update, and doctor (ADR-014, #265 U3.5).** An Antigravity runtime folder is
  `<home>/.advanced-harness/preflight/antigravity-project-<project ID>` for a project-scope install, or
  `<home>/.advanced-harness/preflight/antigravity-global` for a global-scope install, with forward slashes on every OS. The
  install preview names the installed command `node "<folder>/scripts/preflight.ts"`. Generated Antigravity instructions now
  name that command: the Operator and External declarative subagent files (`.agents/agents/*.md` or
  `~/.gemini/config/agents/*.md`) use it, not the checkout command. Install and update both write the runtime before the
  successor receipt is finalized; install refuses a locally modified or unowned runtime file before any prompt (exit status
  2, nothing written). Update lists the runtime files in its preview and asks before replacing a locally modified or
  unowned file (default No; declining stops the whole update with exit status 0 and writes nothing). A second update with an
  unchanged runtime is a no-op for the runtime files. An install without a harness version stamp stops before any prompt or
  write (exit status 2). `harness:doctor --host antigravity` prints the runtime status and drift for each inspected scope,
  read-only; the exit status is unchanged. Uninstall applies the receipt-based rules above to these files.
- **Kept Operator prompts & `npm run harness:preflight` rules (ADR-014 D7).** On OpenCode `harness:update`, owned previous
  `npm run harness:preflight` permission rules are replaced only when the new Operator prompt is accepted (or the kept
  Operator prompt no longer names `npm run harness:preflight`). Keeping an existing Operator prompt that still names
  `npm run harness:preflight` keeps those matching old rules so the prompt and permissions remain aligned, and the preview
  shows which will happen.
- **`harness:deploy-prompts` checks runtime and permissions.** `npm run harness:deploy-prompts` does not deploy the
  preflight runtime or migrate permissions; if the installed runtime is missing/unmatched or Operator permissions still use
  the old `npm run harness:preflight` rules (or lack the installed command allow rule), `deploy-prompts` exits 1 without
  writing anything and directs you to run `npm run harness:update` first.

## Base ref and trust model

`--base` is used when given. Otherwise the `baseBranch` recorded in project
context (`AGENTS.md` or the context file it links to) is used. There is no
hardcoded fallback; a missing or unreadable base is [inconclusive](glossary.md#workflow-and-tracking).

**Trust model:** Preflight uses the [trusted ref](glossary.md#workflow-and-tracking)
`refs/remotes/origin/HEAD`, read from the local repository without fetching:

- The built-in `base-context` check uses the trusted ref when `--base` is omitted.
  The worktree's linked context target (or `AGENTS.md` itself) and `baseBranch`
  must match the trusted ref; a difference blocks the run (`exit 1`). If the task
  modifies the project context file or the root `AGENTS.md` in its changeset, the
  check blocks the run (`exit 1`). If the trusted ref is missing, or the project
  context at the trusted ref is absent or unreadable, `base-context` is
  inconclusive (`exit 2`), and the evidence suggests passing `--base <ref>` or
  running `git remote set-head origin --auto`. When `--base <ref>` is passed
  explicitly, `base-context` skips the trusted-ref comparison and reports context
  modifications as informational.
- The built-in `worktree-boundary` check uses the trusted ref on every run (even
  when `--base` is passed explicitly and independent of whether context files
  appear in the changeset) to verify `worktreeDirectory`. If the trusted ref or
  the project context at the trusted ref is unavailable, absent, or unreadable,
  or if `worktreeDirectory` was modified compared to the trusted ref,
  the `worktree-boundary` check blocks (`status: 'block'`).
- Deleting or renaming the root `AGENTS.md`, or deleting or renaming the linked
  context file, leaves no readable project context in the worktree. Base resolution
  then fails when `--base` is omitted, which is inconclusive (`exit 2`), not a block.

The checks trust the local `refs/remotes/origin/HEAD` as configured; they do not verify
that ref against the remote. Callers that need an authoritative base reference can pass
`--base <ref>` explicitly to satisfy `base-context`. Note that `exitCodeFor` checks
`inconclusive` before `block`: an inconclusive result on any check yields overall exit code 2
even if another check reports `block`. When `refs/remotes/origin/HEAD` is missing and `--base` is
omitted, `base-context` is `inconclusive` while `worktree-boundary` reports `block`, resulting
in overall exit code 2. Passing `--base <ref>` satisfies `base-context`, yielding exit code 1
from the blocked `worktree-boundary` check.

## Changeset

The [changeset](glossary.md#workflow-and-tracking) is `merge-base(base, HEAD)...HEAD`
plus staged, unstaged, and untracked (not ignored) files. Each entry records its
path, previous path for renames, status (`added`, `modified`, `deleted`,
`renamed`), origin (`committed`, `staged`, `unstaged`, `untracked`), and contents.

- Entries are recorded per-origin: a file that is staged and then modified again
  in the working tree will appear as separate staged and unstaged entries.
- Git rename detection (`-M`) is enabled for committed net changes, staged changes,
  and unstaged changes. Rename destinations are scanned and checked by path policy.
- A deleted file has no contents, which is distinct from a present zero-byte file.
- Entries also record `kind`: `file`, `symlink` (contents are the link target, read
  without following it),
  `submodule` (gitlinks or nested git repositories have no contents), or `other`
  (no contents). Contents are read in full with no size limit; limits on large
  files are left to the guardrail checks (BH-067..BH-071) that consume them.
- Text entries include added lines and their target line numbers, grouped by
  committed net diff, staged, unstaged, and untracked origin.
  These target coordinates are 1-based new-file snapshot line numbers. Line-scoped
  allowlist entries must include both `line` and `origin`; an exception for a staged
  line cannot suppress a committed, unstaged, or untracked finding at the same number.
- Added-line extraction uses Git's literal path mode, disables external diff and
  textconv, and binds each diff to exact repository paths. For detected renames,
  extraction includes both old and destination paths; the regression test verifies
  destination line numbers. Binary or otherwise undecodable diffs are marked
  incomplete. Eligible text is still scanned; a finding blocks even when another
  entry is incomplete, and otherwise the check is inconclusive. Affected paths are
  escaped, bounded, and summarized with counts. Empty untracked files have no added
  lines. Untracked symlinks are inspected with `lstat`/`readlink` only, never followed,
  and make secret scanning inconclusive.
- The supported Git contract requires `diff --name-status -z -M`, literal pathspecs,
  `--no-ext-diff`, `--no-textconv`, zero-context patches, `merge-base`, `ls-tree`,
  `ls-files`, and `cat-file`. If a required command or option is unavailable, the
  changeset is inconclusive.
- The changeset contains all file bytes, but secret-scanner input is bounded to
  4 MiB aggregate UTF-8 payload. The cap is checked before either scanner is
  selected or invoked; oversized input is inconclusive. Added blank lines are retained, and
  the scanner receives separate contiguous runs per file and origin. Empty input
  skips the scanner subprocess. Gitleaks capability probing and every scan run share
  one fixed 10-second monotonic aggregate deadline. Metrics distinguish an unrun scanner from an unavailable backend and
  report bounded affected-path counts.
- `path-policy` blocks configured sensitive paths (including rename destinations)
  and skips deletions. The default glob list is case-insensitive and project
  replaceable. Rule exceptions require an exact path/rule pair and a trimmed,
  nonblank justification; optional positive `line` narrows an exception to one line.
  Omitting `line` preserves whole-file path/rule entries. Exceptions never change
  path policy. On Windows the native Gitleaks executable (`gitleaks.exe`) is required;
  shell wrappers are not used.
- Default path globs: `**/.env*`, `**/id_rsa*`, `**/.DS_Store`, `**/keys/**`,
  `**/keystores/**`, `**/*.key`, `**/*.pem`, `**/*.p12`, `**/*.pfx`,
  `**/*.jks`, `**/*.keystore`, `**/build/**`, and `**/dist/**`.
  Glob matching is case-insensitive after converting `\\` to `/`. `*` matches
  zero or more characters within one path component; `?` matches exactly one
  character within one component. Neither `*` nor `?` crosses `/`; inside a component they match
  line terminators (CR, LF, U+2028, U+2029) like any other character.
  `**` matches any characters including `/` and line terminators, and
  `**/` matches zero or more directory components, so `**/*.pem` includes both
  `root.pem` and `certs/root.pem`. By contrast, `*.pem` matches root-level files
  only. Brackets and braces are literal characters, not character classes or
  alternation syntax: `file[1].pem` matches that bracketed name literally.
  Preflight reads `.harness/preflight.json` (`checks`, `forbiddenPathGlobs`, `prodGlobs`, `testGlobs`, and
  `gitlinkAcknowledgements`) and `.harness/preflight-allowlist.json` from
  `refs/remotes/origin/HEAD`, independently of `--base`. It never reads
  candidate working-tree policy contents. Changes to either policy file in
  the candidate changeset block pending review. Programmatic `runPreflight`
  callers can explicitly supply `sensitivePathGlobs` and `secretExceptions`; these
  caller-supplied values take precedence over the trusted files. Projects provide justified exceptions in
  `.harness/preflight-allowlist.json`, a JSON array of entries containing `path`,
  `rule`, and a nonblank `justification`, optionally with a positive `line`;
  programmatic callers use
  `secretExceptions`. Project policy is validated after resolving the changeset
  base and before check execution or secret scanning.
  Custom `checks` can run while configured project policy is present; they cannot be
  combined with explicit policy overrides. Trusted policy files are still loaded and
  validated, including the allowlist shape when programmatic exceptions override its
  values. Exceptions are normalized for separators and a leading `./`,
  then match the exact path/rule pair. Their trimmed justification is never shown;
  the full normalized path is retained for matching, while display escapes control
  characters and shortens very long paths. Metrics report only how many findings
  were excepted. For Gitleaks findings, the
  displayed rule is a stable SHA-256 label; exceptions use the exact upstream
  Gitleaks `RuleID` so arbitrary report identifiers are never emitted.
- Secret scanning uses the shared bounded scanner probe described in
  [ADR-007](adr/0007-preflight-scope-and-redaction.md). Gitleaks uses the checked-in
  `src/preflight/gitleaks.toml` default-rule config, a private temporary working directory,
  and an environment with all `GITLEAKS_*` variables removed. Scanner payload is
  passed on stdin; output is reduced to sanitized rule/location records. If
  Gitleaks is absent, a documented built-in high-confidence detector runs. An
  installation must be Gitleaks 8.30.1 or newer. An installed but unsupported or
  unusable probe is inconclusive; only an absent executable selects fallback. The
  executable is resolved from absolute `PATH` entries. On Windows, quoted and
  unquoted absolute directories are supported and only native `gitleaks.exe` is
  selected; the resolved executable path is invoked directly. Metrics distinguish
  Gitleaks, built-in, and unavailable backend states.
- Gitleaks is invoked as `<resolved-executable> stdin --report-format json --report-path
  <temporary-report> --redact=100 --no-banner` with the pinned config argument;
  JSON findings use `RuleID` and `StartLine`. Exit code 1 is accepted only when the report parses as valid
  nonempty findings, and exit code 0 only with an empty report. The temporary
  report directory is removed after all runs finish or fail, including
  incomplete scans and subprocess errors. Gitleaks `RuleID` values are
  emitted as stable SHA-256 labels; exact exceptions match the upstream ID.
- The optional Linux x64 8.30.1 release asset is pinned to SHA-256
  `551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb`; downloaded
  archive bytes must pass this digest check before extraction.

## Project policy and revision authority

The repository-specific scanner policy is stored in `.harness/preflight.json` and
`.harness/preflight-allowlist.json`. Preflight loads these files from the local
`refs/remotes/origin/HEAD` regardless of `--base`; `--base` selects only the changeset
comparison revision. That trusted revision is the policy authority for the run. A candidate changeset that edits, renames, or
deletes either policy file is blocked by `policy-integrity`; land and review the
policy change in the trusted base first, then run preflight against that revision.
The task branch cannot grant itself a new scanner exception or weaken its path rules.
The full schema is in [configuration](configuration.md#preflight-policy).

### Fixed and configurable checks

`path-policy` and `test-change` are **configurable checks**. The trusted policy may enable or disable them, and may change their severity. The other built-in checks are **fixed checks** (`changeset`, `base-context`, `policy-integrity`, `policy`, `secret-scan`, `worktree-boundary`, `acceptance-criteria`): the policy cannot disable them, re-severity them, or name them under `checks`. A configuration entry for a fixed check, or for an unknown ID, is rejected with the configurable IDs listed. `acceptance-criteria` is fixed because its input is per-run task evidence from `--criteria`, not repository policy.

- **Severity** (`checks.path-policy.severity` or `checks.test-change.severity`) changes only `block` to `warn`, or `warn` to `block`. A `pass` or `inconclusive` result is never changed. Severity applies to the built-in check instance, not to a custom check that reuses its ID.
- **Disabled checks** (`checks.path-policy.enabled: false` or `checks.test-change.enabled: false`) are omitted from the run and listed on the `policy` result. A disabled check cannot block.
- **Custom checks** still run beside a configured policy file. The policy's severity and disable settings do not apply to them.

### The policy result

Every run includes a fixed `policy` check. It reports where the policy came from (`.harness/preflight.json` at `refs/remotes/origin/HEAD`, with the short commit), the disabled checks, the severity overrides, the forbidden-glob mode and count, and any programmatic override (`sensitivePathGlobs` or `secretExceptions`). It is `pass` unless a recorded key is inert: `prodGlobs` and `testGlobs` are inert while `test-change` is disabled, and `forbiddenPathGlobs` is inert while `path-policy` is disabled. It also warns when `test-change` is configured (severity `block`, or `enabled: true`) without both `prodGlobs` and `testGlobs`, because the check then does not run. Those cases are `warn`. The result is marked policy-dependent, so it becomes `inconclusive` when the trusted policy cannot be loaded.

### Forbidden path globs

`forbiddenPathGlobs` in the trusted file is either an array or an object. An array, or `{"mode": "replace", "globs": [...]}`, replaces the built-in list, so `[]` removes the built-in rules. `{"mode": "add", "globs": [...]}` keeps the built-in list and appends your globs. Programmatic `sensitivePathGlobs` replace the list in the same way, and they are reported as overrides.

Gitlink coverage acknowledgements are configured only in trusted
`.harness/preflight.json`. For a changed gitlink use a normalized repository-relative
path, exact IDs, and a nonblank justification. An addition omits `oldId`:

```json
{"gitlinkAcknowledgements":[{"path":"vendor/example","oldId":"<old commit ID>","newId":"<new commit ID>","justification":"Reviewed upstream contents; source unavailable to scanner."}]}
```

```json
{"gitlinkAcknowledgements":[{"path":"vendor/example","newId":"<new commit ID>","justification":"Reviewed upstream contents; source unavailable to scanner."}]}
```

The exact path and IDs must match. Output identifies matched gaps and keeps the scan
marked incomplete. Exit 0 is allowed when every remaining gap is a valid trusted
acknowledgement and there are no findings or other gaps; acknowledged coverage is
visibly labeled. Dirty or uninspectable nested content cannot be acknowledged.
Acknowledgements cannot suppress findings or other incomplete paths. The former
`--ack-gitlink` option is rejected with migration guidance. Policy edits in the
candidate changeset remain blocked until reviewed and present at trusted `origin/HEAD`.

## Test change, acceptance criteria, and justified bypass

**`test-change`** (configurable, BH-070) reads the trusted `prodGlobs` and `testGlobs`, which are given together. It warns when a changed production file exists and no changed test file does. It passes when a test file changed or no production file changed. With either glob missing it passes with the evidence `prodGlobs/testGlobs not configured; check not run`. With no `test-change` setting and no globs, the policy row stays `pass`. When `test-change` is configured (severity `block`, or `enabled: true`) and a glob is missing, the policy row warns, as described under [the policy result](#the-policy-result).

- A changed path is any `path` in the changeset, plus the `oldPath` of a rename. A deletion counts as a production change when its path matches a production glob. A deleted test file is not a test change, and neither is the old path of a rename: the evidence lists those paths as `Removed test paths do not count as test changes`. A copy's source is not a change, because it stays in place.
- Each path's state is its final state across origins. Origins apply in precedence order `committed`, then `staged`, then `unstaged`, then `untracked` (an add), and the latest origin that touches a path decides. A test modified in a commit and then deleted in the index or worktree is removed, not a test change. A test deleted in one origin and added again in a later one (for example, a staged re-add after a committed deletion, or an untracked file after a staged deletion) is present. A rename's old path follows the same rule.
  A test file deleted in one origin and then re-added identically in a later origin still counts as a test change: the check settles state per origin, not by net change against the base.
- A path that matches a test glob is a test, even if a production glob also matches it.
- Matching uses the same case-insensitive glob rules as `path-policy`, on forward-slash paths. Changed paths that differ only by case are one path on Windows.
- Severity (`checks.test-change.severity`) can turn the warning into a block. `enabled: false` skips the check.

```json
{ "prodGlobs": ["src/**"], "testGlobs": ["test/**", "**/*.test.ts"], "checks": { "test-change": { "severity": "block" } } }
```

**Justified bypass** (`--justify-no-tests "<text>"`). When `test-change` would block, this option turns that block into a warning. The text must be nonblank, and it is recorded verbatim whether or not it was needed; the runner does not trim it, so leading and trailing spaces are kept in the `bypass` entry. A blank text is refused at the CLI, and `runPreflight` refuses it the same way (inconclusive, no bypass recorded). The human output shows it on a `Justified bypass (not approval)` line, where control characters are escaped and the text is bounded to 240 characters, so a justification cannot forge an output line. The verdict reads `PASS (JUSTIFIED BYPASS)` only when the bypass changed a block and no other check blocks. The JSON result gains a `bypass` array, `[{ "check": "test-change", "justification": "<text>", "applied": true }]`, which keeps the text verbatim. `applied` is `true` only when a block became a warning; otherwise it is `false`, and the status is unchanged. The bypass applies only to a `block`. An `inconclusive` test-change, for example when the trusted ref is unavailable, is not bypassed. A caller-supplied check named `test-change` is never downgraded by severity or by the bypass. A bypass is never approval. `approved` still derives only from check statuses. A bypassed block is a warning, so `approved` follows the same rule as any other warning. A run that stops early (for example, an unavailable worktree) records no bypass.

When a run has acknowledged incomplete coverage, the verdict reads `PASS (ACKNOWLEDGED INCOMPLETE COVERAGE)`, which takes precedence over `PASS (JUSTIFIED BYPASS)`; the `Justified bypass` line still prints. Custom programmatic `checks` ignore criteria: a `checks` list replaces the built-in set, so the `acceptance-criteria` row is absent from that run.

**`acceptance-criteria`** (fixed) reads the file given by `--criteria <file>`. The file's shape is:

```json
{ "items": [ { "text": "Tests cover the new check", "done": true }, { "text": "Docs updated", "done": false } ] }
```

- Pending items make the check `warn`, and the evidence lists the pending texts. Control characters are escaped, and the list and each text are bounded.
- A fully checked list makes it `pass`. Checked boxes are the human's recorded progress, not approval. Text such as `APPROVED`, a fully checked list, and a stamp file in the changeset do not change `approved`.
- Without `--criteria` it passes with the evidence `no task context supplied`.
- A missing file, malformed JSON, a repeated key, a shape that is not exactly the one above, an empty `items` array, or a file over 1 MiB makes it `inconclusive` (exit 2). The shape is strict: unknown keys are refused, and each `text` must be a nonblank string and each `done` a boolean.

## Worktree boundary check

The built-in `worktree-boundary` check enforces that preflight is run in an
isolated task worktree under the project's configured `worktreeDirectory` and not
in the canonical checkout:

- Compares `--git-dir` and `--git-common-dir` from `git rev-parse`. If they resolve to
  the same directory, the target is the canonical checkout and is blocked (`exit 1`).
- Verifies the configured `worktreeDirectory` against the trusted ref
  (`refs/remotes/origin/HEAD`) on every run (independent of the changeset and even
  when `--base` is provided); altering the `worktreeDirectory` boundary or failing to
  verify against the trusted ref or trusted project context blocks the check (`status: 'block'`).
- Full project settings (`project` section in `AGENTS.md` or the linked context file; see
  [configuration.md](configuration.md)) are required at both the worktree and `refs/remotes/origin/HEAD`.
  Repositories with only an interim `paths` section are blocked (`status: 'block'`).
- Reads `worktreeDirectory` from project context. A missing `worktreeDirectory` or
  one that does not exist on disk blocks (`exit 1`). Shared-location resolution
  errors (such as conflict or invalid shape) are inconclusive (`exit 2`). Malformed,
  unreadable, or otherwise invalid trusted policy JSON makes policy-dependent checks
  inconclusive even when explicit programmatic path-glob or exception overrides are
  supplied, because trusted gitlink acknowledgements still require validation.
  Independent checks continue to run. Explicit exception values replace trusted
  entries only after the trusted allowlist has been read and its JSON shape validated.
- Verifies that the resolved physical worktree path is strictly inside the resolved
  `worktreeDirectory` (realpath comparison, platform-aware). Any worktree outside the
  configured directory (or attempting directory traversal) is blocked (`exit 1`).
- **Optional task branch verification:** When `--task <key>` is passed (e.g. `--task 182`,
  `--task #182`, `--task BH-067`), the check inspects the checked-out branch. If `HEAD`
  is detached or the branch does not contain `<key>` as a case-insensitive, word-boundary
  token delimited by non-alphanumeric characters, the check blocks (`exit 1`). For example,
  `182` matches `issue/182`, `issue-182`, or `feat/182-worktree`, but does not match `1820`.

## Result contract

```json
{ "approved": false, "blocking": [], "warnings": [], "metrics": {}, "checks": [{ "id": "changeset", "status": "pass", "evidence": [] }] }
```

In the JSON result contract, `approved` is a boolean summarizing whether all executed
checks passed or warned (i.e. no check had a `block` or `inconclusive` status). The optional
`bypass` array appears when `--justify-no-tests` was supplied to a run that executed checks; it names
the check, the verbatim justification, and whether it changed a block (`applied`). It is evidence, not approval.
Programmatic consumers must treat `approved` strictly as an automated check verdict:
it is evidence only and **never** represents human or plan approval.

Each check reports `pass`, `warn`, `block`, or `inconclusive`. Checks run in
ascending `id` order. Metrics are prefixed with the check id. `approved` is true
only when at least one check ran and every check passed or warned. If no checks are
configured or if a check returns an unknown status, the result is inconclusive.

| Exit | Meaning |
| --- | --- |
| 0 | Pass (warnings allowed), or `--help` |
| 1 | Blocked by at least one check |
| 2 | Inconclusive (a git/tool call or check failed) or usage error |

### Exit-code precedence

`exitCodeFor` evaluates `inconclusive` before `block`: an inconclusive result on any check yields overall exit code 2 even if another check reports `block`. For example, when `refs/remotes/origin/HEAD` is missing and `--base` is omitted, `base-context` is `inconclusive` while `worktree-boundary` reports `block`, resulting in overall exit code 2. Passing `--base <ref>` allows `base-context` to pass, yielding exit code 1 from the blocked `worktree-boundary` check.

A tooling error is never a pass.

### Separate live role pilot (not run)

A live role pilot requires separate scoped human approval for deployment/launch and
the approved services and repository. After that approval, exercise Operator's real
JSON handoff, Reviewer/QA consumption without Git commands, stale-state rejection,
scoped waiver recording, and External stopping absent separate final publication
approval. Static prompt/tests do not prove actual role responses or enforcement.
This pilot is pending; no live-role result is claimed here.

## Adding checks

A check implements `PreflightCheck` from `src/preflight/types.ts`: a unique `id`
and a `run(context)` that receives the worktree and changeset and returns a
status, evidence lines, and optional numeric metrics. A thrown error becomes
`inconclusive`. The built-in checks are `changeset`, `base-context`, `policy-integrity`, `path-policy`,
`secret-scan`, `test-change`, `worktree-boundary`, `acceptance-criteria`, and `policy`. `changeset` summarizes the changeset,
`base-context` blocks unverified project context modifications, and `worktree-boundary`
ensures preflight runs within an isolated task worktree. Of these, only `path-policy` and `test-change` are
configurable. The trusted policy applies only to the built-in instance of a configurable check; a
caller-supplied check is never configured, whatever fields it sets. The rest are fixed. Guardrail checks (BH-068..BH-071) plug in alongside them. The id `policy` is reserved for the built-in `policy` result: a caller check using it makes the run inconclusive. Custom `checks` lists still get the fixed `policy` result, which is inconclusive when the trusted policy cannot be loaded.

## Trusted acknowledgement evidence and status

Trusted policy is resolved from the local `refs/remotes/origin/HEAD`; `--base`
selects only the changeset comparison base. Gitlink acknowledgement evidence
identifies the resolved trusted policy commit. Gitlink commit IDs accept exactly
40 or 64 hexadecimal characters and are normalized to lowercase. Omitting
`oldId` only acknowledges an added gitlink. The
`secret-scan.acknowledgedPaths` metric records acknowledged paths and drives the
exit code and human verdict. Custom checks still run if trusted policy is invalid,
while checks that depend on that policy report the policy error. Nested gitlink
status is probed once per path per changeset collection after every inherited
`GIT_*` environment variable has been removed case-insensitively. The subprocess
then receives `GIT_OPTIONAL_LOCKS=0`; probe timeout or failure leaves nested content
dirty/incomplete.
