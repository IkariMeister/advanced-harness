#!/usr/bin/env node
// Advanced Harness Codex role launcher (#45). Installed to $CODEX_HOME/advanced-harness/codex-role.mjs
// and run by Lead, one launch per role task, each under host permission. Each role runs as its own `codex exec` process
// with the settings from $CODEX_HOME/harness-<role>.config.toml.
//
// The security settings are re-applied with -c on every launch and resume: `codex exec resume` takes
// no -p/-s, and a resumed thread otherwise falls back to the base config (#45 spike, 2026-11-02).
// Self-contained on purpose: the installed copy must not depend on the harness checkout.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Comment line marking the one role (External) that may use the MCP servers selected at install. Codex ignores comments. */
export const mcpMarker = /^# advanced-harness: mcp=allowed\r?$/m;

/** Keys re-applied on every invocation. developer_instructions stays in the thread history on resume. */
export const securityKeys = ['sandbox_mode', 'approval_policy', 'sandbox_workspace_write.network_access', 'sandbox_workspace_write.writable_roots', 'model', 'model_reasoning_effort'];

/**
 * Reads the harness-generated profile subset: `[table]` headers and single-line `key = value` entries.
 * Values are kept as raw TOML so they can be passed to `-c key=value` unchanged.
 */
export function parseProfile(text) {
  const values = new Map();
  let table = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^\[([A-Za-z0-9_.-]+)\]$/.exec(line);
    if (header) { table = header[1]; continue; }
    const entry = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!entry) throw new Error(`Unsupported line in role profile: ${line.slice(0, 60)}`);
    values.set(table ? `${table}.${entry[1]}` : entry[1], entry[2]);
  }
  return values;
}

const tomlKey = name => /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);

/** The managed `writable_roots = []` baseline every installed profile must carry. buildRoleInvocation and main() both check it. */
function checkWritableRootsBaseline(profile, role) {
  if (!profile.has('sandbox_workspace_write.writable_roots')) throw new Error(`Role profile for ${role} lacks sandbox_workspace_write.writable_roots; reinstall the harness.`);
  if (profile.get('sandbox_workspace_write.writable_roots') !== '[]') throw new Error(`Role profile for ${role} has an incompatible writable_roots baseline; reinstall the harness.`);
}

/** Builds the codex argument list for one role launch or resume. Pure, for tests. */
export function buildRoleInvocation({ role, profileText, mcpServers, mcpAllowed, mcpSelected = [], resumeId, task, schemaPath, resultPath, workspaceRoot }) {
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(role) || role === 'lead') throw new Error(`Not a launchable role: ${role}`);
  if (!task || !task.trim()) throw new Error('A task is required.');
  // Codex reads a lone "-" prompt from stdin, which the launcher closes: it would run with no task.
  if (task.trim() === '-') throw new Error('The task cannot be "-".');
  const profile = parseProfile(profileText);
  checkWritableRootsBaseline(profile, role);
  const overrides = [];
  for (const key of securityKeys) {
    if (!profile.has(key)) throw new Error(`Role profile for ${role} lacks ${key}; reinstall the harness.`);
    let value = profile.get(key);
    if (key === 'sandbox_workspace_write.writable_roots') {
      if (role === 'implementer') {
        if (!isAbsolute(workspaceRoot ?? '')) throw new Error('Implementer requires a validated absolute workspace root.');
        value = `[${JSON.stringify(workspaceRoot)}]`;
      } else value = '[]';
    }
    overrides.push('-c', `${key}=${value}`);
  }
  // Fail closed: every MCP server the effective config knows about is switched off, except the servers
  // selected at install for the role that owns MCP. Selected servers stay disabled in the base config, so
  // this is the only place they are turned on; their disabled_tools still apply.
  for (const name of mcpServers) overrides.push('-c', `mcp_servers.${tomlKey(name)}.enabled=${mcpAllowed && mcpSelected.includes(name)}`);
  const output = ['--json', '--output-schema', schemaPath, '-o', resultPath];
  // Codex plugins are off for every child (#209). A plugin-provided MCP server has no [mcp_servers.<name>] table, so
  // the -c override for it would create a partial table that Codex rejects at config load.
  // "--" ends the options: a task starting with "-" is text, never a Codex flag that could widen the sandbox.
  return resumeId
    ? ['exec', 'resume', '--disable', 'plugins', ...overrides, ...output, '--', resumeId, task]
    : ['-p', `harness-${role}`, '--disable', 'plugins', 'exec', ...overrides, ...output, '--', task];
}

