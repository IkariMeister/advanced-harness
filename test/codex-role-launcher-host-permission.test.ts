import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexRolePolicies, compileCodexRoleProfile } from '../src/codex-role-processes.ts';
import { loadRoleDefinitions } from '../src/role-definitions.ts';
import { isHostPermissionFailure, listMcpServers, main, reportRun, sandboxMarkerNote } from '../src/codex-role-launcher.mjs';
import type { CodexRunResult } from '../src/codex-role-launcher.mjs';

// Host-permission classification (#340): a Codex refusal in an environment without host permission is named as possible, never as
// confirmed. Every launch here goes through main() with an explicit env and a stub runner, so no Codex or Git binary is started and
// no ambient CODEX_SANDBOX value leaks in. The paths are built with join, so the cases run on Windows as well.

const definitions = loadRoleDefinitions(fileURLToPath(new URL('../agents/', import.meta.url)));
const policies = codexRolePolicies(definitions);

const reason = 'failed to initialize in-process app-server client: Operation not permitted (os error 1)';
const hint = 'The launcher MAY be running inside a sandbox that cannot give the role its permissions, so host permission for this launch may be unavailable here. Rerun with host permission, or from an environment that offers it.';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codex-role-host-permission-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'codex-home');
  mkdirSync(home);
  writeFileSync(join(home, 'harness-researcher.config.toml'), compileCodexRoleProfile('researcher', policies.researcher, 'gpt-example', 'high', 'Research.'));
  const project = join(root, 'project');
  mkdirSync(project);
  const calls = { list: [] as string[][], exec: [] as string[][] };
  const stubRunner = (list: () => string, exec: CodexRunResult = { status: 0, stdout: '', stderr: '' }) => ({
    list(_codex: string, args: string[]) { calls.list.push(args); return list(); },
    exec(_codex: string, args: string[]) { calls.exec.push(args); return exec; },
    git(): string { throw new Error('git is not used by a researcher launch'); },
  });
  const argv = ['researcher', '--cd', project, '--task', 'Read the issue'];
  const threadBindings = join(home, 'advanced-harness', 'role-threads');
  return { home, calls, stubRunner, argv, threadBindings };
}

test('a missing Codex binary is reported by name, and no role starts (#340)', t => {
  const { home, calls, stubRunner, argv } = fixture(t);
  const missing = Object.assign(new Error('spawnSync /opt/codex ENOENT'), { code: 'ENOENT', errno: -2, syscall: 'spawnSync /opt/codex', path: '/opt/codex' });
  assert.throws(
    () => main(argv, { CODEX_HOME: home, CODEX_BIN: '/opt/codex' }, stubRunner(() => { throw missing; })),
    { message: 'The Codex CLI was not found (ENOENT; binary: /opt/codex); no role was launched. Set CODEX_BIN to the Codex executable and rerun.' },
  );
  assert.deepEqual(calls.exec, [], 'no role was launched');
  // Without CODEX_BIN the binary named is the one found on PATH.
  assert.throws(
    () => listMcpServers('researcher', () => { throw missing; }),
    { message: 'The Codex CLI was not found (ENOENT; binary: codex); no role was launched. Set CODEX_BIN to the Codex executable and rerun.' },
  );
});

test('a host-permission refusal from the listing is classified, keeps Codex reason, and starts no role (#340)', t => {
  const { home, calls, stubRunner, argv, threadBindings } = fixture(t);
  const refused = Object.assign(new Error('Command failed: codex mcp list --json'), { status: 1, stderr: `${reason}\n` });
  assert.throws(
    () => main(argv, { CODEX_HOME: home }, stubRunner(() => { throw refused; })),
    { message: `Codex could not list the MCP servers for role researcher; no role was launched. Codex said: ${reason}. ${hint}` },
  );
  assert.deepEqual(calls.exec, [], 'no role was launched');
  assert.equal(existsSync(threadBindings), false, 'no binding was written');
});

test('an EPERM error code alone classifies the listing failure, even when the text has no EPERM or Operation not permitted (#340)', () => {
  const eperm = Object.assign(new Error('spawn refused'), { code: 'EPERM', errno: -1 });
  assert.equal(isHostPermissionFailure('spawn refused'), false, 'the text alone is not a host-permission failure');
  assert.throws(
    () => listMcpServers('researcher', () => { throw eperm; }),
    { message: `Codex could not list the MCP servers for role researcher; no role was launched. Codex said: spawn refused. ${hint}` },
  );
});

