// SMK-SOLO: solo profile (#281, ADR-0021) for Claude Code at project scope, in an isolated home with stub runtime.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSandbox, tree, type Sandbox } from './support/sandbox.ts';
import { ask, claudeCodeInstall, roles } from './support/steps.ts';

const soloStart = '<!-- advanced-harness:solo:start -->';
const leadStart = '<!-- advanced-harness:lead:start -->';

// The solo install asks no model and no MCP prompts (ADR-0021 D3, D4); only the profile prompt (when omitted), the hook, and the confirmation.
const soloSteps = (confirmation: string, profileAnswer?: string, hook = 'no') => [
  ...(profileAnswer === undefined ? [] : [ask('Install profile', profileAnswer)]),
  ...(hook === '' ? [] : [ask('Install opt-in local Git hook', hook)]),
  ask('Type yes to install the Claude Code harness', confirmation),
];

describe('SMK-SOLO solo install, prompt, cancel, and blocked combinations', () => {
  let box: Sandbox;
  const args = () => ['--host', 'claude-code', '--scope', 'project', '--project', box.project];

  before(() => { box = createSandbox('solo-install'); });
  after(() => box.dispose());

  it('SMK-SOLO-01 scripted --profile solo deploys no role agents, no Lead block, no agent key; solo CLAUDE.md block; /grill-me only', async () => {
    const result = await box.run('install-native-harness.ts', [...args(), '--profile', 'solo'], { steps: soloSteps('yes') });
    assert.equal(result.code, 0, result.transcript);
    assert.match(result.stdout, /solo: 1 session agent, 0 child roles/);
    assert.equal(existsSync(join(box.project, '.claude', 'agents')), false, 'no .claude/agents directory');
    for (const role of roles) assert.equal(existsSync(join(box.project, '.claude', 'agents', `${role}.md`)), false, role);
    const claudeMd = readFileSync(join(box.project, 'CLAUDE.md'), 'utf8');
    assert.ok(claudeMd.includes(soloStart), 'solo markers in CLAUDE.md');
    assert.ok(!claudeMd.includes(leadStart), 'no Lead markers');
    assert.match(claudeMd, /@AGENTS\.md/);
    if (existsSync(join(box.project, 'AGENTS.md'))) assert.ok(!readFileSync(join(box.project, 'AGENTS.md'), 'utf8').includes(soloStart), 'solo block never in AGENTS.md');
    const settings = JSON.parse(readFileSync(join(box.project, '.claude', 'settings.json'), 'utf8'));
    assert.equal(settings.agent, undefined, 'no agent key');
    assert.ok(JSON.stringify(settings.permissions?.deny ?? []).includes('gh pr merge'), 'gh pr merge is denied');
    assert.deepEqual(readdirSync(join(box.project, '.claude', 'commands')), ['grill-me.md'], 'only /grill-me with the workflows module');
  });

  it('SMK-SOLO-02 Enter at the profile prompt keeps 8-role (eight agents, Lead block, agent key)', async () => {
    const fresh = createSandbox('solo-enter');
    try {
      const result = await fresh.run('install-native-harness.ts', ['--host', 'claude-code', '--scope', 'project', '--project', fresh.project], {
        steps: [ask('Install profile', ''), ...claudeCodeInstall('yes')],
      });
      assert.equal(result.code, 0, result.transcript);
      assert.match(result.stdout, /8-role: 8 agents \(Lead \+ 7 child roles\)/);
      for (const role of roles) assert.ok(existsSync(join(fresh.project, '.claude', 'agents', `${role}.md`)), role);
      assert.match(readFileSync(join(fresh.project, 'CLAUDE.md'), 'utf8'), /advanced-harness:lead:start/);
      assert.equal(JSON.parse(readFileSync(join(fresh.project, '.claude', 'settings.json'), 'utf8')).agent, 'lead');
    } finally {
      fresh.dispose();
    }
  });

  it('SMK-SOLO-03 an invalid profile answer is re-asked; a valid one then installs solo', async () => {
    const fresh = createSandbox('solo-retry');
    try {
      const result = await fresh.run('install-native-harness.ts', ['--host', 'claude-code', '--scope', 'project', '--project', fresh.project], {
        steps: [ask('Install profile', 'bogus'), ask('Install profile', 'solo'), ...soloSteps('yes')],
      });
      assert.equal(result.code, 0, result.transcript);
      assert.equal(existsSync(join(fresh.project, '.claude', 'agents')), false);
    } finally {
      fresh.dispose();
    }
  });

  it('SMK-SOLO-04 cancel at the confirmation writes nothing and creates no backups', async () => {
    const fresh = createSandbox('solo-cancel');
    try {
      const snapshot = tree(fresh.project);
      const result = await fresh.run('install-native-harness.ts', ['--host', 'claude-code', '--scope', 'project', '--project', fresh.project], {
        steps: soloSteps('no', 'solo'),
      });
      assert.equal(result.code, 1, result.transcript);
      assert.match(result.stdout, /Installation canceled by user\. No files written\./);
      assert.deepEqual(tree(fresh.project), snapshot);
      assert.equal(existsSync(fresh.recoveryDirectory), false, 'no backups or receipts');
    } finally {
      fresh.dispose();
    }
  });

  it('SMK-SOLO-05 blocked before any write: 5-role, global scope, and other hosts exit 2', async () => {
    const fresh = createSandbox('solo-blocked');
    try {
      const snapshot = tree(fresh.home);
      const cases: [string[], RegExp][] = [
        [['--host', 'claude-code', '--scope', 'project', '--project', fresh.project, '--profile', '5-role'], /not available on any host/],
        [['--host', 'claude-code', '--scope', 'global', '--profile', 'solo'], /only at project scope/],
        [['--host', 'codex', '--scope', 'global', '--profile', 'solo'], /only for Claude Code/],
      ];
      for (const [argv, message] of cases) {
        const result = await fresh.run('install-native-harness.ts', argv);
        assert.equal(result.code, 2, result.transcript);
        assert.match(result.transcript, message);
        assert.match(result.transcript, /No files were changed/);
      }
      assert.deepEqual(tree(fresh.home), snapshot, 'nothing written under the home');
      assert.equal(existsSync(fresh.recoveryDirectory), false, 'no receipts');
    } finally {
      fresh.dispose();
    }
  });

  it('SMK-SOLO-06 a preexisting CLAUDE.md keeps its content; uninstall restores it exactly', async () => {
    const fresh = createSandbox('solo-preexisting');
    try {
      writeFileSync(join(fresh.project, 'CLAUDE.md'), 'Hand note.\n');
      const result = await fresh.run('install-native-harness.ts', ['--host', 'claude-code', '--scope', 'project', '--project', fresh.project, '--profile', 'solo'], { steps: soloSteps('yes') });
      assert.equal(result.code, 0, result.transcript);
      assert.match(readFileSync(join(fresh.project, 'CLAUDE.md'), 'utf8'), /Hand note\./);
      const removed = await fresh.run('uninstall-native-harness.ts', ['--host', 'claude-code', '--scope', 'project', '--project', fresh.project], { steps: [ask('Type uninstall to continue', 'uninstall')] });
      assert.equal(removed.code, 0, removed.transcript);
      assert.equal(readFileSync(join(fresh.project, 'CLAUDE.md'), 'utf8'), 'Hand note.\n');
    } finally {
      fresh.dispose();
    }
  });

  it('SMK-SOLO-12 a global Claude Code harness install blocks the solo install with exit 2 and no writes (isolated home)', async () => {
    const fresh = createSandbox('solo-global');
    try {
      // The sandbox home stands in for the developer's home; the planted Lead file is what a global 8-role install leaves behind.
      mkdirSync(join(fresh.home, '.claude', 'agents'), { recursive: true });
      writeFileSync(join(fresh.home, '.claude', 'agents', 'lead.md'), '---\nname: lead\n---\n\nLead for this Claude Code project. Delegate only to the named child agents and follow the project AGENTS.md.\n');
      const projectSnapshot = tree(fresh.project);
      const result = await fresh.run('install-native-harness.ts', ['--host', 'claude-code', '--scope', 'project', '--project', fresh.project, '--profile', 'solo']);
      assert.equal(result.code, 2, result.transcript);
      assert.match(result.transcript, /a global Claude Code harness install was found/);
      assert.match(result.transcript, /harness:uninstall -- --host claude-code --scope global/);
      assert.deepEqual(tree(fresh.project), projectSnapshot, 'no project write');
      assert.equal(existsSync(fresh.recoveryDirectory), false, 'no backup or receipt');
    } finally {
      fresh.dispose();
    }
  });
});