/**
 * The failure text that means the launch was refused by the host or sandbox: "Operation not permitted" or the EPERM token.
 * It is a classification only: the launcher names it as possible, never as confirmed.
 */
export function isHostPermissionFailure(text) {
  return /Operation not permitted|\bEPERM\b/.test(String(text ?? ''));
}

/** Sandbox marker names Codex sets inside a sandbox. Their values are only reported, never trusted. */
export const sandboxMarkerNames = ['CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED'];

/** One marker value for the note: whitespace and control characters become single spaces, then at most 128 characters (code points) are kept. */
const cleanMarkerValue = value => Array.from(String(value).replace(/[\s\p{Cc}]+/gu, ' ').trim()).slice(0, 128).join('');

/**
 * The note for a host-permission failure when a sandbox marker is set (non-empty). Each value is cleaned by cleanMarkerValue; a value
 * that is set but blank after cleaning is shown as `(blank)`, so the note never shows an empty `NAME=`. It names the markers and says
 * they are unverified for this Codex version. It never blocks, never causes a failure, and has no effect on success.
 */
export function sandboxMarkerNote(env = {}) {
  const seen = sandboxMarkerNames.filter(name => env[name]);
  if (seen.length === 0) return '';
  const shown = seen.map(name => `${name}=${cleanMarkerValue(env[name]) || '(blank)'}`);
  return ` Sandbox marker observed: ${shown.join(', ')} (unverified for this Codex version; it does not confirm the cause).`;
}

/** The host-permission hint shared by the listing and run phases. `sandboxNote` comes from sandboxMarkerNote. */
const permissionHint = (sandboxNote = '') => `The launcher MAY be running inside a sandbox that cannot give the role its permissions, so host permission for this launch may be unavailable here. Rerun with host permission, or from an environment that offers it.${sandboxNote}`;

/** Drops the final period(s) so a hint can follow Codex's text in one sentence. */
const withoutFinalPeriod = text => String(text).replace(/\.+\s*$/, '');

/**
 * Discovery call for a role's MCP servers, run with Codex plugins disabled so only servers defined in config.toml are listed.
 * `run(args)` executes Codex and returns its stdout. Throws, naming the role and Codex's stderr, when the listing fails, so no
 * role starts with an unknown MCP set. A missing Codex binary (ENOENT) and a host-permission failure (EPERM-shaped) get their own
 * messages; every other failure keeps the original message. `codex` is the binary named in the ENOENT message; `sandboxNote` is
 * sandboxMarkerNote(env) for a host-permission failure.
 */
export function listMcpServers(role, run, { codex = 'codex', sandboxNote = '' } = {}) {
  let stdout;
  try { stdout = run(['-p', `harness-${role}`, '--disable', 'plugins', 'mcp', 'list', '--json']); }
  catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`The Codex CLI was not found (ENOENT; binary: ${codex}); no role was launched. Set CODEX_BIN to the Codex executable and rerun.`);
    const message = error instanceof Error ? error.message : String(error);
    const stderr = String(error?.stderr ?? '').trim();
    const reason = stderr || message;
    const failureText = `${stderr}\n${message}`;
    if (error?.code === 'EPERM' || isHostPermissionFailure(failureText)) {
      throw new Error(`Codex could not list the MCP servers for role ${role}; no role was launched. Codex said: ${withoutFinalPeriod(reason)}. ${permissionHint(sandboxNote)}`);
    }
    throw new Error(`Codex could not list the MCP servers for role ${role}; no role was launched. Codex said: ${reason}`);
  }
  let listed;
  try { listed = JSON.parse(stdout); }
  catch { throw new Error(`Codex listed the MCP servers for role ${role} in an unreadable format; no role was launched.`); }
  if (!Array.isArray(listed)) throw new Error(`Codex listed the MCP servers for role ${role} in an unexpected format; no role was launched.`);
  return listed.map(server => String(server.name));
}

