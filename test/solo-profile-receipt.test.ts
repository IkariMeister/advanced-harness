import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import test from 'node:test';
import { makeTempRoot } from './temp-directory.ts';
import { runInstallerFlow } from '../src/installer-flow.ts';
import { runUpdateFlow } from '../src/update-cli-flow.ts';
import { runUninstallFlow } from '../src/uninstall-cli-flow.ts';
import { diagnoseClaudeCode } from '../src/claude-code-adapter.ts';
import { claudeMarkers } from '../src/claude-code-compiler.ts';
import { discoverReceiptChain, profileOfReceipt, readReceiptForRestore, validateV2Receipt } from '../src/receipt-lineage.ts';

type Raw = Record<string, unknown>;

/** Relative path to content for every file under a directory (empty when the directory is absent). */
function snapshotTree(directory: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (current: string) => {
    if (!existsSync(current)) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.set(relative(directory, path).split(sep).join('/'), readFileSync(path, 'utf8'));
    }
  };
  walk(directory);
  return files;
}

/** Real installer and update flows for one Claude Code project. Every prompt takes its suggested value; "yes" confirms. */
function fixture(t: { after(fn: () => void): void }) {
  // The home is the fixture root, so no test reads or writes the developer's real ~/.claude (F2).
  const root = makeTempRoot('solo-profile-receipt-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  mkdirSync(project);
  const recovery = join(root, 'recovery');
  const settingsPath = join(project, '.claude', 'settings.json');
  const globalSettingsPath = join(root, '.claude', 'settings.json');
  const ask = async (question: string, suggested?: string) => (question.startsWith('Type yes') ? 'yes' : (suggested ?? ''));
  const deps = (errors: string[], output: string[] = []) => ({
    ask,
    output: (message: string) => { output.push(message); },
    error: (message: string) => { errors.push(message); },
    home: root,
    recoveryDirectory: recovery,
  });
  const install = (profile: 'solo' | '8-role') => runInstallerFlow({ scope: 'project', project, host: 'claude-code', profile }, deps([]));
  /** An install with the given profile option (omitted when undefined) that records its errors and output. */
  const installCapturing = (profile: 'solo' | '8-role' | undefined, errors: string[], output: string[] = []) =>
    runInstallerFlow({ scope: 'project', project, host: 'claude-code', ...(profile ? { profile } : {}) }, deps(errors, output));
  const update = () => runUpdateFlow({ scope: 'project', project, host: 'claude-code' }, { ...deps([]), sharedLocations: async () => 'skipped' as const });
  const updateCapturing = (errors: string[], output: string[] = []) => runUpdateFlow({ scope: 'project', project, host: 'claude-code' }, { ...deps(errors, output), sharedLocations: async () => 'skipped' as const });
  const headFor = (settings: string) => discoverReceiptChain(recovery, settings, 'claude-code').head!;
  const head = () => headFor(settingsPath);
  const headPath = () => join(recovery, head().file);
  const raw = () => JSON.parse(readFileSync(headPath(), 'utf8')) as Raw;
  /** Uninstalls the active head of one settings file, the way the CLI does, answering "uninstall" at the prompt. */
  const uninstallFrom = async (settings: string, pruneRoot: string) => {
    const errors: string[] = [];
    const current = existsSync(settings) ? readFileSync(settings, 'utf8') : '{}\n';
    const code = await runUninstallFlow({
      receipt: readReceiptForRestore(join(recovery, headFor(settings).file), settings),
      current,
      backupParent: recovery,
      host: 'claude-code',
      pruneRoot,
      confirm: async () => 'uninstall',
      output: () => {},
      error: message => { errors.push(message); },
      save: () => { throw new Error('the Claude Code settings restore does not save through the flow'); },
    });
    assert.equal(code, 0, errors.join('\n'));
    return code;
  };
  const uninstall = () => uninstallFrom(settingsPath, project);
  return { root, project, recovery, settingsPath, globalSettingsPath, install, installCapturing, update, updateCapturing, uninstall, uninstallFrom, head, headFor, headPath, raw, ask };
}

/** A harness-marked global Lead file, as a global install would leave it (F2). */
function plantGlobalLead(root: string): void {
  mkdirSync(join(root, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(root, '.claude', 'agents', 'lead.md'), '---\nname: lead\n---\n\nLead for this Claude Code project. Delegate only to the named child agents and follow the project AGENTS.md.\n');
}

test('profile solo is accepted on a version 3 Claude Code receipt and is recorded only for solo', async t => {
  const f = fixture(t);
  assert.equal(await f.install('solo'), 0);
  const solo = f.raw();
  assert.equal(solo.version, 3);
  assert.equal(solo.profile, 'solo');
  assert.doesNotThrow(() => validateV2Receipt(solo, f.settingsPath));
  assert.equal(profileOfReceipt(f.head().receipt), 'solo');
});

test('profile solo is accepted on a version 2 Claude Code receipt (pre-#279 shape without claudeMcp or claudeSettings)', async t => {
  const f = fixture(t);
  assert.equal(await f.install('solo'), 0);
  const v2: Raw = f.raw();
  v2.version = 2;
  delete v2.claudeMcp;
  delete v2.claudeSettings;
  assert.doesNotThrow(() => validateV2Receipt(v2, f.settingsPath));
  assert.equal(profileOfReceipt(validateV2Receipt(v2, f.settingsPath)), 'solo');
});

test('profile solo is rejected on receipts for other hosts, including a missing host, in both versions', async t => {
  const f = fixture(t);
  assert.equal(await f.install('solo'), 0);
  const solo = f.raw();
  assert.throws(() => validateV2Receipt({ ...solo, host: 'opencode' }, f.settingsPath), /Profile solo is valid only for Claude Code receipts/);
  assert.throws(() => validateV2Receipt({ ...solo, host: 'antigravity', version: 2 }, f.settingsPath), /Profile solo is valid only for Claude Code receipts/);
  const withoutHost = { ...solo, version: 2 } as Raw;
  delete withoutHost.host;
  assert.throws(() => validateV2Receipt(withoutHost, f.settingsPath), /Profile solo is valid only for Claude Code receipts/);
});

test('profile values other than solo and 8-role are rejected: 5-role and unknown values', async t => {
  const f = fixture(t);
  assert.equal(await f.install('solo'), 0);
  const solo = f.raw();
  for (const profile of ['5-role', 'team', 'SOLO', '']) {
    assert.throws(() => validateV2Receipt({ ...solo, profile }, f.settingsPath), /Invalid profile in lineage receipt/, `profile "${profile}"`);
  }
  assert.doesNotThrow(() => validateV2Receipt({ ...solo, profile: '8-role' }, f.settingsPath), 'an explicit 8-role value is readable');
});

test('an omitted profile means 8-role: a receipt without the key is read as 8-role', async t => {
  const f = fixture(t);
  assert.equal(await f.install('8-role'), 0);
  const eight = f.raw();
  assert.equal('profile' in eight, false, 'an 8-role receipt has no profile key');
  assert.equal(profileOfReceipt(f.head().receipt), '8-role');
  assert.equal(profileOfReceipt(undefined), '8-role');
});

test('an 8-role install receipt contains no profile key or profile text (no golden bytes are compared)', async t => {
  const f = fixture(t);
  assert.equal(await f.install('8-role'), 0);
  const text = readFileSync(f.headPath(), 'utf8');
  assert.equal('profile' in (JSON.parse(text) as Raw), false);
  assert.doesNotMatch(text, /"profile": "solo"/);
  assert.doesNotMatch(text, /"profile": "8-role"/);
});

test('the solo profile is inherited by a successor receipt written by update, with no profile flag', async t => {
  const f = fixture(t);
  assert.equal(await f.install('solo'), 0);
  // Remove a harness-owned command so the update has a change to record; an unchanged update writes no receipt.
  rmSync(join(f.project, '.claude', 'commands', 'grill-me.md'));
  assert.equal(await f.update(), 0);
  const chain = discoverReceiptChain(f.recovery, f.settingsPath, 'claude-code');
  assert.equal(chain.entries.length, 2, 'the update wrote a successor receipt');
  assert.equal((chain.head!.receipt as Raw).profile, 'solo', 'the successor records solo');
  assert.equal(profileOfReceipt(chain.head!.receipt), 'solo');
});

test('F1: an 8-role install, uninstall, then a solo install is allowed, and uninstalling it restores the project exactly', async t => {
  const f = fixture(t);
  const before = snapshotTree(f.project);
  assert.equal(await f.install('8-role'), 0);
  await f.uninstall();
  assert.equal(f.raw().claudeSettingsRestored, true, 'the head is the restored marker');
  const errors: string[] = [];
  assert.equal(await f.installCapturing('solo', errors), 0, errors.join('\n'));
  assert.equal(f.raw().profile, 'solo');
  assert.equal(existsSync(join(f.project, '.claude', 'agents')), false, 'no role files after the solo reinstall');
  await f.uninstall();
  assert.deepEqual(snapshotTree(f.project), before, 'the second uninstall restores the project exactly');
});

test('F1: a solo install, uninstall, then an 8-role install is allowed, and uninstalling it restores the project exactly', async t => {
  const f = fixture(t);
  const before = snapshotTree(f.project);
  assert.equal(await f.install('solo'), 0);
  await f.uninstall();
  const errors: string[] = [];
  assert.equal(await f.installCapturing('8-role', errors), 0, errors.join('\n'));
  assert.equal(profileOfReceipt(f.head().receipt), '8-role');
  assert.equal(existsSync(join(f.project, '.claude', 'agents', 'lead.md')), true, 'the 8-role reinstall writes its role files');
  await f.uninstall();
  assert.deepEqual(snapshotTree(f.project), before, 'the second uninstall restores the project exactly');
});

test('F1: an install with no --profile after an uninstall asks for no profile and uses 8-role when the answer is Enter', async t => {
  const f = fixture(t);
  assert.equal(await f.install('solo'), 0);
  await f.uninstall();
  const asked: string[] = [];
  const errors: string[] = [];
  const code = await runInstallerFlow({ scope: 'project', project: f.project, host: 'claude-code' }, {
    ask: async (question: string, suggested?: string) => { asked.push(question); return question.startsWith('Type yes') ? 'yes' : (suggested ?? ''); },
    output: () => {},
    error: message => { errors.push(message); },
    home: f.root,
    recoveryDirectory: f.recovery,
  });
  assert.equal(code, 0, errors.join('\n'));
  assert.ok(asked.some(question => /Install profile/.test(question)), 'the profile is asked once no installed profile is recorded');
  assert.equal(profileOfReceipt(f.head().receipt), '8-role');
});

test('F9: a pre-existing settings.json and CLAUDE.md come back exactly after a solo install and uninstall', async t => {
  const f = fixture(t);
  const original = { permissions: { allow: ['Read(./notes/**)'] }, env: { NOTE: 'kept' } };
  mkdirSync(join(f.project, '.claude'), { recursive: true });
  writeFileSync(f.settingsPath, JSON.stringify(original, null, 2) + '\n');
  writeFileSync(join(f.project, 'CLAUDE.md'), 'Hand note.\n');
  assert.equal(await f.install('solo'), 0);
  const installed = JSON.parse(readFileSync(f.settingsPath, 'utf8')) as { permissions: { allow: string[]; deny: string[] }; env: unknown };
  assert.ok(installed.permissions.deny.includes('Bash(gh pr merge)'), 'the solo deny rules are merged in');
  assert.deepEqual(installed.permissions.allow, ['Read(./notes/**)'], 'the user allow rule is kept');
  assert.deepEqual(installed.env, { NOTE: 'kept' });
  await f.uninstall();
  assert.deepEqual(JSON.parse(readFileSync(f.settingsPath, 'utf8')), original, 'settings.json is restored to the pre-existing content');
  assert.equal(readFileSync(join(f.project, 'CLAUDE.md'), 'utf8'), 'Hand note.\n');
});

test('F9: --profile solo over an existing 8-role install and --profile 8-role over an existing solo install exit 2 with no writes', async t => {
  const f = fixture(t);
  assert.equal(await f.install('8-role'), 0);
  const projectBefore = snapshotTree(f.project);
  const recoveryBefore = snapshotTree(f.recovery);
  const errors: string[] = [];
  assert.equal(await f.installCapturing('solo', errors), 2);
  assert.match(errors.join('\n'), /Profile switching not yet supported; uninstall, then install with --profile solo\. The installed profile is 8-role/);
  assert.deepEqual(snapshotTree(f.project), projectBefore, 'no project write');
  assert.deepEqual(snapshotTree(f.recovery), recoveryBefore, 'no backup or receipt write');

  await f.uninstall();
  assert.equal(await f.install('solo'), 0);
  const soloProject = snapshotTree(f.project);
  const soloRecovery = snapshotTree(f.recovery);
  const soloErrors: string[] = [];
  assert.equal(await f.installCapturing('8-role', soloErrors), 2);
  assert.match(soloErrors.join('\n'), /Profile switching not yet supported; uninstall, then install with --profile 8-role\. The installed profile is solo/);
  assert.deepEqual(snapshotTree(f.project), soloProject);
  assert.deepEqual(snapshotTree(f.recovery), soloRecovery);
});

test('F6: a recorded solo install is kept without a profile prompt when --profile is omitted', async t => {
  const f = fixture(t);
  assert.equal(await f.install('solo'), 0);
  const asked: string[] = [];
  const output: string[] = [];
  const errors: string[] = [];
  const code = await runInstallerFlow({ scope: 'project', project: f.project, host: 'claude-code' }, {
    ask: async (question: string, suggested?: string) => { asked.push(question); return question.startsWith('Type yes') ? 'yes' : (suggested ?? ''); },
    output: message => { output.push(message); },
    error: message => { errors.push(message); },
    home: f.root,
    recoveryDirectory: f.recovery,
  });
  assert.equal(code, 0, errors.join('\n'));
  assert.equal(asked.some(question => /Install profile/.test(question)), false, 'no profile prompt');
  assert.ok(output.some(line => /Profile: solo: 1 session agent, 0 child roles/.test(line)), output.join('\n'));
});

test('F6: a recorded 8-role install is kept on Enter at the profile question, with no refusal', async t => {
  const f = fixture(t);
  assert.equal(await f.install('8-role'), 0);
  const asked: string[] = [];
  const errors: string[] = [];
  const code = await runInstallerFlow({ scope: 'project', project: f.project, host: 'claude-code' }, {
    ask: async (question: string, suggested?: string) => { asked.push(question); return question.startsWith('Type yes') ? 'yes' : (suggested ?? ''); },
    output: () => {},
    error: message => { errors.push(message); },
    home: f.root,
    recoveryDirectory: f.recovery,
  });
  assert.equal(code, 0, errors.join('\n'));
  assert.equal(asked.some(question => /Install profile/.test(question)), false, 'no profile prompt');
  assert.equal(profileOfReceipt(f.head().receipt), '8-role');
});

test('F2: a solo install is refused before any write when a global Claude Code harness install is present', async t => {
  const f = fixture(t);
  plantGlobalLead(f.root);
  const projectBefore = snapshotTree(f.project);
  const errors: string[] = [];
  assert.equal(await f.installCapturing('solo', errors), 2);
  const message = errors.join('\n');
  assert.match(message, /a global Claude Code harness install was found \(.*lead\.md\)/);
  assert.match(message, /harness:uninstall -- --host claude-code --scope global/, 'the message says how to remove it');
  assert.match(message, /No files were changed/);
  assert.deepEqual(snapshotTree(f.project), projectBefore, 'no project write');
  assert.equal(existsSync(f.recovery), false, 'no backup or receipt');
});

test('F2: a solo update is refused before any write when a global Claude Code harness install appears later', async t => {
  const f = fixture(t);
  assert.equal(await f.install('solo'), 0);
  plantGlobalLead(f.root);
  const projectBefore = snapshotTree(f.project);
  const recoveryBefore = snapshotTree(f.recovery);
  const errors: string[] = [];
  assert.equal(await f.updateCapturing(errors), 2, errors.join('\n'));
  assert.match(errors.join('\n'), /a global Claude Code harness install was found/);
  assert.deepEqual(snapshotTree(f.project), projectBefore, 'no project write');
  assert.deepEqual(snapshotTree(f.recovery), recoveryBefore, 'no backup or receipt write');
});

test('F2: an uninstalled global install does not block a solo install', async t => {
  const f = fixture(t);
  // A global 8-role install (scope global), then its uninstall: the restored receipt is not an active global install.
  const globalErrors: string[] = [];
  assert.equal(await runInstallerFlow({ scope: 'global', host: 'claude-code' }, {
    ask: f.ask,
    output: () => {},
    error: message => { globalErrors.push(message); },
    home: f.root,
    recoveryDirectory: f.recovery,
  }), 0, globalErrors.join('\n'));
  assert.equal(await f.installCapturing('solo', []), 2, 'an active global install blocks solo');
  await f.uninstallFrom(f.globalSettingsPath, f.root);
  const errors: string[] = [];
  assert.equal(await f.installCapturing('solo', errors), 0, errors.join('\n'));
});

test('F3: solo install and update output has no per-role model text and no 8-role claim', async t => {
  const f = fixture(t);
  const output: string[] = [];
  assert.equal(await f.installCapturing('solo', [], output), 0);
  const installText = output.join('\n');
  assert.match(installText, /Profile: solo: 1 session agent, 0 child roles/);
  assert.doesNotMatch(installText, /8-role|Lead \+ 7|Model assignments|Claude Code role models|Model selection:|per-role-explicit|Each role takes/);

  const updateOutput: string[] = [];
  assert.equal(await f.updateCapturing([], updateOutput), 0);
  const updateText = updateOutput.join('\n');
  assert.match(updateText, /Profile: solo/);
  assert.doesNotMatch(updateText, /8-role|Lead \+ 7|Model assignments|Model selection:|per-role-explicit|Each role takes/);
});

/** A pending global receipt that targets the global settings file, so the global receipt chain cannot be read (N2). */
function plantUnreadableGlobalChain(root: string, recovery: string): void {
  mkdirSync(recovery, { recursive: true });
  writeFileSync(join(recovery, 'native-install-00000000-0000-4000-8000-0000000000ff.json'), JSON.stringify({
    version: 3, target: join(root, '.claude', 'settings.json'), complete: false, status: 'pending', host: 'claude-code', provenance: 'installer', changes: [], createdContainers: [], permissions: [],
  }) + '\n');
}

test('N1: a command file the user wrote after an 8-role uninstall survives a declined reinstall and the next uninstall', async t => {
  const f = fixture(t);
  assert.equal(await f.install('8-role'), 0);
  await f.uninstall();
  const command = join(f.project, '.claude', 'commands', 'grill-me.md');
  mkdirSync(join(f.project, '.claude', 'commands'), { recursive: true });
  writeFileSync(command, 'My own command.\n');
  const errors: string[] = [];
  // The default answer to "Overwrite customized/unowned file" is no, so the user file is declined.
  assert.equal(await f.installCapturing('8-role', errors), 0, errors.join('\n'));
  assert.equal(readFileSync(command, 'utf8'), 'My own command.\n', 'the declined file is kept');
  await f.uninstall();
  assert.equal(readFileSync(command, 'utf8'), 'My own command.\n', 'the uninstall after the declined reinstall leaves the user file alone');
});

test('N1: a command file the user wrote after an 8-role uninstall is restored to the user content after an accepted reinstall and uninstall', async t => {
  const f = fixture(t);
  assert.equal(await f.install('8-role'), 0);
  await f.uninstall();
  const command = join(f.project, '.claude', 'commands', 'grill-me.md');
  mkdirSync(join(f.project, '.claude', 'commands'), { recursive: true });
  writeFileSync(command, 'My own command.\n');
  const errors: string[] = [];
  const accept = async (question: string, suggested?: string) => (question.startsWith('Type yes') || question.startsWith('Overwrite customized') ? 'yes' : (suggested ?? ''));
  const code = await runInstallerFlow({ scope: 'project', project: f.project, host: 'claude-code', profile: '8-role' }, {
    ask: accept,
    output: () => {},
    error: message => { errors.push(message); },
    home: f.root,
    recoveryDirectory: f.recovery,
  });
  assert.equal(code, 0, errors.join('\n'));
  assert.notEqual(readFileSync(command, 'utf8'), 'My own command.\n', 'the accepted reinstall overwrote the user file');
  await f.uninstall();
  assert.equal(readFileSync(command, 'utf8'), 'My own command.\n', 'the uninstall restores the user content that the overwrite replaced, not the pre-install absence');
});

test('N1: after an 8-role uninstall and a solo install, a user reviewer.md is a doctor warning, not a harness file', async t => {
  const f = fixture(t);
  assert.equal(await f.install('8-role'), 0);
  await f.uninstall();
  mkdirSync(join(f.project, '.claude', 'agents'), { recursive: true });
  const reviewer = join(f.project, '.claude', 'agents', 'reviewer.md');
  writeFileSync(reviewer, '---\nname: reviewer\ndescription: my own reviewer\n---\n\nMy own instructions.\n');
  const errors: string[] = [];
  assert.equal(await f.installCapturing('solo', errors), 0, errors.join('\n'));
  const doctor = await diagnoseClaudeCode({ project: f.project, home: f.root, recoveryDirectory: f.recovery });
  assert.equal(doctor.issues.some(issue => /reviewer\.md is a harness role file/.test(issue)), false, doctor.issues.join('\n'));
  assert.ok(doctor.warnings.some(warning => /agents\/reviewer\.md exists but is not a harness file/.test(warning)), doctor.warnings.join('\n'));
  assert.equal(readFileSync(reviewer, 'utf8'), '---\nname: reviewer\ndescription: my own reviewer\n---\n\nMy own instructions.\n', 'the user file is left alone');
});

/** Preflight-runtime entries of one receipt (ADR-014, #281 R1). */
type ManagedEvidence = { kind?: string; path: string; after: { digest?: string } | { absent: true } };
const runtimeEntries = (receipt: Raw): ManagedEvidence[] =>
  ((receipt.managedFiles ?? []) as ManagedEvidence[]).filter(entry => entry.kind === 'preflight-runtime');

test('R1: an unchanged preflight runtime file that survives an 8-role uninstall is kept as owned and reinstalls as identical', async t => {
  const f = fixture(t);
  assert.equal(await f.install('8-role'), 0);
  const entries = runtimeEntries(f.raw());
  assert.ok(entries.length > 0, 'the install recorded preflight runtime entries');
  const kept = entries[0]!.path;
  const bytes = readFileSync(kept);
  await f.uninstall();
  assert.equal(existsSync(kept), false, 'the uninstall removed the unchanged runtime file');
  // The file survives, as after an interruption that follows the restored marker: same bytes, ownership still recorded.
  mkdirSync(dirname(kept), { recursive: true });
  writeFileSync(kept, bytes);
  const errors: string[] = [];
  const output: string[] = [];
  assert.equal(await f.installCapturing('8-role', errors, output), 0, errors.join('\n'));
  assert.ok(output.includes(`  keep (owned, unchanged): ${kept}`), `the reinstall plans the kept file as identical:\n${output.join('\n')}`);
  assert.deepEqual(readFileSync(kept), bytes, 'the unchanged runtime file is kept');
  assert.ok(runtimeEntries(f.raw()).some(entry => entry.path === kept), 'the reinstall records ownership of the runtime file again');
  await f.uninstall();
  assert.equal(existsSync(kept), false, 'the uninstall after the reinstall removes the runtime file it owns again');
});

test('R1: a locally modified preflight runtime file that survives an 8-role uninstall is still refused by a reinstall before any write', async t => {
  const f = fixture(t);
  assert.equal(await f.install('8-role'), 0);
  const entries = runtimeEntries(f.raw());
  assert.ok(entries.length > 0, 'the install recorded preflight runtime entries');
  const edited = entries[0]!.path;
  await f.uninstall();
  mkdirSync(dirname(edited), { recursive: true });
  writeFileSync(edited, 'edited locally\n');
  const projectBefore = snapshotTree(f.project);
  const recoveryBefore = snapshotTree(f.recovery);
  const errors: string[] = [];
  assert.equal(await f.installCapturing('8-role', errors), 2);
  assert.match(errors.join('\n'), /locally modified or not owned by this install; nothing was written/, errors.join('\n'));
  assert.equal(readFileSync(edited, 'utf8'), 'edited locally\n', 'the user edit is kept');
  assert.deepEqual(snapshotTree(f.project), projectBefore, 'project files unchanged');
  assert.deepEqual(snapshotTree(f.recovery), recoveryBefore, 'no backup or receipt write');
});

test('R1: a locally modified preflight runtime file that survives an 8-role uninstall is a replacement candidate on update, which needs an explicit yes', async t => {
  const f = fixture(t);
  assert.equal(await f.install('8-role'), 0);
  const entries = runtimeEntries(f.raw());
  assert.ok(entries.length > 0, 'the install recorded preflight runtime entries');
  const edited = entries[0]!.path;
  const harnessBytes = readFileSync(edited);
  await f.uninstall();
  mkdirSync(dirname(edited), { recursive: true });
  writeFileSync(edited, 'edited locally\n');

  // Declined: the replacement prompt defaults to no, so the whole update stops before any write.
  const projectBefore = snapshotTree(f.project);
  const recoveryBefore = snapshotTree(f.recovery);
  const declinedErrors: string[] = [];
  const declinedOutput: string[] = [];
  assert.equal(await f.updateCapturing(declinedErrors, declinedOutput), 0, declinedErrors.join('\n'));
  assert.ok(declinedOutput.some(line => /^Update cancelled: the locally modified or unowned preflight runtime files were not replaced/.test(line)), declinedOutput.join('\n'));
  assert.equal(readFileSync(edited, 'utf8'), 'edited locally\n', 'a declined replacement keeps the user edit');
  assert.deepEqual(snapshotTree(f.project), projectBefore, 'project files unchanged');
  assert.deepEqual(snapshotTree(f.recovery), recoveryBefore, 'no backup or receipt write');

  // Accepted: the explicit yes replaces the edit with the harness copy.
  const asked: string[] = [];
  const acceptErrors: string[] = [];
  const code = await runUpdateFlow({ scope: 'project', project: f.project, host: 'claude-code' }, {
    ask: async (question: string, suggested?: string) => {
      asked.push(question);
      return question.startsWith('Type yes') || /^Replace \d+ locally modified or unowned preflight runtime file/.test(question) ? 'yes' : (suggested ?? '');
    },
    output: () => {},
    error: message => { acceptErrors.push(message); },
    home: f.root,
    recoveryDirectory: f.recovery,
    sharedLocations: async () => 'skipped' as const,
  });
  assert.equal(code, 0, acceptErrors.join('\n'));
  assert.ok(asked.some(question => /^Replace \d+ locally modified or unowned preflight runtime file/.test(question)), 'the replacement was asked for before the write');
  assert.deepEqual(readFileSync(edited), harnessBytes, 'the accepted update replaces the edit with the harness copy');
  assert.ok(runtimeEntries(f.raw()).some(entry => entry.path === edited), 'the update records ownership of the replaced runtime file');
});

test('N2: a solo install is refused before any write when the global receipt chain cannot be read', async t => {
  const f = fixture(t);
  plantUnreadableGlobalChain(f.root, f.recovery);
  const projectBefore = snapshotTree(f.project);
  const recoveryBefore = snapshotTree(f.recovery);
  const errors: string[] = [];
  assert.equal(await f.installCapturing('solo', errors), 2);
  assert.match(errors.join('\n'), /global Claude Code harness install was found \(an unreadable receipt chain/);
  assert.match(errors.join('\n'), /No files were changed/);
  assert.deepEqual(snapshotTree(f.project), projectBefore, 'no project write');
  assert.deepEqual(snapshotTree(f.recovery), recoveryBefore, 'no backup or receipt write');
});

test('N5: a solo install is refused before any write when .claude/settings.local.json sets an agent key', async t => {
  const f = fixture(t);
  mkdirSync(join(f.project, '.claude'), { recursive: true });
  writeFileSync(join(f.project, '.claude', 'settings.local.json'), JSON.stringify({ agent: 'lead' }, null, 2) + '\n');
  const projectBefore = snapshotTree(f.project);
  const errors: string[] = [];
  assert.equal(await f.installCapturing('solo', errors), 2);
  assert.match(errors.join('\n'), /settings\.local\.json already sets an agent key/);
  assert.match(errors.join('\n'), /No files were changed/);
  assert.deepEqual(snapshotTree(f.project), projectBefore, 'no project write');
  assert.equal(existsSync(f.recovery), false, 'no backup or receipt');
});

test('N5: a solo update is refused before any write when .claude/settings.local.json sets an agent key', async t => {
  const f = fixture(t);
  assert.equal(await f.install('solo'), 0);
  writeFileSync(join(f.project, '.claude', 'settings.local.json'), JSON.stringify({ agent: 'lead' }, null, 2) + '\n');
  const projectBefore = snapshotTree(f.project);
  const recoveryBefore = snapshotTree(f.recovery);
  const errors: string[] = [];
  assert.equal(await f.updateCapturing(errors), 2, errors.join('\n'));
  assert.match(errors.join('\n'), /settings\.local\.json already sets an agent key/);
  assert.deepEqual(snapshotTree(f.project), projectBefore, 'no project write');
  assert.deepEqual(snapshotTree(f.recovery), recoveryBefore, 'no backup or receipt write');
});

test('N5: an unparsable .claude/settings.local.json refuses a solo install and a solo update before any write (fail closed)', async t => {
  const f = fixture(t);
  mkdirSync(join(f.project, '.claude'), { recursive: true });
  writeFileSync(join(f.project, '.claude', 'settings.local.json'), '{ "agent": \n');
  const projectBefore = snapshotTree(f.project);
  const installErrors: string[] = [];
  assert.equal(await f.installCapturing('solo', installErrors), 2);
  assert.match(installErrors.join('\n'), /settings\.local\.json could not be read or parsed/);
  assert.deepEqual(snapshotTree(f.project), projectBefore, 'no project write on install');
  assert.equal(existsSync(f.recovery), false, 'no receipt on install');

  // Update: a solo install first, then the file becomes unparsable.
  const g = fixture(t);
  assert.equal(await g.install('solo'), 0);
  writeFileSync(join(g.project, '.claude', 'settings.local.json'), '{ "agent": \n');
  const updateProjectBefore = snapshotTree(g.project);
  const recoveryBefore = snapshotTree(g.recovery);
  const updateErrors: string[] = [];
  assert.equal(await g.updateCapturing(updateErrors), 2, updateErrors.join('\n'));
  assert.match(updateErrors.join('\n'), /settings\.local\.json could not be read or parsed/);
  assert.deepEqual(snapshotTree(g.project), updateProjectBefore, 'no project write on update');
  assert.deepEqual(snapshotTree(g.recovery), recoveryBefore, 'no receipt write on update');
});

test('N5: a harness block in ~/.claude/CLAUDE.md alone is a global install that refuses a solo install', async t => {
  const f = fixture(t);
  mkdirSync(join(f.root, '.claude'), { recursive: true });
  writeFileSync(join(f.root, '.claude', 'CLAUDE.md'), `${claudeMarkers.start}\nLead block.\n${claudeMarkers.end}\n`);
  const projectBefore = snapshotTree(f.project);
  const errors: string[] = [];
  assert.equal(await f.installCapturing('solo', errors), 2);
  assert.match(errors.join('\n'), /a global Claude Code harness install was found \(the harness block in .*CLAUDE\.md\)/);
  assert.deepEqual(snapshotTree(f.project), projectBefore, 'no project write');
});
