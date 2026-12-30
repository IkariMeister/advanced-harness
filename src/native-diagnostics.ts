import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { discoverConfigurations, modelReference, nativeRoles, type ConfigSource, type NativeRole } from './native-installer.ts';
import { loadRoleDefinitions } from './role-definitions.ts';
import { preflightClaudePermissions, type ClaudePermissionPreflightReport } from './claude-permission-preflight.ts';
import { diagnoseProcedureSkills, type ProcedureSkillCheck } from './procedure-skill-diagnostics.ts';

type Row = Record<string, unknown>;
export type Snapshot = { agents: Row[]; models: Row[]; providers: Row[] };
export type Check = { role: string; issues: string[]; model?: string };
export type Report = { checks: Check[]; ok: boolean };
export type RuntimeOptions = { directory: string; executable?: string; server?: string; timeoutMs?: number };
export type Query = (path: string) => Promise<unknown>;
const object = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
/** Only controlled, credential-free messages may be shown by the CLIs. */
export class DiagnosticError extends Error {}

export function runtimeModelReference(value: unknown): string | undefined {
  if (object(value) && typeof value.id === 'string') return modelReference({ ...value, model: value.id });
  return modelReference(value);
}

export function expectedAgents(sources: readonly ConfigSource[]): Record<string, Row> {
  const agents: Record<string, Row> = {};
  for (const source of sources) if (object(source.value.agents)) {
    for (const role of nativeRoles) {
      const entry = source.value.agents[role];
      if (object(entry)) agents[role] = { ...agents[role], ...entry };
    }
  }
  return agents;
}

/** Catalog checks only: never makes model requests or claims entitlement validation. */
export function assessRuntime(snapshot: Snapshot, expected: Record<string, Row>): Report {
  const checks = nativeRoles.map(role => {
    const issues: string[] = [];
    const entry = expected[role];
    const agent = snapshot.agents.find(row => row.id === role);
    if (!entry) issues.push('No inline definition in the inspected configuration scope. Check the install target/project.');
    if (entry?.disabled === true) issues.push('Configuration marks this role disabled; review it explicitly before reinstalling.');
    if (!agent) issues.push('Not discovered by this server/location. Check scope, overrides, and stale service configuration.');
    else {
      if (agent.hidden === true) issues.push('Hidden from agent selection/subagent discovery.');
      if (agent.mode !== (role === 'lead' ? 'primary' : 'subagent')) issues.push(`Unexpected mode: ${String(agent.mode)}.`);
    }
    const desired = modelReference(entry?.model);
    if (entry && !desired) issues.push('Inspected configuration has no valid explicit model assignment.');
    const actual = runtimeModelReference(agent?.model);
    if (agent && !actual) issues.push('No explicit runtime model assignment; inheritance is not a verified assignment.');
    if (agent && desired && actual !== desired) issues.push(`Runtime model differs from configuration (${desired}); check overrides or stale service state.`);
    if (actual) {
      const [base, variant] = actual.split('#');
      const slash = base!.indexOf('/');
      const providerID = base!.slice(0, slash);
      const id = base!.slice(slash + 1);
      const provider = snapshot.providers.find(row => row.id === providerID);
      if (!provider || provider.activation === 'disabled') issues.push(`Provider ${providerID} is not active. Connect/enable it in OpenCode.`);
      const model = snapshot.models.find(row => row.providerID === providerID && row.id === id);
      if (!model || model.enabled !== true) issues.push(`Model ${base} is absent or disabled in the runtime catalog. Check /models; no substitution was made.`);
      else if (variant && (!Array.isArray(model.variants) || !model.variants.some(row => object(row) && row.id === variant))) issues.push(`Variant ${variant} is absent from the model catalog. Choose a supported variant explicitly.`);
    }
    return { role, issues, ...(actual ? { model: actual } : {}) };
  });
  return { checks, ok: checks.every(check => check.issues.length === 0) };
}

function samePath(left: string, right: string): boolean {
  const normalize = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
  return normalize(left) === normalize(right);
}