/** The MCP servers selected at install. Throws when unreadable, so External never starts with a guessed set. */
export function readSelectedMcpServers(home) {
  const path = join(home, '.advanced-harness-state.json');
  let selected;
  try { selected = JSON.parse(readFileSync(path, 'utf8')).selectedMcpServers; }
  catch { throw new Error(`Cannot read the selected MCP servers from ${path}. No role was launched; rerun harness:update.`); }
  if (!Array.isArray(selected) || selected.some(name => typeof name !== 'string')) throw new Error(`Malformed selectedMcpServers in ${path}. No role was launched; rerun harness:update.`);
  return selected;
}

export const threadIdPattern = /^[A-Za-z0-9-]{1,128}$/;
const rolePattern = /^[a-z][a-z0-9_-]{0,63}$/;

/** Path equality for this platform, used for every alias and identity comparison: Windows paths compare case-insensitively. */
const samePath = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;

/**
 * Thread-to-role bindings this launcher records; a resume must name a thread the same role started.
 * One file per thread, named by the thread ID and holding the role: each launch creates only its own
 * file, so concurrent launches never overwrite each other's bindings.
 */
export const threadBindingsPath = home => join(home, 'advanced-harness', 'role-threads');

/**
 * The temp name recordThread writes before it hard-links a binding: `.tmp-<pid>-<16 hex>`. readThreadBindings ignores an entry
 * with this name (in flight, or left by an interrupted launch). Any other dot entry is still an unexpected entry and fails closed.
 */
export const threadTempPattern = /^\.tmp-\d+-[0-9a-f]{16}$/;

