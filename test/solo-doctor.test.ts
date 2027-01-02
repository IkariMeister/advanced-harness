import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeTempRoot } from './temp-directory.ts';
import { diagnoseClaudeCode } from '../src/claude-code-adapter.ts';
import { runInstallerFlow } from '../src/installer-flow.ts';
import { diagnoseHost, printHostDiagnosticReport } from '../src/native-diagnostics.ts';
import { CLAUDE_SOLO_DISCLOSURES } from '../src/host-registry.ts';
import { claudeSoloPermissionRow } from '../src/host-permission-capabilities.ts';

/** The Lead preface the compiler writes into lead.md; a file with it is a harness file (F4, F2). */
const LEAD_PREFACE = 'Lead for this Claude Code project. Delegate only to the named child agents and follow the project AGENTS.md.';
const CHILD_PREFACE = 'Generated advanced-harness subagent. Tool availability is limited to the frontmatter tools list; tools not listed are unavailable by design.';

/** A real solo install into a plain directory (not a Git checkout, so no hook prompt). Enter keeps defaults; "yes" confirms. */
function soloFixture(t: { after(fn: () => void): void }) {
  // The home is the fixture root, so the global ~/.claude is inside the throwaway directory and never the developer's real one.
  const root = makeTempRoot('solo-doctor-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  mkdirSync(project);
  const recovery = join(root, 'recovery');
  const settingsPath = join(project, '.claude', 'settings.json');
  const install = () => runInstallerFlow({ scope: 'project', project, host: 'claude-code', profile: 'solo' }, {
    ask: async (question: string, suggested?: string) => (question.startsWith('Type yes') ? 'yes' : (suggested ?? '')),
    output: () => {},
    error: () => {},
    home: root,
    recoveryDirectory: recovery,
  });
  const doctor = () => diagnoseClaudeCode({ project, home: root, recoveryDirectory: recovery });
  const readSettings = () => JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, any>;
  const writeSettings = (value: Record<string, unknown>) => writeFileSync(settingsPath, JSON.stringify(value, null, 2) + '\n');
  /** Plants a global Lead file (harness-marked) in the fixture home, as a global 8-role install would leave it. */
  const plantGlobalLead = (text = LEAD_PREFACE) => {
    mkdirSync(join(root, '.claude', 'agents'), { recursive: true });
    writeFileSync(join(root, '.claude', 'agents', 'lead.md'), `---\nname: lead\n---\n\n${text}\n`);
  };
  return { root, project, recovery, install, doctor, settingsPath, readSettings, writeSettings, plantGlobalLead };
}

test('solo doctor passes on an untouched solo install and reports the solo profile', async t => {
  const f = soloFixture(t);
  assert.equal(await f.install(), 0);
  const healthy = await f.doctor();
  assert.equal(healthy.ok, true, healthy.issues.join('\n'));
  assert.equal(healthy.profile, 'solo');
  assert.ok(healthy.notes.some(note => /Profile: solo/.test(note)), healthy.notes.join('\n'));
});

test('solo doctor flags a harness-marked role file under .claude/agents (SMK-SOLO-08 case)', async t => {
  const f = soloFixture(t);
  assert.equal(await f.install(), 0);
  mkdirSync(join(f.project, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(f.project, '.claude', 'agents', 'operator.md'), `---\nname: operator\n---\n\n${CHILD_PREFACE}\n`);
  const doctor = await f.doctor();
  assert.equal(doctor.ok, false, 'a harness role file makes the status NEEDS ATTENTION');
  assert.ok(doctor.issues.some(issue => /agents\/operator\.md is a harness role file/.test(issue)), doctor.issues.join('\n'));
});

test('solo doctor treats a role-path file without the harness marker as a non-blocking warning, with no removal advice (F4)', async t => {
  const f = soloFixture(t);
  assert.equal(await f.install(), 0);
  mkdirSync(join(f.project, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(f.project, '.claude', 'agents', 'reviewer.md'), 'A note with no frontmatter.\n');
  const doctor = await f.doctor();
  assert.equal(doctor.ok, true, doctor.issues.join('\n'));
  assert.equal(doctor.issues.some(issue => /reviewer/.test(issue)), false, 'no blocking issue for a user file');
  assert.ok(doctor.warnings.some(warning => /agents\/reviewer\.md exists but is not a harness file/.test(warning)), doctor.warnings.join('\n'));
  assert.equal(doctor.warnings.some(warning => /Remove it by hand/.test(warning)), false, 'no removal advice for a file that is not the harness');
  assert.equal(readFileSync(join(f.project, '.claude', 'agents', 'reviewer.md'), 'utf8'), 'A note with no frontmatter.\n', 'the user file is left alone');
});

test('solo doctor does not call a user file a harness file on its frontmatter name alone (F4)', async t => {
  const f = soloFixture(t);
  assert.equal(await f.install(), 0);
  mkdirSync(join(f.project, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(f.project, '.claude', 'agents', 'operator.md'), '---\nname: operator\ndescription: my own helper\n---\n\nMy own instructions.\n');
  const doctor = await f.doctor();
  assert.equal(doctor.ok, true, doctor.issues.join('\n'));
  assert.equal(doctor.issues.some(issue => /harness role file/.test(issue)), false);
  assert.ok(doctor.warnings.some(warning => /agents\/operator\.md exists but is not a harness file/.test(warning)), doctor.warnings.join('\n'));
});

test('solo doctor flags a stray agent key in settings.json (SMK-SOLO-08 case)', async t => {
  const f = soloFixture(t);
  assert.equal(await f.install(), 0);
  f.writeSettings({ ...f.readSettings(), agent: 'lead' });
  const doctor = await f.doctor();
  assert.equal(doctor.ok, false);
  assert.ok(doctor.issues.some(issue => /has an agent key; the solo profile writes none/.test(issue)), doctor.issues.join('\n'));
});

test('a stray agent key does not hide other solo findings (F8): a missing deny rule is still reported', async t => {
  const f = soloFixture(t);
  assert.equal(await f.install(), 0);
  const settings = f.readSettings();
  settings.permissions.deny = (settings.permissions.deny as string[]).filter(rule => rule !== 'Bash(gh pr merge)');
  f.writeSettings({ ...settings, agent: 'lead' });
  const doctor = await f.doctor();
  assert.equal(doctor.ok, false);
  assert.ok(doctor.issues.some(issue => /has an agent key; the solo profile writes none/.test(issue)), doctor.issues.join('\n'));
  assert.ok(doctor.issues.some(issue => issue === '.claude/settings.json is missing deny rule Bash(gh pr merge).'), doctor.issues.join('\n'));
  assert.equal(doctor.profile, 'solo', 'the profile is still reported');
});

test('solo doctor flags an agent key in the project .claude/settings.local.json (F2, F8)', async t => {
  const f = soloFixture(t);
  assert.equal(await f.install(), 0);
  writeFileSync(join(f.project, '.claude', 'settings.local.json'), JSON.stringify({ agent: 'lead' }, null, 2) + '\n');
  const doctor = await f.doctor();
  assert.equal(doctor.ok, false);
  assert.ok(doctor.issues.some(issue => /\.claude\/settings\.local\.json has an agent key; the solo profile writes none/.test(issue)), doctor.issues.join('\n'));
});

test('solo doctor flags a missing solo block in CLAUDE.md', async t => {
  const f = soloFixture(t);
  assert.equal(await f.install(), 0);
  writeFileSync(join(f.project, 'CLAUDE.md'), '@AGENTS.md\n');
  const doctor = await f.doctor();
  assert.equal(doctor.ok, false);
  assert.ok(doctor.issues.some(issue => /CLAUDE\.md solo harness block or @AGENTS\.md reference is missing or outdated/.test(issue)), doctor.issues.join('\n'));
});

test('solo doctor flags a missing deny rule in settings.json', async t => {
  const f = soloFixture(t);
  assert.equal(await f.install(), 0);
  const settings = f.readSettings();
  settings.permissions.deny = (settings.permissions.deny as string[]).filter(rule => rule !== 'Bash(gh pr merge)');
  f.writeSettings(settings);
  const doctor = await f.doctor();
  assert.equal(doctor.ok, false);
  assert.ok(doctor.issues.some(issue => issue === '.claude/settings.json is missing deny rule Bash(gh pr merge).'), doctor.issues.join('\n'));
});

test('solo doctor reports a global harness install that appears after the solo install (F2)', async t => {
  const f = soloFixture(t);
  assert.equal(await f.install(), 0);
  assert.equal((await f.doctor()).ok, true);
  f.plantGlobalLead();
  const doctor = await f.doctor();
  assert.equal(doctor.ok, false);
  assert.ok(doctor.issues.some(issue => /A global Claude Code harness install was found/.test(issue)), doctor.issues.join('\n'));
});

test('a generic ~/.claude/agents/lead.md without the harness preface is not a global harness install (F2)', async t => {
  const f = soloFixture(t);
  assert.equal(await f.install(), 0);
  mkdirSync(join(f.root, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(f.root, '.claude', 'agents', 'lead.md'), '---\nname: lead\n---\n\nMy own lead notes.\n');
  const doctor = await f.doctor();
  assert.equal(doctor.issues.some(issue => /global Claude Code harness install/.test(issue)), false, doctor.issues.join('\n'));
});

test('an active project receipt counts as a project install, so doctor does not inspect the global install (F5)', async t => {
  const f = soloFixture(t);
  assert.equal(await f.install(), 0);
  f.plantGlobalLead();
  // The project markers are gone, but the active receipt still records the project install.
  rmSync(join(f.project, 'CLAUDE.md'));
  const doctor = await f.doctor();
  assert.ok(!doctor.notes.some(note => /Inspecting the global Claude Code install/.test(note)), doctor.notes.join('\n'));
  assert.ok(doctor.issues.some(issue => /CLAUDE\.md solo harness block or @AGENTS\.md reference is missing or outdated/.test(issue)), doctor.issues.join('\n'));
});

test('solo doctor report has the solo disclosures and row, no role presets, and no 8-role text (F3)', async t => {
  const f = soloFixture(t);
  assert.equal(await f.install(), 0);
  const report = await diagnoseHost('claude-code', { project: f.project, home: f.root });
  assert.equal(report.profile, 'solo');
  assert.deepEqual(report.disclosures, [...CLAUDE_SOLO_DISCLOSURES]);
  assert.equal(report.permissionCapabilities, claudeSoloPermissionRow, 'solo report uses the solo permission row');
  assert.deepEqual(Object.keys(report.rolePresets), [], 'no role presets for solo');
  const lines: string[] = [];
  const original = console.log;
  console.log = (...values: unknown[]) => { lines.push(values.map(String).join(' ')); };
  try { printHostDiagnosticReport(report); } finally { console.log = original; }
  const printed = lines.join('\n');
  // The solo disclosures mention 8-role only to say that no parity is claimed; no 8-role install is claimed.
  assert.doesNotMatch(printed, /8-role: 8|8 agents|Lead \+ 7|Each role takes|Model assignments|\[lead\]|\[operator\]/);
  assert.match(printed, /Fixed Role \/ Model Presets: none \(solo profile has no child roles\)/);
  assert.match(printed, /Separation of duties is lost/);
});

test('N2: solo doctor reports an unreadable global receipt chain as an issue, not as no install', async t => {
  const f = soloFixture(t);
  assert.equal(await f.install(), 0);
  // A pending receipt that targets the global settings file (valid JSON, so the project chain still reads).
  writeFileSync(join(f.recovery, 'native-install-00000000-0000-4000-8000-0000000000ff.json'), JSON.stringify({
    version: 3, target: join(f.root, '.claude', 'settings.json'), complete: false, status: 'pending', host: 'claude-code', provenance: 'installer', changes: [], createdContainers: [], permissions: [],
  }) + '\n');
  const doctor = await f.doctor();
  assert.equal(doctor.ok, false, doctor.issues.join('\n'));
  assert.ok(doctor.issues.some(issue => /A global Claude Code harness install was found \(an unreadable receipt chain/.test(issue)), doctor.issues.join('\n'));
  assert.equal(doctor.profile, 'solo', 'the profile is still reported');
});

test('N5: solo doctor reports an unparsable .claude/settings.local.json instead of passing it', async t => {
  const f = soloFixture(t);
  assert.equal(await f.install(), 0);
  writeFileSync(join(f.project, '.claude', 'settings.local.json'), '{ "agent": \n');
  const doctor = await f.doctor();
  assert.equal(doctor.ok, false);
  assert.ok(doctor.issues.some(issue => /\.claude\/settings\.local\.json could not be read or parsed/.test(issue)), doctor.issues.join('\n'));
});

test('N5: solo doctor reports a global install found only by a harness block in ~/.claude/CLAUDE.md (F2)', async t => {
  const f = soloFixture(t);
  assert.equal(await f.install(), 0);
  mkdirSync(join(f.root, '.claude'), { recursive: true });
  writeFileSync(join(f.root, '.claude', 'CLAUDE.md'), '<!-- advanced-harness:lead:start -->\nLead block.\n<!-- advanced-harness:lead:end -->\n');
  const doctor = await f.doctor();
  assert.equal(doctor.ok, false);
  assert.ok(doctor.issues.some(issue => /A global Claude Code harness install was found \(the harness block in .*CLAUDE\.md\)/.test(issue)), doctor.issues.join('\n'));
});