export function decodeRows(response: unknown, directory: string, kind: keyof Snapshot): Row[] {
  if (!object(response) || !object(response.location) || typeof response.location.directory !== 'string' || !samePath(response.location.directory, directory) || !Array.isArray(response.data)) throw new DiagnosticError(`Unexpected ${kind} API response or location; verification is inconclusive. Check the connected server/project.`);
  const rows = response.data;
  if (!rows.every(row => object(row) && typeof row.id === 'string' && (kind !== 'agents' || (typeof row.mode === 'string' && typeof row.hidden === 'boolean')) && (kind !== 'models' || (typeof row.providerID === 'string' && typeof row.enabled === 'boolean' && Array.isArray(row.variants))) && (kind !== 'providers' || typeof row.activation === 'string'))) throw new DiagnosticError(`Unsupported ${kind} API shape; verification is inconclusive. Check OpenCode V2 compatibility.`);
  return rows;
}

export const DEFAULT_CLI_TIMEOUT_MS = 15000;
export const MAX_CLI_TIMEOUT_MS = 2147483647;

export function parseCliTimeoutMs(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_CLI_TIMEOUT_MS ? parsed : undefined;
}

export function effectiveTimeoutMs(timeoutMs?: number): number {
  return typeof timeoutMs === 'number' && Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_CLI_TIMEOUT_MS
    ? timeoutMs
    : DEFAULT_CLI_TIMEOUT_MS;
}

function normalizeExecutablePath(value: string): string {
  const expanded = (value.startsWith('~/') || value.startsWith('~\\'))
    ? join(homedir(), ...value.slice(2).split(/[\\/]+/).filter(Boolean))
    : value;
  const baseDir = process.env.INIT_CWD || process.cwd();
  return (expanded.includes('/') || expanded.includes('\\')) ? resolve(baseDir, expanded) : expanded;
}

export function findOpenCode(explicit?: string): string {
  if (explicit) return normalizeExecutablePath(explicit);
  if (process.env.OPENCODE_BIN) return normalizeExecutablePath(process.env.OPENCODE_BIN);
  // Desktop installs do not always put their bundled CLI on PATH.
  const desktop = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', '@opencodedesktop', 'resources', 'opencode-cli.exe');
  return process.platform === 'win32' && existsSync(desktop) ? desktop : 'opencode';
}

const SUPPRESSED_SUFFIX = 'Raw output suppressed to protect credentials.';

function executableLabel(executable: string): string {
  // Split on both POSIX and Windows separators; accepted residual risk: the
  // filename itself could still reflect user-supplied text.
  const segments = executable.split(/[\\/]+/).filter(Boolean);
  return segments[segments.length - 1] || executable;
}

export function classifyCliQueryError(error: unknown, executable: string, timeoutMs: number): DiagnosticError {
  const label = executableLabel(executable);
  if (error instanceof SyntaxError) {
    return new DiagnosticError(`OpenCode API check returned non-JSON output. Verify OpenCode V2 CLI compatibility (opencode api get) and server connection (--server). ${SUPPRESSED_SUFFIX}`);
  }
  const err = object(error) ? error : {};
  if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return new DiagnosticError(`OpenCode API check output exceeded the buffer limit. Check service status and server connection (--server). ${SUPPRESSED_SUFFIX}`);
  }
  if (err.code === 'ETIMEDOUT' || err.killed === true) {
    return new DiagnosticError(`OpenCode API check timed out after ${timeoutMs}ms. Check service status and server connection (--server). ${SUPPRESSED_SUFFIX}`);
  }
  if (err.code === 'ENOENT') {
    return new DiagnosticError(`OpenCode CLI executable was not found ("${label}"). Check PATH, OPENCODE_BIN, or --opencode. ${SUPPRESSED_SUFFIX}`);
  }
  if (
    err.code === 'EACCES'
    || err.code === 'EPERM'
    || err.code === 'EISDIR'
    || err.code === 'ENOEXEC'
    || err.code === 'UNKNOWN'
    || err.code === 'EINVAL'
    || err.code === 'EFTYPE'
    || (/\.(?:jsonc?)$/i.test(executable) && typeof err.code === 'string')
  ) {
    return new DiagnosticError(`OpenCode CLI path is not an executable binary ("${label}"). Pass the opencode CLI binary to --opencode, not a config file. ${SUPPRESSED_SUFFIX}`);
  }
  if (typeof err.code === 'number') {
    return new DiagnosticError(`OpenCode API check exited with status ${err.code}. Verify OpenCode V2 CLI compatibility (opencode api get), service status, and server connection (--server). ${SUPPRESSED_SUFFIX}`);
  }
  return new DiagnosticError(`OpenCode API check failed or timed out. Check CLI path (--opencode), service status, and server connection. ${SUPPRESSED_SUFFIX}`);
}