/** A new temp name for recordThread. It matches threadTempPattern by construction. */
export function threadTempName() {
  return `.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
}

/**
 * The one reader for a thread binding file, shared with uninstall. It accepts only the two formats recordThread writes:
 * a plain role name for a non-Implementer thread (never `lead`), or the exact four-key Implementer object whose Git
 * identity passes validateGitIdentity. JSON-quoted role names, `{role: ...}` objects for other roles, and anything
 * else return undefined.
 */
export function parseThreadBinding(contents) {
  if (typeof contents !== 'string') return undefined;
  const text = contents.trim();
  if (rolePattern.test(text)) return text === 'lead' ? undefined : text;
  let value;
  try { value = JSON.parse(text); } catch { return undefined; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  if (value.role !== 'implementer' || Object.keys(value).sort().join(',') !== 'commonDir,gitDir,role,worktree') return undefined;
  return validateGitIdentity({ top: value.worktree, gitDir: value.gitDir, commonDir: value.commonDir }) ? value : undefined;
}

/** All recorded bindings. Throws on anything unexpected, so no role launches on top of unknown state. */
export function readThreadBindings(dir) {
  if (!existsSync(dir)) return {};
  const malformed = detail => new Error(`Malformed role thread bindings in ${dir}: ${detail}. No role was launched; fix or remove that entry.`);
  if (!statSync(dir).isDirectory()) throw malformed('not a directory');
  const bindings = Object.create(null);
  for (const name of readdirSync(dir)) {
    // A recordThread temp file (in flight, or left by an interrupted launch) is not a binding and never stops a launch.
    // It is not stat'ed or read, so it cannot fail here if it vanishes mid-scan.
    if (threadTempPattern.test(name)) continue;
    const path = join(dir, name);
    let info;
    try { info = statSync(path); } catch { throw malformed(`unreadable entry ${name}`); }
    if (!threadIdPattern.test(name) || !info.isFile()) throw malformed(`unexpected entry ${name}`);
    let contents;
    try { contents = readFileSync(path, 'utf8'); } catch { throw malformed(`unreadable entry ${name}`); }
    const binding = parseThreadBinding(contents);
    if (binding === undefined) throw malformed(`${name} does not name a role binding`);
    bindings[name] = binding;
  }
  return bindings;
}

/** Resuming runs with the selected role's permissions while keeping the thread's history, so the thread must be that role's. */
export function assertResumable(bindings, threadId, role) {
  if (!threadIdPattern.test(threadId)) throw new Error(`Invalid thread ID "${threadId}".`);
  const owner = Object.prototype.hasOwnProperty.call(bindings, threadId) ? bindings[threadId] : undefined;
  if (owner === undefined || owner === null) throw new Error(`Unknown thread ${threadId}: only threads started by the role launcher can be resumed.`);
  const ownerRole = typeof owner === 'object' ? owner.role : owner;
  if (ownerRole !== role) throw new Error(`Thread ${threadId} belongs to ${ownerRole}; it cannot be resumed as ${role}.`);
}

/**
 * Creates this thread's binding file. The full contents go to a uniquely named temp file in the same directory, which is
 * then hard-linked to the binding name: the binding appears complete or not at all, and an existing binding is never replaced.
 * The temp name matches threadTempPattern, which readThreadBindings ignores, so a leftover temp file is never read as a binding.
 */
export function recordThread(dir, threadId, role, identity) {
  if (!threadIdPattern.test(threadId)) throw new Error(`Invalid thread ID "${threadId}".`);
  if (role === 'implementer' && !validateGitIdentity(identity)) {
    throw new Error('Cannot record Implementer thread without complete Git worktree identity.');
  }
  mkdirSync(dir, { recursive: true });
  const contents = role === 'implementer'
    ? `${JSON.stringify({ role, worktree: identity.top, gitDir: identity.gitDir, commonDir: identity.commonDir })}\n`
    : `${role}\n`;
  const target = join(dir, threadId);
  const temp = join(dir, threadTempName());
  try {
    writeFileSync(temp, contents, { flag: 'wx', mode: 0o600 });
    try { linkSync(temp, target); }
    catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      checkExistingBinding(target, threadId, role, identity);
    }
  } finally {
    // The temp name is removed on every path. Cleanup is best effort: a failure here never replaces the result or hides an
    // earlier error, and a leftover file matches threadTempPattern, so launches ignore it. force tolerates a file never created.
    try { rmSync(temp, { force: true }); }
    catch { /* best effort; see above */ }
  }
}

/** An existing binding is accepted only if it is this thread's, names the same role, and for Implementer, the same worktree. */
function checkExistingBinding(target, threadId, role, identity) {
  let contents;
  try { contents = readFileSync(target, 'utf8'); }
  catch { throw new Error(`Thread ${threadId} already has a binding file that cannot be read.`); }
  const owner = parseThreadBinding(contents);
  if (owner === undefined) throw new Error(`Thread ${threadId} already has a binding file that does not name a role binding.`);
  const ownerRole = typeof owner === 'string' ? owner : owner.role;
  if (ownerRole !== role) throw new Error(`Thread ${threadId} is already bound to ${ownerRole}.`);
  if (role === 'implementer' && (typeof owner === 'string' || !samePath(owner.worktree, identity.top) || !samePath(owner.gitDir, identity.gitDir) || !samePath(owner.commonDir, identity.commonDir))) {
    throw new Error(`Thread ${threadId} is already bound to a different Implementer worktree.`);
  }
}

/** Codex's stderr as one line, bounded to its last 4 KB (cut on a character boundary), for a failed run's report. */
export function boundedStderrTail(text) {
  const bytes = Buffer.from(String(text ?? '').replace(/\s+/g, ' ').trim(), 'utf8');
  let start = Math.max(0, bytes.length - 4096);
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString('utf8');
}

/**
 * Turns a finished child run into Lead's report and the launcher exit code. A new thread that cannot be
 * recorded is reported, never thrown: the child has already done its work, so its thread ID, exit status
 * and result are kept and the outcome needs a human decision rather than a blind retry.
 * With no parseable status report and a non-zero exit, the bounded stderr tail becomes the details. The host-permission hint follows
 * that tail only when all of these hold: the run is new (resumeId === undefined), it exited non-zero, no role session started (no
 * thread.started id in this run's stdout, startedId === undefined), and the tail is a host-permission failure. sandboxNote is
 * sandboxMarkerNote(env). A resumed run, or a run that started a session, keeps its tail unchanged. A host-permission failure with
 * no session started records no thread.
 */
export function reportRun({ role, resumeId, bindingsPath, stdout, exitCode, resultText, stderrTail, identity, sandboxNote = '' }) {
  const startedId = (stdout ?? '').split(/\r?\n/).map(line => { try { return JSON.parse(line); } catch { return undefined; } })
    .find(event => event?.type === 'thread.started')?.thread_id;
  let result;
  try { result = JSON.parse(resultText ?? ''); }
  catch {
    const tail = stderrTail ?? '';
    let details = exitCode !== 0 ? tail : '';
    if (resumeId === undefined && exitCode !== 0 && startedId === undefined && isHostPermissionFailure(tail)) details = `${withoutFinalPeriod(tail)}. ${permissionHint(sandboxNote)}`;
    result = { status: 'Needs your decision', summary: 'The role ended without a parseable status report.', details };
  }
  const threadId = startedId ?? resumeId;
  if (resumeId === undefined && typeof startedId === 'string' && threadIdPattern.test(startedId)) {
    try { recordThread(bindingsPath, startedId, role, identity); }
    catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        code: 2,
        report: {
          role, threadId, exitCode, status: 'Needs your decision',
          summary: `The ${role} run finished (exit ${exitCode}) but thread ${startedId} could not be recorded, so it cannot be resumed: ${reason}`,
          details: 'Do not repeat the task blindly: the role may already have changed files or acted. Review roleResult and the working tree, then decide how to continue.',
          roleResult: result,
        },
      };
    }
  }
  return { code: exitCode ?? 1, report: { role, threadId, exitCode, ...result } };
}

/** CODEX_BIN, else the newest Codex Desktop bundled CLI on Windows, else `codex` on PATH. */
export function findCodexBinary(env = process.env) {
  if (env.CODEX_BIN) return env.CODEX_BIN;
  if (process.platform === 'win32') {
    const bin = join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'OpenAI', 'Codex', 'bin');
    if (existsSync(bin)) {
      const candidates = readdirSync(bin).map(dir => join(bin, dir, 'codex.exe')).filter(path => existsSync(path));
      candidates.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
      if (candidates[0]) return candidates[0];
    }
  }
  return 'codex';
}

function parseArgs(argv) {
  const [role, ...rest] = argv;
  const options = { role };
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index], value = rest[index + 1];
    if (!['--task', '--cd', '--resume'].includes(flag) || value === undefined || options[flag]) throw new Error(`Unknown, duplicate, or incomplete option: ${flag ?? ''}`);
    options[flag] = value;
  }
  return options;
}

/**
 * The Codex and Git calls main() makes: `list` for the MCP discovery (returns stdout, throws on failure), `exec` for the role run
 * (returns the spawnSync-shaped result) and `git` for the Implementer worktree identity (returns stdout, throws on failure).
 * Production uses defaultCodexRunner; tests pass a stub so no Codex or Git binary is spawned.
 */
export const defaultCodexRunner = {
  list: (codex, args, { cwd, env }) => execFileSync(codex, args, { cwd, env, encoding: 'utf8', windowsHide: true }),
  exec: (codex, args, { cwd, env }) => spawnSync(codex, args, { cwd, env, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }),
  git: (gitBinary, args, { cwd, env }) => execFileSync(gitBinary, args, { cwd, env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000, maxBuffer: 64 * 1024 }),
};

/**
 * The Implementer worktree identity from one `git rev-parse --show-toplevel --absolute-git-dir --git-common-dir` call.
 * The linked check compares the Git directory with the common directory: they differ only in a linked worktree.
 */
function gitIdentity(cwd, env, runner) {
  let stdout;
  try { stdout = runner.git(findGitBinary(), ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'], { cwd, env: cleanGitEnvironment(env) }); }
  catch (error) {
    const captured = boundedStderrTail(error?.stderr ?? '');
    const reason = captured || (error instanceof Error ? error.message : String(error));
    throw new Error(`Implementer Git worktree check failed; no child was launched. Git said: ${reason}`);
  }
  const lines = String(stdout).split(/\r?\n/);
  if (lines.length !== 4 || lines[3] !== '' || lines.slice(0, 3).some(line => line === '')) {
    throw new Error('Implementer Git worktree check returned an unexpected answer; no child was launched.');
  }
  const normalize = path => {
    const absolute = isAbsolute(path) ? path : resolve(cwd, path);
    let actual;
    try { actual = realpathSync(absolute); }
    catch { throw new Error(`Implementer Git worktree check failed: Git reported ${absolute}, which cannot be resolved; no child was launched.`); }
    // On win32 the identity paths are lowercased so the recorded values are stable. Comparisons always go through samePath.
    return process.platform === 'win32' ? actual.toLowerCase() : actual;
  };
  const identity = { top: normalize(lines[0]), gitDir: normalize(lines[1]), commonDir: normalize(lines[2]) };
  if (samePath(identity.gitDir, identity.commonDir)) throw new Error('Implementer requires a linked Git worktree; no child was launched.');
  return identity;
}

/** The git binary name only: tests inject a runner rather than overriding the binary through the environment. */
function findGitBinary() {
  return process.platform === 'win32' ? 'git.exe' : 'git';
}

function cleanGitEnvironment(env) {
  const cleaned = { ...env };
  for (const key of Object.keys(cleaned)) {
    if (/^GIT_/i.test(key)) delete cleaned[key];
  }
  return cleaned;
}

export function main(argv = process.argv.slice(2), env = process.env, runner = defaultCodexRunner) {
  const options = parseArgs(argv);
  const home = env.CODEX_HOME || join(homedir(), '.codex');
  const profilePath = join(home, `harness-${options.role}.config.toml`);
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(options.role ?? '') || options.role === 'lead' || !existsSync(profilePath)) {
    throw new Error(`Unknown role "${options.role}". Expected an installed harness role profile in ${home}.`);
  }
  const bindingsPath = threadBindingsPath(home);
  // Checked before anything runs: malformed bindings, or an unknown or other-role thread, never start a child.
  const bindings = readThreadBindings(bindingsPath);
  const profileText = readFileSync(profilePath, 'utf8');
  const profile = parseProfile(profileText);
  checkWritableRootsBaseline(profile, options.role);
  const mcpAllowed = mcpMarker.test(profileText);
  const codex = findCodexBinary(env);
  const cwd = options['--cd'] ?? process.cwd();
  if (options.role === 'implementer' && (!options['--cd'] || !isAbsolute(options['--cd']))) {
    throw new Error('Implementer requires an explicit absolute --cd linked worktree root; no child was launched.');
  }
  // Any --cd must name an existing directory, so a typo or a file is reported clearly instead of as a realpath failure.
  if (options['--cd'] !== undefined) {
    let stats;
    try { stats = statSync(options['--cd']); }
    catch { throw new Error(`--cd ${options['--cd']} does not exist; no child was launched.`); }
    if (!stats.isDirectory()) throw new Error(`--cd ${options['--cd']} is not a directory; no child was launched.`);
  }
  const canonicalCwd = realpathSync(cwd);
  if (options.role === 'implementer' && !samePath(canonicalCwd, resolve(options['--cd']))) {
    throw new Error('Implementer --cd must be the canonical linked worktree path, not a path alias; no child was launched.');
  }
  let identity;
  if (options.role === 'implementer') {
    const found = gitIdentity(canonicalCwd, env, runner);
    if (!samePath(found.top, canonicalCwd)) throw new Error('Implementer --cd must be exactly the canonical linked worktree root; no child was launched.');
    identity = found;
  }
  if (options['--resume'] !== undefined) {
    assertResumable(bindings, options['--resume'], options.role);
    if (options.role === 'implementer') {
      const binding = bindings[options['--resume']];
      if (typeof binding !== 'object' || !binding || !samePath(binding.worktree, identity.top) || !samePath(binding.gitDir, identity.gitDir) || !samePath(binding.commonDir, identity.commonDir)) {
        throw new Error(`Implementer thread ${options['--resume']} is legacy or belongs to a different worktree; no child was launched.`);
      }
    }
  }
  if (options.role === 'implementer' && !validateGitIdentity(identity)) {
    throw new Error('Implementer Git worktree identity is incomplete; no child was launched.');
  }
  const mcpSelected = mcpAllowed ? readSelectedMcpServers(home) : [];
  // A failed listing aborts the launch rather than starting a role with unknown MCP servers enabled.
  // The sandbox marker note is reported only on a host-permission failure; it is computed once and never changes a launch.
  const sandboxNote = sandboxMarkerNote(env);
  const mcpServers = listMcpServers(options.role, args => runner.list(codex, args, { cwd: canonicalCwd, env }), { codex, sandboxNote });
  const outputDir = join(tmpdir(), 'advanced-harness-codex');
  mkdirSync(outputDir, { recursive: true });
  const resultPath = join(outputDir, `${options.role}-${Date.now()}.json`);
  const args = buildRoleInvocation({
    role: options.role, profileText, mcpServers, mcpAllowed, mcpSelected, resumeId: options['--resume'], task: options['--task'],
    schemaPath: join(home, 'advanced-harness', 'role-status.schema.json'), resultPath, workspaceRoot: options.role === 'implementer' ? canonicalCwd : undefined,
  });
  const run = runner.exec(codex, args, { cwd: canonicalCwd, env });
  // Codex's stderr is written back to the terminal after the run; its bounded tail goes into the report for a failed run.
  // spawnSync returns a spawn or buffer failure (ENOBUFS, E2BIG, ...) in run.error instead of throwing: it is written to
  // the terminal and kept in the tail too, so the failure is not silently dropped.
  const stderr = run.stderr ?? '';
  const spawnError = run.error ? run.error.message : '';
  if (stderr) process.stderr.write(stderr);
  if (spawnError) process.stderr.write(`${spawnError}\n`);
  let resultText;
  try { resultText = readFileSync(resultPath, 'utf8'); } catch { resultText = undefined; }
  const { code, report } = reportRun({ role: options.role, resumeId: options['--resume'], bindingsPath, stdout: run.stdout, exitCode: run.status, resultText, stderrTail: boundedStderrTail([stderr, spawnError].filter(Boolean).join('\n')), identity, sandboxNote });
  console.log(JSON.stringify(report, null, 2));
  return code;
}

/** A complete Git worktree identity: three absolute, non-empty paths, and a linked worktree (Git directory differs from the common directory). */
export function validateGitIdentity(identity) {
  if (!identity || !['top', 'gitDir', 'commonDir'].every(key => typeof identity[key] === 'string' && identity[key].length > 0 && isAbsolute(identity[key]))) return false;
  return !samePath(identity.gitDir, identity.commonDir);
}

/**
 * Whether this module is the script Node was asked to run. import.meta.url has symlinks resolved and argv[1]
 * does not, so comparing them directly makes a launcher under a linked ~/.codex do nothing and exit 0.
 */
export function isEntryPoint(scriptPath, moduleUrl = import.meta.url) {
  if (!scriptPath) return false;
  let resolved = scriptPath;
  try { resolved = realpathSync(scriptPath); } catch { /* compared as given */ }
  return moduleUrl === pathToFileURL(resolved).href;
}

if (isEntryPoint(process.argv[1])) {
  try { process.exitCode = main(); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 2; }
}
