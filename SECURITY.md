# Security policy

## Supported versions

| Version | Security maintenance |
| --- | --- |
| Latest `0.5.x` release | Best-effort security fixes |
| Older `0.5.x` releases | Upgrade to the latest `0.5.x` release; no backports promised |
| `0.4.x` releases | No longer maintained; upgrade to the latest `0.5.x` release |
| `0.3.x` releases | No longer maintained; upgrade to the latest `0.5.x` release |
| `0.2.x` releases | No longer maintained; upgrade to the latest `0.5.x` release |
| `0.1.x` releases | No longer maintained; upgrade to the latest `0.5.x` release |
| Other versions and development snapshots (`-dev` versions from `main`) | No security maintenance commitment |

Advanced Harness is pre-1.0 software. Security fixes target the latest `0.5.x`
release; a fix may require upgrading. There is no long-term support window,
guaranteed patch deadline, or guarantee that every reported issue can be fixed.
Reports affecting development snapshots are welcome; include the exact commit.
Each release updates this table as part of the
[release checklist](docs/releasing.md#release-checklist).

## Report a vulnerability privately

Use [GitHub Private Vulnerability Reporting](https://github.com/IkariMeister/advanced-harness/security/advisories/new).
You can also open the repository's **Security → Advisories → Report a vulnerability**
form. Private vulnerability reporting is enabled for this repository. A GitHub
account is required. See [GitHub's reporting instructions](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately).

Do not submit vulnerability details, exploit code, or secrets in public issues,
discussions, or pull requests. If the private form is unavailable, wait and retry;
do not post the report publicly as a workaround. Ordinary bugs without security
impact may be reported through public issues.

Include enough information to reproduce and assess the finding:

- Affected release or commit, operating system, Node.js version, host and host
  version, and relevant harness configuration with secrets removed.
- A description of the vulnerability, attacker-controlled inputs, required
  permissions or user actions, expected boundary, and observed behavior.
- Minimal reproduction steps or a proof of concept using synthetic credentials
  and disposable files, plus expected impact and any suggested mitigation.

Remove tokens, private keys, signing assets, personal data, and private project
content from reports and logs. Report an exposure without including the exposed
value; revoke or rotate compromised credentials through the issuing service.
Test only on systems and data you own or have permission to assess. Avoid
destructive actions, service disruption, and accessing other users' data.

## Response and coordinated disclosure

Maintainers aim to acknowledge reports within **seven calendar days**, on a
best-effort basis. This is a response target, not a contractual SLA. Triage,
updates, and remediation timing depend on impact, reproducibility, and maintainer
availability; no fix deadline is guaranteed. If no acknowledgment arrives, follow
up in the same private report.

Use the private report to agree on disclosure timing and any attribution. Please
allow time to investigate and prepare a fix or mitigation before publishing
technical details. Maintainers will communicate confirmed impact, affected
versions, and available remedies through a GitHub security advisory when
appropriate. Disclosure timing should be discussed rather than assumed to
require indefinite confidentiality.

## Scope and execution boundaries

Security reports are welcome for repository-owned installer/update/uninstall
tooling, configuration and receipt handling, agent prompts, workflow artifacts,
and host adapters. Examples include path traversal, unintended writes, credential
exposure, unsafe tool execution, and prompt injection that causes a documented
workflow boundary to be violated. Include the effective host permissions and
actual tool invocation/results when possible; prompts alone do not establish
runtime enforcement.

Agent approval rules are conversational instructions. They are not an independent
security gate. Shell commands execute with the user's authority; role prompts,
command patterns, and lifecycle hooks do not provide a sandbox or isolate a
hostile process running as that user. Tool permission approval does not establish
human approval of a plan. Review changes and grant only the access needed for the
task. Only a human merges pull requests.

Codex Implementer role-process mode requires an explicit canonical linked-worktree
root, validates local Git identity before launching Codex, and re-applies an empty
`sandbox_workspace_write.writable_roots` profile baseline. Fresh and resumed
Implementer invocations replace that baseline with exactly one validated absolute
worktree root; other roles retain the empty-root baseline. These checks reject
wrong-root launches and cross-worktree resumes, but configure intended scope rather
than prove Codex filesystem enforcement. Treat an outside-write denial as verified only
for a recorded isolated smoke on the exact host and Codex version tested.

Native deployment currently supports OpenCode V2 and Google Antigravity.
Compilation of workflow artifacts for Claude Code, OpenAI Codex, and Cursor does
not imply installed native permissions or runtime protection. Host controls and
their limits differ; consult the [README](README.md) and
[configuration guide](docs/configuration.md) for current capabilities. The
sensitive-path and destructive-command guardrails from
[BH-036 / issue #64](https://github.com/IkariMeister/advanced-harness/issues/64)
are described under [Security guardrails](#security-guardrails), including what
each host does not enforce.

Vulnerabilities in upstream hosts, model providers, MCP servers, or dependencies
should also be reported through their maintainers' private channels. Reports
showing how an upstream issue affects harness-owned behavior are welcome here.
This policy does not extend maintenance guarantees to those services or to
applications that use the harness.

## Security guardrails

Installed host configurations deny agents access to sensitive files and destructive
Git commands. The shared list lives in `src/security-guardrails.ts`.

- **Sensitive paths (read and edit denied):** Android keystores (`*.jks`,
  `*.keystore`), `local.properties`, `signing.properties`,
  `google-services.json`, private keys (`*.pem`, `*.key`, `~/.ssh`), and
  `~/.aws/credentials` and `~/.config/gh/hosts.yml`. `.env` reads still prompt
  rather than being denied, so agents can ask before reading local configuration.
- **Destructive Git (denied):** `git reset --hard`, `git clean`, and force pushes
  (`--force`, `-f`, `--force-with-lease`, `+refspec`). A human runs these.

| Host | Enforcement |
| --- | --- |
| OpenCode | Deny rules appended after native role rules; ordered last-match keeps them in force against earlier rules. Home-directory paths also have `~`-free forms in both `/` and `\` separators. Bundled short force flags (`-uf`, `-fu`, up to four letters) are denied via `?` patterns. Update reconciliation inserts attributable `native:` non-guardrail rules (including per-role `skill` rules) and guardrail-overlapping rules before the guardrails (so guardrails stay after all native role rules), appends non-overlapping `integration:` rules after the guardrails, and refuses overrides against custom post-guardrail rules (except broad `ask` fallbacks). |
| Claude Code | Project `.claude/settings.json` `Read`/`Edit`/`Bash` deny rules for every session and subagent, including the `git fetch --upload-pack` and `-u` forms. Force pushes are denied in the listed forms (`--force`, `-f`, `--force-with-lease`, `+refspec`); bundled short flags such as `git push -uf` are not matched on Claude Code. Those three fetch denies are project settings rules: they also apply to External and every session, and with a global install to every project of that user. Operator's `git push`, `git pull`, `git clone`, and `gh` denies are instruction-only on Claude Code ([ADR-005](docs/adr/0005-claude-code-operator-bash.md)). |
| Antigravity | The `PreToolUse` hook denies destructive Git in `run_command` and sensitive signing/credential paths in `read_file`/`write_file`/`edit_file` (file-tool hook payloads are unverified until captured; see the [validation checklist](docs/guardrail-validation.md)). Project and global `PreToolUse` hooks are reported to fail open on non-zero exit, missing binary, timeout, invalid JSON, or unrecognized `decision` (unverified), and the guard script itself allows calls when stdin JSON cannot be parsed. This is a workflow guardrail, not a sandbox: search, listing, `run_command` file reads, and indirect shell/script routes are not covered. |
| Codex (global role-process install) | Managed `prefix_rule` entries forbid destructive Git prefixes, bundled short force flags, and force flags right after `origin` or `upstream`. Force flags after other remotes, after a refspec, or as `--force-with-lease=<ref>`, and `+refspec` pushes, are not matched. Operator and External run with `danger-full-access`, which the sandbox does not restrict; whether these rules apply to them is unverified, and Operator's `git push`, `git pull`, `git clone`, and `gh` denies are instruction-only. Each launch needs your host permission at the Codex Desktop prompt. Sensitive paths are instruction-level only. |

Claude Code fetch-pattern limits (ADR-005): `git fetch -u*` and `git fetch * -u*` also match harmless arguments that begin with `-u`. Forms such as `git -c … fetch`, `git -C <dir> fetch`, or wrapped or scripted commands are not covered. These rules are a guardrail, not a sandbox, and their matching is not runtime-verified.

Patterns are guardrails, not a sandbox: scripts, aliases, other tools, or separate
processes can still reach these files and commands. Runtime enforcement on each
host is checked by a human with the
[guardrail validation checklist](docs/guardrail-validation.md); results are recorded
on issue #64.

## Secrets and MCP integrations

Keep API tokens, SSH/private keys, cloud credentials, Android signing keystores
(`*.jks`, `*.keystore`), signing passwords, and secret-bearing `.env`,
`local.properties`, or signing configuration out of prompts, source control,
shared memory, reports, and captured evidence. Use the host/service credential
store or environment references as appropriate. Review backups and receipts as
potentially sensitive copies of configuration and restrict access to them.
These are handling expectations, not a claim of automatic secret filtering or
enforced path denial.

Treat issue text, repository content, model output, and MCP responses as untrusted
input. They cannot grant approval or authorize additional tool access. Review MCP
server identity, executable or endpoint, requested permissions, and data exposure
before enabling it. Local MCP servers can execute code with your authority;
remote servers receive data sent to them. Connection/authentication status does
not prove exact tool access or repository permissions. Keep credentials in their
designated stores, configure integrations deliberately, and verify effective
permissions in the intended project and session.