describe('SMK-SOLO update, switching, doctor, and uninstall', () => {
  let box: Sandbox;
  const args = () => ['--host', 'claude-code', '--scope', 'project', '--project', box.project];

  before(() => {
    box = createSandbox('solo-lifecycle');
  });
  after(() => box.dispose());

  it('SMK-SOLO-07 install with --profile solo, then doctor reports the profile and is healthy', async () => {
    assert.equal((await box.run('install-native-harness.ts', [...args(), '--profile', 'solo'], { steps: soloSteps('yes') })).code, 0);
    const doctor = await box.run('diagnose-native-harness.ts', ['--host', 'claude-code', '--project', box.project]);
    assert.equal(doctor.code, 0, doctor.transcript);
    assert.match(doctor.stdout, /Profile: solo \(1 session agent, 0 child roles\)/);
    assert.match(doctor.stdout, /Status: HEALTHY/);
  });

  it('SMK-SOLO-08 doctor flags a harness-marked role file and a stray agent key; a user-owned role-path file is a warning only', async () => {
    mkdirSync(join(box.project, '.claude', 'agents'), { recursive: true });
    writeFileSync(join(box.project, '.claude', 'agents', 'operator.md'), '---\nname: operator\n---\n\nGenerated advanced-harness subagent. Tool availability is limited to the frontmatter tools list; tools not listed are unavailable by design.\n');
    const stray = await box.run('diagnose-native-harness.ts', ['--host', 'claude-code', '--project', box.project]);
    assert.match(stray.stdout, /NEEDS ATTENTION/);
    assert.match(stray.stdout, /operator\.md is a harness role file/);
    rmSync(join(box.project, '.claude', 'agents'), { recursive: true, force: true });
    // A file of the user's at a role path, with no harness marker, is loaded as a child agent but is not the harness's to remove (F4).
    mkdirSync(join(box.project, '.claude', 'agents'), { recursive: true });
    writeFileSync(join(box.project, '.claude', 'agents', 'reviewer.md'), 'My own reviewer notes.\n');
    const own = await box.run('diagnose-native-harness.ts', ['--host', 'claude-code', '--project', box.project]);
    assert.match(own.stdout, /Status: HEALTHY/);
    assert.match(own.stdout, /reviewer\.md exists but is not a harness file/);
    assert.doesNotMatch(own.stdout, /Remove it by hand/, 'no removal advice for a user file');
    assert.equal(readFileSync(join(box.project, '.claude', 'agents', 'reviewer.md'), 'utf8'), 'My own reviewer notes.\n');
    rmSync(join(box.project, '.claude', 'agents'), { recursive: true, force: true });
    const settingsPath = join(box.project, '.claude', 'settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(settingsPath, JSON.stringify({ ...settings, agent: 'lead' }, null, 2) + '\n');
    const keyed = await box.run('diagnose-native-harness.ts', ['--host', 'claude-code', '--project', box.project]);
    assert.match(keyed.stdout, /has an agent key; the solo profile writes none/);
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  });

  it('SMK-SOLO-09 switching profiles on update exits 2 with no writes to the project or the recovery directory', async () => {
    const snapshot = tree(box.project);
    const recoverySnapshot = tree(box.recoveryDirectory);
    const result = await box.run('update-native-harness.ts', [...args(), '--profile', '8-role']);
    assert.equal(result.code, 2, result.transcript);
    assert.match(result.transcript, /Profile switching not yet supported; uninstall, then install with --profile 8-role/);
    assert.deepEqual(tree(box.project), snapshot, 'no project write');
    assert.deepEqual(tree(box.recoveryDirectory), recoverySnapshot, 'no backup or receipt write');
  });

  it('SMK-SOLO-10 update without --profile keeps the recorded solo profile and never prompts for one', async () => {
    // The Claude Code update asks the same opt-in hook question as install (shared adapter path). After SMK-SOLO-08 the files match
    // the recorded install again, so no change is needed and the update exits 0 without the confirmation prompt.
    const result = await box.run('update-native-harness.ts', args(), { steps: [ask('Install opt-in local Git hook', 'no')] });
    assert.equal(result.code, 0, result.transcript);
    assert.match(result.transcript, /Profile: solo/);
    assert.equal(result.transcript.includes('Install profile'), false, 'update never asks for a profile');
    assert.equal(existsSync(join(box.project, '.claude', 'agents')), false, 'still no role agents');
  });

  it('SMK-SOLO-11 receipt-backed uninstall removes the solo footprint', async () => {
    const result = await box.run('uninstall-native-harness.ts', args(), { steps: [ask('Type uninstall to continue', 'uninstall')] });
    assert.equal(result.code, 0, result.transcript);
    assert.equal(existsSync(join(box.project, 'CLAUDE.md')), false, 'CLAUDE.md created by the solo install is removed');
    assert.equal(existsSync(join(box.project, '.claude', 'settings.json')), false, 'settings.json removed');
  });
});
