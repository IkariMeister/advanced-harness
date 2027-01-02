import type { HostId } from './host-registry.ts';

export const permissionBoundaryStatuses = ['enforced', 'advisory', 'unsupported', 'unverified'] as const;
export type PermissionBoundaryStatus = typeof permissionBoundaryStatuses[number];
export const permissionCapabilities = {
  approvalTransition: 'Read-only before approval, write/execute after approval for the same role',
  localRemoteIsolation: 'Isolation of local Git from external/remote writes',
  roleCommands: 'Command execution scoped per role (Reviewer/QA re-run path)',
  roleExposure: 'Skills and MCP tool exposure scoped per role',
  modelRouting: 'Per-role model routing',
} as const;
export type PermissionCapability = keyof typeof permissionCapabilities;
export type PermissionEvidence =
  | { readonly kind: 'documentation' | 'regression-test'; readonly source: string }
  | { readonly kind: 'live-run'; readonly source: string; readonly runner: string };
export interface PermissionBoundary {
  readonly status: PermissionBoundaryStatus;
  readonly scope: string;
  readonly evidence: readonly PermissionEvidence[];
}
export interface HostPermissionRow {
  readonly host: HostId;
  readonly capabilities: Readonly<Record<PermissionCapability, PermissionBoundary>>;
}
const doc = (source: string): PermissionEvidence => ({ kind: 'documentation', source });
const regression = (source: string): PermissionEvidence => ({ kind: 'regression-test', source });

const cursorBoundary: PermissionBoundary = {
  status: 'unsupported',
  scope: 'Native roles and permission boundaries are not deployed; compilation-only artifacts do not provide enforcement (#46).',
  evidence: [doc('README.md#scope'), regression('test/multi-host-foundation.test.ts')],
};

/** Evidence about the deployed harness mapping, not an inference from a local config or a catalog.
 * Native policy normalization stays in capability-policy.ts; these statuses do not grant permissions.
 * No current row establishes runtime enforcement of an entire boundary.
 */