test('the host-permission pattern matches Operation not permitted and bare EPERM, not os error 1 (#340)', () => {
  assert.equal(isHostPermissionFailure('Operation not permitted'), true);
  assert.equal(isHostPermissionFailure('spawnSync codex EPERM'), true, 'bare EPERM text');
  assert.equal(isHostPermissionFailure('failed (os error 1)'), false, 'os error 1 alone does not match');
  assert.equal(isHostPermissionFailure('failed (os error 10)'), false, 'os error 10 does not match');
  assert.equal(isHostPermissionFailure(null), false);
});

test('a run-phase tail with a started session keeps its details unchanged, with no hint (#340)', t => {
  const { home, calls, stubRunner, argv, threadBindings } = fixture(t);
  const logged: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  t.mock.method(process.stderr, 'write', () => true);
  const started = `${JSON.stringify({ type: 'thread.started', thread_id: 'thread-started-1' })}\n`;
  const exec: CodexRunResult = { status: 1, stdout: started, stderr: `${reason}\n` };
  const code = main(argv, { CODEX_HOME: home }, stubRunner(() => '[]', exec));
  assert.equal(code, 1);
  assert.equal(calls.exec.length, 1);
  const report = JSON.parse(logged.join('\n'));
  assert.equal(report.threadId, 'thread-started-1');
  assert.equal(report.details, reason, 'the plain tail, with no host-permission hint');
  assert.doesNotMatch(logged.join('\n'), /MAY be running/);
  assert.equal(existsSync(threadBindings), true, 'the started thread is recorded');
});

test('an EPERM-shaped spawn-error tail in the run phase adds the hint when no session started (#340)', t => {
  const { home, calls, stubRunner, argv, threadBindings } = fixture(t);
  const logged: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  t.mock.method(process.stderr, 'write', () => true);
  const exec: CodexRunResult = { status: null, stdout: '', stderr: '', error: new Error('spawnSync codex EPERM') };
  const code = main(argv, { CODEX_HOME: home }, stubRunner(() => '[]', exec));
  assert.equal(code, 1);
  assert.equal(calls.exec.length, 1);
  const report = JSON.parse(logged.join('\n'));
  assert.equal(report.status, 'Needs your decision');
  assert.equal(report.threadId, undefined, 'no session started, so no thread');
  assert.equal(report.details, `spawnSync codex EPERM. ${hint}`);
  assert.equal(existsSync(threadBindings), false, 'no binding was recorded');
});

test('a sandbox marker is named with the host-permission hint when the failure is EPERM-shaped (#340)', t => {
  const { home, calls, stubRunner, argv } = fixture(t);
  const refused = Object.assign(new Error('Command failed'), { stderr: reason });
  assert.throws(
    () => main(argv, { CODEX_HOME: home, CODEX_SANDBOX: 'seatbelt' }, stubRunner(() => { throw refused; })),
    { message: `Codex could not list the MCP servers for role researcher; no role was launched. Codex said: ${reason}. ${hint} Sandbox marker observed: CODEX_SANDBOX=seatbelt (unverified for this Codex version; it does not confirm the cause).` },
  );
  assert.deepEqual(calls.exec, [], 'the marker never starts or blocks anything by itself');
});

test('the sandbox marker note lists only set markers and is labelled unverified (#340)', () => {
  assert.equal(sandboxMarkerNote({}), '');
  assert.equal(sandboxMarkerNote({ CODEX_SANDBOX: '' }), '', 'an empty value is not set');
  assert.equal(sandboxMarkerNote({ CODEX_SANDBOX_NETWORK_DISABLED: '1' }), ' Sandbox marker observed: CODEX_SANDBOX_NETWORK_DISABLED=1 (unverified for this Codex version; it does not confirm the cause).');
  assert.equal(
    sandboxMarkerNote({ CODEX_SANDBOX: 'seatbelt', CODEX_SANDBOX_NETWORK_DISABLED: '1' }),
    ' Sandbox marker observed: CODEX_SANDBOX=seatbelt, CODEX_SANDBOX_NETWORK_DISABLED=1 (unverified for this Codex version; it does not confirm the cause).',
  );
});

test('a marker with a successful listing launches the role and adds no hint (#340)', t => {
  const { home, calls, stubRunner, argv } = fixture(t);
  const logged: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  const code = main(argv, { CODEX_HOME: home, CODEX_SANDBOX: 'seatbelt', CODEX_SANDBOX_NETWORK_DISABLED: '1' }, stubRunner(() => '[]'));
  assert.equal(code, 0);
  assert.equal(calls.list.length, 1, 'the listing ran');
  assert.equal(calls.exec.length, 1, 'the launch proceeds');
  assert.ok(calls.exec[0]?.includes('exec'), 'the launch is a Codex exec call');
  assert.doesNotMatch(logged.join('\n'), /MAY be running|Sandbox marker/, 'the marker has no effect on success');
});

