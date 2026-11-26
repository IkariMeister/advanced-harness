import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { contextData, contextPath, readContext } from './project-context.ts';
import { isAbsoluteOnAnyPlatform, resolveLocationSettings, validateLocations, validateLocationShape, validatePathsSettings, type LocationResolution, type SharedLocations } from './shared-locations.ts';

// Leaf module: project profile validation and location resolution. It must not import installer modules (ADR-012 D1).

export const checkNames = ['build', 'lint', 'unit', 'roborazzi', 'runtime', 'e2e'] as const;
export type CheckName = typeof checkNames[number];
export type ProjectCheck = { status: 'configured'; command: string } | { status: 'unconfigured' };
/** Extra required project gates (for example Spotless or Detekt); they never replace lint. */
export type AdditionalCheck = { name: string; command: string };
export const additionalCheckName = /^[a-z][a-z0-9-]{0,31}$/;
export type ProjectProfile = {
  version: 1;
  /** Present only when a location is absolute: it records which repository those paths were saved for. */
  projectRoot?: string;
  baseBranch: string;
  shell: 'powershell' | 'bash' | 'cmd';
  checks: Record<CheckName, ProjectCheck>;
  additionalChecks?: AdditionalCheck[];
  device: { preference: 'physical-first' | 'emulator' | 'ask'; serial?: string };
  worktreeDirectory: string;
  memoryPath: string;
  /** Optional project-wide minimum rigor; absence preserves existing workflow behavior. */
  minimumRigor?: 'minimal' | 'standard' | 'strict';
};
export const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}
export function validBranch(value: string): boolean {
  return !!value && value !== '@' && !/\s|[\x00-\x1f\x7f~^:?*\[\\]|\.\.|@\{|\/\/|^[-/]|\/$|\.$|\.lock(?:\/|$)|(?:^|\/)\./.test(value);
}

export function validateProfile(value: unknown, home = homedir()): ProjectProfile {
  if (!object(value) || !onlyKeys(value, ['version', 'projectRoot', 'baseBranch', 'shell', 'checks', 'additionalChecks', 'device', 'worktreeDirectory', 'memoryPath', 'minimumRigor']) || value.version !== 1 || (value.projectRoot !== undefined && (typeof value.projectRoot !== 'string' || !isAbsoluteOnAnyPlatform(value.projectRoot))) || (value.minimumRigor !== undefined && (typeof value.minimumRigor !== 'string' || !['minimal', 'standard', 'strict'].includes(value.minimumRigor))) || typeof value.baseBranch !== 'string' || !validBranch(value.baseBranch) || !['powershell', 'bash', 'cmd'].includes(String(value.shell)) || !object(value.checks) || !onlyKeys(value.checks, checkNames) || !object(value.device) || !onlyKeys(value.device, ['preference', 'serial']) || !['physical-first', 'emulator', 'ask'].includes(String(value.device.preference))) throw new Error('Invalid or unsupported project profile metadata; unknown fields are not silently discarded.');
  for (const name of checkNames) {
    const check = value.checks[name];
    if (!object(check) || !onlyKeys(check, ['status', 'command']) || !['configured', 'unconfigured'].includes(String(check.status))) throw new Error(`Invalid ${name} check configuration.`);
    if (check.status === 'configured' && (typeof check.command !== 'string' || !check.command.trim() || /[\r\n\0]/.test(check.command))) throw new Error(`Invalid ${name} command; use a single shell command line.`);
    if (check.status === 'unconfigured' && Object.hasOwn(check, 'command')) throw new Error(`Unconfigured ${name} cannot contain a command.`);
  }
  if (Object.hasOwn(value, 'additionalChecks')) {
    if (!Array.isArray(value.additionalChecks) || value.additionalChecks.length === 0) throw new Error('Additional checks must be a non-empty list; omit the field when there are none.');
    const seen = new Set<string>();
    for (const check of value.additionalChecks as unknown[]) {
      if (!object(check) || !onlyKeys(check, ['name', 'command']) || typeof check.name !== 'string' || !additionalCheckName.test(check.name) || (checkNames as readonly string[]).includes(check.name) || seen.has(check.name)) throw new Error('Invalid additional check name; use a unique lowercase name that is not a standard check.');
      seen.add(check.name);
      if (typeof check.command !== 'string' || !check.command.trim() || /[\r\n\0]/.test(check.command)) throw new Error(`Invalid ${check.name} command; use a single shell command line.`);
    }
  }
  if (value.device.serial !== undefined && (typeof value.device.serial !== 'string' || !/^[\w.:-]+$/.test(value.device.serial))) throw new Error('Invalid device serial.');
  if (typeof value.projectRoot === 'string') validateLocations(value.projectRoot, value, home);
  else validateLocationShape(value, home);
  return value as ProjectProfile;
}

export function linkedContextSelection(agents: string | undefined): string | undefined {
  return /Read `([^`\r\n]+)` for Advanced Harness project settings/.exec(agents ?? '')?.[1];
}

export type LocatedContext = { target: string; original: string | undefined; linked: boolean };

/** Settings live in AGENTS.md or the context file it links to. */
export function locateProjectContext(root: string): LocatedContext {
  const agentsPath = join(root, 'AGENTS.md');
  const agents = readContext(agentsPath);
  const linked = linkedContextSelection(agents);
  if (!linked) return { target: agentsPath, original: agents, linked: false };
  const target = contextPath(root, linked);
  return { target, original: readContext(target), linked: true };
}

export type LocalProjectContextResult =
  | { status: 'ok'; profile: ProjectProfile; contextRel: string; located: LocatedContext }
  | { status: 'missing'; reason: string; located: LocatedContext };

/** Reads and parses the project context for a local repository root. */
export function readLocalProjectContext(root: string, home = homedir()): LocalProjectContextResult {
  const located = locateProjectContext(root);
  const contextRel = relative(resolve(root), located.target).replaceAll('\\', '/');
  const data = contextData(located.original, 'project');
  if (data === undefined) {
    return { status: 'missing', reason: `no project settings in ${contextRel}`, located };
  }
  const profile = validateProfile(data, home);
  return { status: 'ok', profile, contextRel, located };
}

export function recordedLocations(root: string, original: string | undefined, home = homedir()): SharedLocations | undefined {
  const data = contextData(original, 'paths');
  return data === undefined ? undefined : validatePathsSettings(resolve(root), data, home);
}

/** Reads this checkout's context and applies the one resolution order. Malformed settings are reported, not thrown. */
export function resolveProjectLocations(root: string, home = homedir()): LocationResolution {
  try {
    const local = readLocalProjectContext(root, home);
    const project = local.status === 'ok' ? local.profile : undefined;
    const paths = recordedLocations(root, local.located.original, home);
    return resolveLocationSettings(root, { project, paths }, home);
  } catch (error) {
    return { status: 'invalid', reason: (error as Error).message };
  }
}