export function cliQuery(options: RuntimeOptions): Query {
  const executable = findOpenCode(options.executable);
  const timeoutMs = effectiveTimeoutMs(options.timeoutMs);
  return async path => {
    const args = ['api', ...(options.server ? ['--server', options.server] : []), 'get', `${path}?location[directory]=${encodeURIComponent(resolve(options.directory))}`];
    try {
      const { stdout } = await promisify(execFile)(executable, args, { cwd: options.directory, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
      return JSON.parse(stdout) as unknown;
    } catch (error) {
      // Never echo CLI stderr/stdout: plugin/config errors can contain secrets.
      throw classifyCliQueryError(error, executable, timeoutMs);
    }
  };
}

export async function verifyRuntime(options: RuntimeOptions, expected: Record<string, Row>, query: Query = cliQuery(options), pause: () => Promise<unknown> = () => setTimeout(1000)): Promise<Report> {
  let report: Report | undefined;
  // These APIs return snapshots that can precede initial plugin settlement.
  // Reuse the same service, rather than restarting a private service per query.
  for (let attempt = 0; attempt < 4; attempt++) {
    const agents = decodeRows(await query('/api/agent'), options.directory, 'agents');
    const [models, providers] = await Promise.all([
      query('/api/model').then(value => decodeRows(value, options.directory, 'models')),
      query('/api/provider').then(value => decodeRows(value, options.directory, 'providers')),
    ]);
    report = assessRuntime({ agents, models, providers }, expected);
    if (report.ok) return report;
    if (attempt < 3) await pause();
  }
  return report!;
}

export function printReport(report: Report): void {
  for (const check of report.checks) {
    console.log(`${check.issues.length ? 'FAIL' : 'PASS'} ${check.role}${check.model ? `: ${check.model}` : ''}`);
    for (const issue of check.issues) console.log(`  ${issue}`);
  }
  console.log(report.ok ? 'Verified: all eight agents are visible with their assigned modes and catalog models/variants.' : 'Not ready: resolve the failures above, then rerun harness:doctor.');
  console.log('Catalog presence is NOT proof of account entitlement or successful inference. No paid model requests were sent.');
  console.log('Select Lead (not "Harness") in a NEW session; only Lead is primary. Existing session agent/model selections are unchanged.');
  console.log('If the UI disagrees with this server, check its project/server connection. Restarting the shared service may interrupt work; do it deliberately, not automatically.');
}

import { hostPermissionMatrix, claudeSoloPermissionRow, formatHostPermissionRow, type HostPermissionRow } from './host-permission-capabilities.ts';

import { CLAUDE_SOLO_DISCLOSURES, HOST_CAPABILITIES, HOST_MODEL_PRESETS, describeModelSupport, getHostAdapter, type HostId, type HostRolePreset } from './host-registry.ts';

/** The solo profile has no child roles, so its report carries no role presets (F3). */
const NO_ROLE_PRESETS = {} as Record<NativeRole, HostRolePreset>;

export interface HostDiagnosticReport {
  permissionCapabilities: HostPermissionRow;
  host: HostId;
  displayName: string;
  ok: boolean;
  installed: boolean;
  issues: string[];
  /** Non-blocking findings, printed separately from issues; they never change ok. */
  warnings?: string[];
  notes: string[];
  disclosures: readonly string[];
  /** The installed profile for Claude Code (#281). Solo reports carry solo disclosures, the solo row, and no role presets (F3). */
  profile?: 'solo' | '8-role' | undefined;
  rolePresets: Record<NativeRole, HostRolePreset>;
  opencodeReport?: Report;
  sourcePolicy?: ClaudePermissionPreflightReport;
  procedureSkills?: ProcedureSkillCheck;
}

export async function diagnoseHost(
  host: HostId,
  options: { project?: string; executable?: string; server?: string; globalDirectory?: string; agentsDirectory?: string; home?: string; scope?: 'global' | 'project' }
): Promise<HostDiagnosticReport> {
  const cap = HOST_CAPABILITIES[host];
  const presets = HOST_MODEL_PRESETS[host];
  const home = options.home ?? homedir();
  const project = options.project ? resolve(options.project) : undefined;
  const issues: string[] = [];
  const notes: string[] = [];
  const procedureSkills = diagnoseProcedureSkills({ host, ...(project ? { project } : {}), home, ...(options.globalDirectory ? { globalDirectory: options.globalDirectory } : {}), ...(options.scope ? { scope: options.scope } : {}) });
  issues.push(...procedureSkills.issues);
  let sourcePolicy: ClaudePermissionPreflightReport | undefined = host === 'claude-code'
    ? preflightClaudePermissions(loadRoleDefinitions(options.agentsDirectory ?? fileURLToPath(new URL('../agents/', import.meta.url))))
    : undefined;

  let installed = false;
  if (host === 'opencode') {
    const globalDir = options.globalDirectory ?? resolve(join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode'));
    const sources = expectedAgents(discoverConfigurations(options.scope === 'global' ? undefined : project, options.scope === 'project' ? undefined : globalDir));
    installed = Object.keys(sources).length > 0;
    if (!installed) {
      notes.push('OpenCode configuration not found in inspected project or global directory.');
    }
    const adapter = getHostAdapter(host);
    if (adapter?.doctor) {
      const res = await adapter.doctor({ project, ...(options.scope ? { scope: options.scope } : {}) });
      issues.push(...res.issues);
      notes.push(...res.notes);
        return { host, displayName: cap.displayName, ok: res.ok && procedureSkills.issues.length === 0 && sourcePolicy?.status !== 'blocked', installed, issues, notes, disclosures: cap.disclosures, permissionCapabilities: hostPermissionMatrix[host], rolePresets: presets, procedureSkills, ...(sourcePolicy ? { sourcePolicy } : {}) };
    }
    return {
      host,
      displayName: cap.displayName,
      ok: issues.length === 0,
      installed,
      issues,
      notes,
      disclosures: cap.disclosures,
      permissionCapabilities: hostPermissionMatrix[host],
      rolePresets: presets,
      procedureSkills,
      ...(sourcePolicy ? { sourcePolicy } : {}),
    };
  }

  // Non-OpenCode hosts
  if (project) {
    installed = cap.configLocations.project.some(rel => existsSync(join(project, rel)));
  }
  if (!installed && options.scope !== 'project') {
    installed = cap.configLocations.global.some(rel => existsSync(rel.replace(/^(?:~|\$HOME)(?=[/\\]|$)/, home)));
  }

  if (!installed) {
    notes.push(`${cap.displayName} configuration files not detected in this scope.`);
    notes.push(`Target configuration locations: ${cap.configLocations.project.join(', ')}`);
  } else {
    notes.push(`${cap.displayName} configuration footprint detected.`);
  }

  if (cap.isolationModel === 'not-deployed') notes.push(`Native role isolation is not deployed; planned host integration is tracked separately.`);
  else notes.push(`Subagent isolation model: ${cap.isolationModel}`);
  if (cap.permissionModel === 'not-deployed') notes.push(`Native permission enforcement is not deployed; workflow artifacts do not establish permissions.`);
  else notes.push(`Permission enforcement model: ${cap.permissionModel}`);
    notes.push(`gh pr merge guard disclosure: ${cap.ghPrMergeGuard}`);

  const adapter = getHostAdapter(host);
  if (adapter?.doctor) {
    const res = await adapter.doctor({ project, home, globalDirectory: options.globalDirectory, ...(options.scope ? { scope: options.scope } : {}) });
    issues.push(...res.issues);
    notes.push(...res.notes);
    const warnings = res.warnings ?? [];
    // Solo (#281, F3) has no child roles: its report uses the solo disclosures and row, no role presets, and no 8-role source-policy findings.
    const solo = res.profile === 'solo';
    if (solo) sourcePolicy = undefined;
    if (sourcePolicy) notes.push('Source-policy findings are static OpenCode-to-Claude translation notes, separate from the installed configuration footprint; the compiler applies fail-closed mappings and runtime enforcement is unverified.');
    return {
      host,
      displayName: cap.displayName,
      ok: res.ok && procedureSkills.issues.length === 0,
      installed,
      issues,
      ...(warnings.length ? { warnings } : {}),
      notes,
      disclosures: solo ? CLAUDE_SOLO_DISCLOSURES : cap.disclosures,
      permissionCapabilities: solo ? claudeSoloPermissionRow : hostPermissionMatrix[host],
      rolePresets: solo ? NO_ROLE_PRESETS : presets,
      procedureSkills,
      ...(res.profile ? { profile: res.profile } : {}),
      ...(sourcePolicy ? { sourcePolicy } : {}),
    };
  }

  return {
    host,
    displayName: cap.displayName,
    ok: issues.length === 0 && sourcePolicy?.status !== 'blocked',
    installed,
    issues,
    notes,
    disclosures: cap.disclosures,
    permissionCapabilities: hostPermissionMatrix[host],
    rolePresets: presets,
    procedureSkills,
    ...(sourcePolicy ? { sourcePolicy } : {}),
  };
}

export function printHostDiagnosticReport(report: HostDiagnosticReport): void {
  console.log(`\n=== Host Diagnostics: ${report.displayName} [${report.host}] ===`);
  console.log(`Status: ${report.ok ? 'HEALTHY' : 'NEEDS ATTENTION'} (Installed: ${report.installed ? 'Yes' : 'Not detected'})`);
  if (report.notes.length) {
    console.log('Notes:');
    for (const note of report.notes) console.log(`  • ${note}`);
  }
  if (report.issues.length) {
    console.log('Issues:');
    for (const issue of report.issues) console.log(`  FAIL: ${issue}`);
  }
  if (report.warnings?.length) {
    console.log('Warnings (non-blocking):');
    for (const warning of report.warnings) console.log(`  WARN: ${warning}`);
  }
  if (report.procedureSkills) {
    console.log(`Procedure skills: ${report.procedureSkills.status} (static validation only)`);
    for (const note of report.procedureSkills.notes) console.log(`  ℹ ${note}`);
    console.log('Procedure skill intended-role guidance is advisory only; doctor does not enforce role discovery or grant permissions.');
  }
  if (report.sourcePolicy) {
    console.log(`Source-policy compatibility: ${report.sourcePolicy.status.toUpperCase()} (runtime verified: no; separate from installation footprint)`);
    for (const finding of report.sourcePolicy.findings) {
      console.log(`  ${finding.code} [${finding.status}] ${finding.role} rules ${finding.ruleIndexes.map(index => index + 1).join(',')} (zero-based ${finding.ruleIndexes.join(',')}): ${finding.message}`);
      for (const url of finding.referenceUrls) console.log(`    Reference: ${url}`);
    }
  }
  for (const line of formatHostPermissionRow(report.permissionCapabilities)) console.log(line);
  if (report.profile === 'solo') {
    console.log('Model Selection & Discovery:');
    console.log('  Solo profile: one session model; there is no per-role model selection.');
    console.log('Fixed Role / Model Presets: none (solo profile has no child roles).');
  } else {
    console.log('Model Selection & Discovery:');
    for (const line of describeModelSupport(report.host)) console.log(`  ${line}`);
    console.log('Fixed Role / Model Presets:');
    for (const role of nativeRoles) {
      const p = report.rolePresets[role];
      if (!p) continue;
      const details = [
        p.model ? `model: ${p.model}` : '',
        p.variant ? `variant: ${p.variant}` : '',
        p.reasoningTier ? `reasoning: ${p.reasoningTier}` : '',
        p.tier ? `tier: ${p.tier}` : '',
        p.notes ? `(${p.notes})` : '',
      ].filter(Boolean).join(', ');
      console.log(`  [${role}]: ${details}`);
    }
  }
  console.log('Capability & Enforcement Disclosures:');
  for (const disc of report.disclosures) console.log(`  ℹ ${disc}`);
}