export const hostPermissionMatrix: Readonly<Record<HostId, HostPermissionRow>> = {
  opencode: {
    host: 'opencode',
    capabilities: {
      approvalTransition: {
        status: 'unverified',
        scope: 'Separate Researcher/Implementer roles remain the baseline; the same-role approval transition has no recorded enforcement evidence. Issue #301 notes plugin hooks are unverified live and keeps the plan-approval gate conversational. The OpenCode probe design is in the approval-transition note; no live run is recorded.',
        evidence: [doc('docs/adr/0002-consolidate-agent-responsibilities.md'), doc('docs/opencode-native-workflow.md'), doc('docs/plan-approval-guard-investigation.md'), doc('docs/opencode-engineer-approval-transition.md')],
      },
      localRemoteIsolation: {
        status: 'advisory',
        scope: 'Role command patterns express ownership but are not a sandbox against scripts, aliases, indirect network access or same-user processes.',
        evidence: [doc('SECURITY.md'), doc('README.md#tool-and-integration-ownership')],
      },
      roleCommands: {
        status: 'unverified',
        scope: 'Native allow/ask/deny policies compile per role (including Operator allow + ordered ASK guards for the installed node preflight command, ADR-014); static policy tests do not demonstrate all command routes or Reviewer/QA runtime re-runs.',
        evidence: [doc('docs/opencode-native-workflow.md'), regression('test/role-definitions.test.ts'), doc('docs/adr/0014-self-contained-installed-preflight-runtime.md')],
      },
      roleExposure: {
        status: 'advisory',
        scope: 'MCP rules and OpenCode skill.load allow rules are compiled per role, but SKILL.md intendedRoles remains advisory discovery guidance and runtime enforcement across skills and MCP tools is not established; the combined exposure boundary is not enforced.',
        evidence: [doc('skills/README.md'), regression('test/procedure-skills.test.ts'), regression('test/native-agents.test.ts')],
      },
      modelRouting: {
        status: 'unverified',
        scope: 'Explicit model/variant selection and runtime catalog comparisons exist; fixture tests and catalog presence do not prove a role used that model.',
        evidence: [doc('README.md#agents-and-fixed-per-host-model-presets'), regression('test/opencode-model-catalog.test.ts'), regression('test/native-diagnostics.test.ts')],
      },
    },
  },
  'claude-code': {
    host: 'claude-code',
    capabilities: {
      approvalTransition: {
        status: 'unverified',
        scope: 'Read-only and write roles compile separately; no same-role approval transition is verified. Keep the split required by ADR-002. Issue #301 documents PreToolUse hook metadata and bypass limits; keep the plan-approval gate conversational.',
        evidence: [doc('docs/adr/0002-consolidate-agent-responsibilities.md'), regression('test/claude-code-compiler.test.ts'), doc('docs/plan-approval-guard-investigation.md')],
      },
      localRemoteIsolation: {
        status: 'advisory',
        scope: 'Operator has whole-tool Bash for local Git bootstrap (ADR-005, #200); its git push/pull/clone and gh denies are instruction-only and its Bash calls (including the installed preflight command, ADR-014) use Claude default prompts without adding preflight allow rules. Project settings deny destructive Git and git fetch --upload-pack/-u for every role. A settings hook filtering on agent type blocked a probe agent named probe-operator but not probe-external under claude -p (Claude Code 2.1.352, agent-executed), but it is string-matched, bypassable, fail-open by default and unverified for the harness Operator, so this cell stays advisory. Not a sandbox.',
        evidence: [doc('docs/adr/0005-claude-code-operator-bash.md'), regression('test/claude-code-compiler.test.ts'), doc('README.md#agents-and-fixed-per-host-model-presets'), doc('docs/adr/0014-self-contained-installed-preflight-runtime.md'), { kind: 'live-run', source: 'docs/claude-code-operator-remote-git-enforcement.md', runner: 'External agent on Claude Code 2.1.352, authorized by IkariMeister, probe date 2026-12-19; agent-executed headless claude -p probes, not a human interactive run' }],
      },
      roleCommands: {
        status: 'unsupported',
        scope: 'Per-role Bash patterns cannot be expressed; Operator and External receive whole-tool prompted Bash. Implementer, Reviewer and QA have no Bash; Reviewer/QA cannot re-run shell checks; request an authorized command-running context through Lead.',
        evidence: [regression('test/claude-code-compiler.test.ts'), doc('docs/adr/0002-consolidate-agent-responsibilities.md')],
      },
      roleExposure: {
        status: 'advisory',
        scope: 'Tools use allowlists. MCP tools are supported for External only through MCP server prefixes the human selects at install (`mcp__<server>__*` in External tools; `mcp__*` denied for every other role, Lead included), with typed read-only allow rules. Wildcard matching and the `mcp__*` deny are unverified at runtime, and MCP service aliases (jira, github, figma, stitch) have no verified Claude identity (#279). OpenCode skill.load per-role scoping has no verified Claude per-skill binding (unmapped; procedure skills follow Claude Code defaults, unverified), and procedure-skill intended-role guidance does not enforce discovery.',
        evidence: [doc('docs/adr/0013-claude-code-external-mcp-exposure.md'), regression('test/claude-permission-preflight.test.ts'), regression('test/claude-code-compiler.test.ts'), doc('skills/README.md')],
      },
      modelRouting: {
        status: 'unverified',
        scope: 'Explicit per-role aliases or model IDs are syntax-checked; runtime model assignment and availability are not verified (BH-043 #70).',
        evidence: [doc('README.md#agents-and-fixed-per-host-model-presets'), regression('test/claude-code-compiler.test.ts')],
      },
    },
  },
  antigravity: {
    host: 'antigravity',
    capabilities: {
      approvalTransition: {
        status: 'advisory',
        scope: 'Declarative subagents (.agents/agents/*.md) and Lead rules express role tool boundaries, but runtime discovery and allowlist enforcement are unverified and no independently verified same-role approval boundary is established. Issue #301 notes PreToolUse is reported to fail open (unverified) and file-tool payloads remain unverified; keep the plan-approval gate conversational pending a separate follow-up Antigravity live probe (aligned with ADR-017 Stage 1). Issue #354 defines the live-run probe procedure and decision gate in docs/engineer-pilot-antigravity.md, pending attributed human execution.',
        evidence: [doc('README.md#agents-and-fixed-per-host-model-presets'), regression('test/antigravity-compiler.test.ts'), doc('docs/plan-approval-guard-investigation.md'), doc('docs/engineer-pilot-antigravity.md')],
      },
      localRemoteIsolation: {
        status: 'advisory',
        scope: 'Local/external ownership is instructional. PreToolUse hooks guard destructive Git, gh pr merge, and sensitive signing/credential paths (on file tools) with no per-command preflight allowlist (ADR-014); project/global PreToolUse hooks are reported to fail open on hook error/timeout/invalid JSON, and direct-tool hooks are not isolation against indirect scripts or other processes.',
        evidence: [doc('SECURITY.md'), regression('test/antigravity-compiler.test.ts'), doc('docs/adr/0014-self-contained-installed-preflight-runtime.md')],
      },
      roleCommands: {
        status: 'advisory',
        scope: 'Declarative subagent frontmatter grants run_command to external, reviewer, and qa while omitting write_file/edit_file (operator and implementer retain write_file/edit_file); run_command can still modify files and is not a write boundary, and emitted allowlists are not runtime-verified.',
        evidence: [regression('test/antigravity-compiler.test.ts'), doc('docs/installation.md')],
      },
      roleExposure: {
        status: 'advisory',
        scope: 'Declarative subagent tools allowlists (built-in tools only; no frontmatter MCP allowlist), MCP ownership, and procedure-skill intended-role discovery are configured without live runtime enforcement evidence.',
        evidence: [doc('skills/README.md'), regression('test/antigravity-compiler.test.ts')],
      },
      modelRouting: {
        status: 'unsupported',
        scope: 'Runtime tiers and desired-model labels are available; exact per-role model binding is unsupported (BH-043 #70).',
        evidence: [doc('docs/configuration.md#4-antigravity-desired-model-preferences'), regression('test/antigravity-model-preferences.test.ts')],
      },
    },
  },
  codex: {
    host: 'codex',
    capabilities: {
      approvalTransition: {
        status: 'unverified',
        scope: 'Role-process profiles separate read-only and write roles; a same-role transition and complete isolation are not runtime-verified. Shared-sandbox subagents are not equivalent. Issue #301 notes CLI PreToolUse hooks are unverified live and keeps the plan-approval gate conversational.',
        evidence: [doc('docs/installation.md'), regression('test/codex-role-processes.test.ts'), doc('docs/plan-approval-guard-investigation.md')],
      },
      localRemoteIsolation: {
        status: 'unverified',
        scope: 'Operator and External run with danger-full-access, so the sandbox does not restrict their writes or network; Operator\'s remote-Git and gh denies are instruction-only, the installed preflight command runs without a preflight-specific guard in role-process mode (ADR-014), and enforcement of the managed rules for those roles is unverified. Profiles configure network/MCP differences and command rules; these do not establish complete local/remote isolation across shell and tool routes.',
        evidence: [doc('SECURITY.md'), regression('test/codex-role-processes.test.ts'), doc('docs/adr/0014-self-contained-installed-preflight-runtime.md')],
      },
      roleCommands: {
        status: 'unverified',
        scope: 'Per-process sandbox settings are tested statically; role launches under host permission and Reviewer/QA re-runs remain unverified. Researcher and Planner inspect through Codex\'s shell under the read-only sandbox, with read commands limited by their notes to Lead\'s launch working directory (`--cd` when passed); the command boundary is instruction-level, not enforced. Reviewer and QA read files and run task-named check commands through Codex\'s shell under the same read-only sandbox, with instruction-level command limits. A launcher MCP override failed during startup (#200).',
        evidence: [regression('test/codex-role-processes.test.ts'), { kind: 'live-run', source: 'https://github.com/IkariMeister/advanced-harness/issues/200#issuecomment-6716047378', runner: 'Codex agent, authorized by IkariMeister on 2026-11-08; agent-executed diagnostics, not a human interactive run' }],
      },
      roleExposure: {
        status: 'advisory',
        scope: 'MCP selections are launcher-controlled, and child role processes run with Codex plugins disabled so plugin-provided servers are not selectable (#209), but runtime isolation is unverified; workflow skills are shared and procedure-skill deployment is not implemented (#45).',
        evidence: [doc('skills/README.md'), regression('test/codex-role-processes.test.ts')],
      },
      modelRouting: {
        status: 'unverified',
        scope: 'Each child requires a model and effort, re-applied on resume; successful role inference using those settings is not established (BH-043 #70).',
        evidence: [regression('test/codex-role-processes.test.ts'), regression('test/codex-model-catalog.test.ts'), doc('README.md#agents-and-fixed-per-host-model-presets')],
      },
    },
  },
  cursor: {
    host: 'cursor',
    capabilities: {
      approvalTransition: cursorBoundary,
      localRemoteIsolation: cursorBoundary,
      roleCommands: cursorBoundary,
      roleExposure: cursorBoundary,
      modelRouting: cursorBoundary,
    },
  },
};