test('an unrelated listing failure keeps its message byte for byte (#340)', t => {
  const { home, calls, stubRunner, argv } = fixture(t);
  const configError = Object.assign(new Error('Command failed: codex mcp list --json'), { stderr: '\nError loading config: invalid transport in `mcp_servers.codex_app`\n' });
  assert.throws(
    () => main(argv, { CODEX_HOME: home, CODEX_SANDBOX: 'seatbelt' }, stubRunner(() => { throw configError; })),
    { message: 'Codex could not list the MCP servers for role researcher; no role was launched. Codex said: Error loading config: invalid transport in `mcp_servers.codex_app`' },
  );
  assert.deepEqual(calls.exec, []);
  assert.equal(isHostPermissionFailure('Error loading config: invalid transport'), false);
});

test('an EPERM-shaped run-phase tail adds the hint to details, keeps Needs your decision, and records no thread (#340)', t => {
  const { home, calls, stubRunner, argv, threadBindings } = fixture(t);
  const logged: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  t.mock.method(process.stderr, 'write', () => true);
  const exec: CodexRunResult = { status: 1, stdout: '', stderr: `${reason}\n` };
  const code = main(argv, { CODEX_HOME: home, CODEX_SANDBOX_NETWORK_DISABLED: '1' }, stubRunner(() => '[]', exec));
  assert.equal(code, 1);
  assert.equal(calls.exec.length, 1);
  const report = JSON.parse(logged.join('\n'));
  assert.equal(report.status, 'Needs your decision');
  assert.equal(report.threadId, undefined, 'no thread.started event, so no thread');
  assert.equal(report.details, `${reason}. ${hint} Sandbox marker observed: CODEX_SANDBOX_NETWORK_DISABLED=1 (unverified for this Codex version; it does not confirm the cause).`);
  assert.equal(existsSync(threadBindings), false, 'no binding was recorded');
});

test('an unrelated run-phase tail keeps details unchanged, and an EPERM tail on a zero exit adds nothing (#340)', () => {
  const bindingsPath = join(tmpdir(), 'codex-role-host-permission-unused');
  const unrelated = reportRun({ role: 'researcher', bindingsPath, stdout: '', exitCode: 1, resultText: undefined, stderrTail: 'warning: something else' });
  assert.equal(unrelated.report.details, 'warning: something else');
  const successful = reportRun({ role: 'researcher', bindingsPath, stdout: '', exitCode: 0, resultText: undefined, stderrTail: reason });
  assert.equal(successful.report.details, '');
});

test('a resumed run with an EPERM-shaped tail and no started session keeps the plain tail, with no hint (#340)', () => {
  const bindingsPath = join(tmpdir(), 'codex-role-host-permission-unused');
  const resumed = reportRun({ role: 'researcher', resumeId: 'thread-old-1', bindingsPath, stdout: '', exitCode: 1, resultText: undefined, stderrTail: reason });
  assert.equal(resumed.report.details, reason, 'the plain tail, with no host-permission hint');
  assert.equal(resumed.report.threadId, 'thread-old-1', 'the resumed thread is still reported');
  assert.doesNotMatch(JSON.stringify(resumed.report), /MAY be running/);
});

test('the sandbox marker note collapses whitespace and control characters and truncates long values (#340)', () => {
  assert.equal(
    sandboxMarkerNote({ CODEX_SANDBOX: 'seatbelt\n  line2\t\x1b[0m end' }),
    ' Sandbox marker observed: CODEX_SANDBOX=seatbelt line2 [0m end (unverified for this Codex version; it does not confirm the cause).',
  );
  const long = 'x'.repeat(300);
  assert.equal(
    sandboxMarkerNote({ CODEX_SANDBOX: long }),
    ` Sandbox marker observed: CODEX_SANDBOX=${'x'.repeat(128)} (unverified for this Codex version; it does not confirm the cause).`,
  );
  assert.equal(
    sandboxMarkerNote({ CODEX_SANDBOX: '\n\t  \x07' }),
    ' Sandbox marker observed: CODEX_SANDBOX=(blank) (unverified for this Codex version; it does not confirm the cause).',
    'a value that is blank after cleaning is shown as (blank), never as an empty NAME=',
  );
});

test('a non-Error throw from the listing is classified like an Error with the same text (#340)', () => {
  assert.throws(
    () => listMcpServers('researcher', () => { throw 'Operation not permitted'; }),
    { message: `Codex could not list the MCP servers for role researcher; no role was launched. Codex said: Operation not permitted. ${hint}` },
  );
  assert.throws(
    () => listMcpServers('researcher', () => { throw 'plain refusal text'; }),
    { message: 'Codex could not list the MCP servers for role researcher; no role was launched. Codex said: plain refusal text' },
  );
});