/** A profile row for one host (#281, ADR-0021). Kept apart from the per-host matrix so host iteration is unchanged. */
export interface ProfilePermissionRow extends HostPermissionRow { readonly profile: 'solo' }

/**
 * Claude Code solo profile (#281, ADR-0021 D1): one session agent, so there are no child-role boundaries to record.
 * Recorded evidence only; the statuses do not grant permissions and do not claim parity with the 8-role profile.
 */
export const claudeSoloPermissionRow: ProfilePermissionRow = {
  host: 'claude-code',
  profile: 'solo',
  capabilities: {
    approvalTransition: {
      status: 'unverified',
      scope: 'One session agent: there is no separate same-role approval boundary. Approval gates are conversational instructions only.',
      evidence: [doc('docs/installation.md'), regression('test/solo-profile.test.ts')],
    },
    localRemoteIsolation: {
      status: 'advisory',
      scope: 'Project settings deny gh pr merge, destructive Git, and sensitive credential paths for the session. Remote Git push, pull, and clone and gh routes other than the merge are instruction only; bundled short force flags (for example git push -uf) and gh api merge routes are not matched.',
      evidence: [doc('SECURITY.md'), regression('test/solo-profile.test.ts')],
    },
    roleCommands: {
      status: 'unsupported',
      scope: 'No child roles: there is no per-role command scoping and no independent Reviewer or QA re-run.',
      evidence: [doc('docs/adr/0021-installation-profiles-and-solo-profile.md')],
    },
    roleExposure: {
      status: 'unsupported',
      scope: 'No child-role tool lists and no MCP selection (External is absent). Procedure-skill role names are instruction only.',
      evidence: [doc('docs/adr/0021-installation-profiles-and-solo-profile.md')],
    },
    modelRouting: {
      status: 'unsupported',
      scope: 'One session model; there is no per-role model routing.',
      evidence: [doc('docs/adr/0021-installation-profiles-and-solo-profile.md')],
    },
  },
};

/** Pure presentation: preserves recorded statuses even when installation/catalog checks pass. */
export function formatHostPermissionRow(row: HostPermissionRow | ProfilePermissionRow): string[] {
  const profile = (row as Partial<ProfilePermissionRow>).profile;
  const label = profile ? `${row.host} ${profile}` : row.host;
  const anchor = profile ? `${row.host}-${profile}-profile` : row.host;
  const lines = [
    'Host permission capability matrix [' + label + '] (recorded evidence; not a live enforcement check)',
    'Reference: docs/host-permission-capabilities.md#' + anchor,
    'Installation health, configured permissions and catalog presence do not upgrade these statuses.',
  ];
  for (const [key, label] of Object.entries(permissionCapabilities)) {
    const cell = row.capabilities[key as PermissionCapability];
    lines.push('  ' + label + ': ' + cell.status, '    ' + cell.scope);
    for (const evidence of cell.evidence) {
      lines.push('    Evidence (' + evidence.kind + '): ' + evidence.source + (evidence.kind === 'live-run' ? '; runner: ' + evidence.runner : ''));
    }
  }
  return lines;
}
