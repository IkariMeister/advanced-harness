// SMK-CC / SMK-AG: Claude Code and Antigravity project install → doctor (→ uninstall gap) in an isolated home.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSandbox, repoRoot, tree, type Sandbox } from './support/sandbox.ts';
import { antigravityInstall, ask, claudeCodeInstall, roles } from './support/steps.ts';

const commands = ['address-pr-feedback', 'assess-debt', 'document-agents', 'grill-me', 'pr-merged', 'report-defect', 'review-pr', 'start-issue'];
const headCommit = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();

// Recursively collects native-install receipts for one host from the recovery directory.
function receiptsFor(directory: string, host: string): { version?: number; harnessVersion?: { version: string; commit: string } }[] {
  const found: { version?: number; harnessVersion?: { version: string; commit: string } }[] = [];
  if (!existsSync(directory)) return found;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...receiptsFor(path, host));
    else if (/^native-install-.*\.json$/.test(entry.name)) {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as { host?: string; version?: number; harnessVersion?: { version: string; commit: string } };
      if (raw.host === host) found.push(raw);
    }
  }
  return found;
}

describe('SMK-CC Claude Code project lifecycle (non-TTY piped answers)', () => {
  let box: Sandbox;
  let pristine: Map<string, string>;
  const args = () => ['--host', 'claude-code', '--scope', 'project', '--project', box.project];
  before(() => { box = createSandbox('claude'); pristine = tree(box.project); });
  after(() => box.dispose());

  it('SMK-CC-01 Enter at the install confirmation cancels with no writes', async () => {
    const result = await box.run('install-native-harness.ts', [...args(), '--profile', '8-role'], { steps: claudeCodeInstall('') });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /Installation canceled by user\. No files written\./);
    assert.deepEqual(tree(box.project), pristine);
    assert.equal(existsSync(box.recoveryDirectory), false);
  });

  it('SMK-CC-02 install with one selected MCP server deploys CLAUDE.md, settings, eight agents, and eight commands; External-only MCP; Operator Bash and advisory denies (ADR-005); AGENTS.md preserved', async () => {
    const result = await box.run('install-native-harness.ts', [...args(), '--profile', '8-role'], { steps: claudeCodeInstall('yes', 'no', { servers: 'github', allow: 'mcp__github__get_*' }) });
    assert.equal(result.code, 0, result.transcript);
    assert.match(result.stdout, /Harness version: \d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)? \([0-9a-f]{40}\)/);
    assert.ok(receiptsFor(box.recoveryDirectory, 'claude-code').some(r => r.harnessVersion?.commit === headCommit()), 'receipt stamped with the checkout commit');
    assert.ok(receiptsFor(box.recoveryDirectory, 'claude-code').some(r => r.version === 3), 'Claude Code receipt is version 3 (#279)');
    const claudeMcpReceipts = receiptsFor(box.recoveryDirectory, 'claude-code') as { version?: number; claudeMcp?: { servers: string[]; allow: string[] } }[];
    assert.deepEqual(claudeMcpReceipts.find(r => r.version === 3)?.claudeMcp, { servers: ['github'], allow: ['mcp__github__get_*'] }, 'receipt claudeMcp is the normalized selection');
    const externalTools = /^tools: (.*)$/m.exec(readFileSync(join(box.project, '.claude', 'agents', 'external.md'), 'utf8'))?.[1] ?? '';
    assert.ok(externalTools.includes('mcp__github__*'), 'External gets the selected server prefix');
    for (const role of roles.filter(role => role !== 'external')) {
      const disallowed = (/^disallowedTools: (.*)$/m.exec(readFileSync(join(box.project, '.claude', 'agents', `${role}.md`), 'utf8'))?.[1] ?? '').split(', ');
      assert.ok(disallowed.includes('mcp__*'), `${role} disallows mcp__*`);
    }
    assert.ok(!(/^tools: (.*)$/m.exec(readFileSync(join(box.project, '.claude', 'agents', 'operator.md'), 'utf8'))?.[1] ?? '').includes('mcp__'), 'Operator has no MCP tools');
    assert.deepEqual(JSON.parse(readFileSync(join(box.project, '.claude', 'settings.json'), 'utf8')).permissions?.allow, ['mcp__github__get_*'], 'only the typed read-only allow rule is written');
    assert.match(readFileSync(join(box.project, 'CLAUDE.md'), 'utf8'), /advanced-harness:lead:start/);
    const settings = JSON.parse(readFileSync(join(box.project, '.claude', 'settings.json'), 'utf8'));
    assert.equal(settings.agent, 'lead');
    assert.ok(JSON.stringify(settings.permissions?.deny ?? []).includes('gh pr merge'), 'gh pr merge is denied');
    for (const role of roles) assert.ok(existsSync(join(box.project, '.claude', 'agents', `${role}.md`)), role);
    for (const command of commands) assert.ok(existsSync(join(box.project, '.claude', 'commands', `${command}.md`)), command);
    assert.ok(existsSync(join(box.project, '.claude', 'skills', 'harness-procedure-documentation-impact', 'SKILL.md')), 'canonical procedure skill installed separately from workflow commands');
    // ADR-005: Operator alone has Bash; its fetch upload-pack/-u denies are project settings, and its remote Git and gh denies are instruction only.
    const toolsOf = (role: string) => (/^tools: (.*)$/m.exec(readFileSync(join(box.project, '.claude', 'agents', `${role}.md`), 'utf8'))?.[1] ?? '').split(', ');
    assert.ok(toolsOf('operator').includes('Bash'), 'Operator tools include Bash');
    for (const role of ['implementer', 'reviewer', 'qa']) assert.ok(!toolsOf(role).includes('Bash'), `${role} tools exclude Bash`);
    for (const rule of ['Bash(git fetch *--upl*)', 'Bash(git fetch -u*)', 'Bash(git fetch * -u*)']) assert.ok(settings.permissions.deny.includes(rule), rule);
    for (const rule of ['Bash(gh *)', 'Bash(git push *)', 'Bash(git pull *)', 'Bash(git clone *)']) assert.ok(!settings.permissions.deny.includes(rule), `${rule} is advisory, not a settings rule`);
    const advisoryAt = result.stdout.indexOf('Advisory on Claude Code (instruction only, not enforced):');
    assert.ok(advisoryAt >= 0, 'advisory header printed');
    assert.ok(result.stdout.indexOf('Type yes to install') > advisoryAt, 'advisory printed before the Type yes prompt');
    assert.equal(readFileSync(join(box.project, 'AGENTS.md'), 'utf8'), pristine.get('AGENTS.md'));
    assert.deepEqual(box.openCodeCalls(), []);
  });

  it('SMK-CC-03 doctor reports the Claude Code footprint as healthy', async () => {
    const result = await box.run('diagnose-native-harness.ts', ['--host', 'claude-code', '--project', box.project]);
    assert.equal(result.code, 0, result.transcript);
    assert.match(result.stdout, /Status: HEALTHY \(Installed: Yes\)/);
  });

  it('SMK-CC-04 receipt-backed uninstall removes the Claude Code footprint and restores AGENTS.md', async () => {
    const result = await box.run('uninstall-native-harness.ts', args(), { steps: [ask('Type uninstall to continue', 'uninstall')] });
    assert.equal(result.code, 0, result.transcript);
    for (const role of roles) assert.equal(existsSync(join(box.project, '.claude', 'agents', `${role}.md`)), false, role);
    for (const command of commands) assert.equal(existsSync(join(box.project, '.claude', 'commands', `${command}.md`)), false, command);
    assert.equal(existsSync(join(box.project, '.claude', 'skills', 'harness-procedure-documentation-impact', 'SKILL.md')), false, 'installer-created procedure skill removed');
    assert.equal(existsSync(join(box.project, '.claude', 'settings.json')), false, 'settings.json');
    assert.equal(existsSync(join(box.project, 'CLAUDE.md')), false, 'CLAUDE.md');
    assert.equal(readFileSync(join(box.project, 'AGENTS.md'), 'utf8'), pristine.get('AGENTS.md'));
  });
});

describe('SMK-CC edited CLAUDE.md uninstall (non-TTY piped answers)', () => {
  let box: Sandbox;
  const args = () => ['--host', 'claude-code', '--scope', 'project', '--project', box.project];
  const claudeMd = () => join(box.project, 'CLAUDE.md');
  before(() => { box = createSandbox('claude-edited'); });
  after(() => box.dispose());

  it('SMK-CC-05 cancel keeps the edited file, then uninstall removes only the harness block', async () => {
    assert.equal((await box.run('install-native-harness.ts', [...args(), '--profile', '8-role'], { steps: claudeCodeInstall('yes') })).code, 0);
    writeFileSync(claudeMd(), `${readFileSync(claudeMd(), 'utf8')}\nHand edit.\n`);
    const reviewed = tree(box.project);
    const cancelled = await box.run('uninstall-native-harness.ts', args(), { steps: [ask('Type uninstall to continue', '')] });
    assert.equal(cancelled.code, 0, cancelled.transcript);
    assert.match(cancelled.stdout, /remove harness block; keep your edits/);
    assert.deepEqual(tree(box.project), reviewed);
    const result = await box.run('uninstall-native-harness.ts', args(), { steps: [ask('Type uninstall to continue', 'uninstall')] });
    assert.equal(result.code, 0, result.transcript);
    assert.equal(readFileSync(claudeMd(), 'utf8'), 'Hand edit.\n');
  });

  it('SMK-CC-06 an edited harness block blocks uninstall before the prompt with no writes', async () => {
    assert.equal((await box.run('install-native-harness.ts', [...args(), '--profile', '8-role'], { steps: claudeCodeInstall('yes') })).code, 0);
    writeFileSync(claudeMd(), readFileSync(claudeMd(), 'utf8').replace('<!-- advanced-harness:lead:end -->', 'changed\n<!-- advanced-harness:lead:end -->'));
    const reviewed = tree(box.project);
    const result = await box.run('uninstall-native-harness.ts', args());
    assert.equal(result.code, 1, result.transcript);
    assert.match(result.transcript, /harness block edited or missing/);
    assert.deepEqual(tree(box.project), reviewed);
  });
});

describe('SMK-CC MCP none install (non-TTY piped answers)', () => {
  let box: Sandbox;
  const args = () => ['--host', 'claude-code', '--scope', 'project', '--project', box.project];
  const frontmatterList = (role: string, key: 'tools' | 'disallowedTools') => (new RegExp(`^${key}: (.*)$`, 'm').exec(readFileSync(join(box.project, '.claude', 'agents', `${role}.md`), 'utf8'))?.[1] ?? '').split(', ');
  before(() => { box = createSandbox('claude-mcp-none'); });
  after(() => box.dispose());

  it('SMK-CC-07 MCP prompt answered none: External has no mcp__ tools, every other role denies mcp__*, no mcp__ allow rules, receipt version 3 with no MCP selection', async () => {
    const result = await box.run('install-native-harness.ts', [...args(), '--profile', '8-role'], { steps: claudeCodeInstall('yes', 'no', { servers: 'none' }) });
    assert.equal(result.code, 0, result.transcript);
    assert.match(result.stdout, /External MCP \(normalized\): none \(no MCP server selected\)/);
    assert.ok(!frontmatterList('external', 'tools').some(tool => tool.startsWith('mcp__')), 'External tools contain no mcp__ entry');
    for (const role of roles.filter(role => role !== 'external')) assert.ok(frontmatterList(role, 'disallowedTools').includes('mcp__*'), `${role} disallows mcp__*`);
    const settings = JSON.parse(readFileSync(join(box.project, '.claude', 'settings.json'), 'utf8'));
    assert.deepEqual((settings.permissions?.allow ?? []).filter((rule: string) => rule.startsWith('mcp__')), [], 'no mcp__ allow rules');
    const receipts = receiptsFor(box.recoveryDirectory, 'claude-code') as { version?: number; claudeMcp?: { servers: string[]; allow: string[] } }[];
    assert.equal(receipts.length, 1, 'one Claude Code receipt');
    assert.equal(receipts[0]!.version, 3, 'Claude Code receipt is version 3 (#279)');
    const mcp = receipts[0]!.claudeMcp;
    assert.ok(mcp === undefined || (mcp.servers.length === 0 && mcp.allow.length === 0), 'receipt records no MCP selection');
  });
});

describe('SMK-CC edited settings.json uninstall (non-TTY piped answers)', () => {
  let box: Sandbox;
  const args = () => ['--host', 'claude-code', '--scope', 'project', '--project', box.project];
  const settingsPath = () => join(box.project, '.claude', 'settings.json');
  before(() => { box = createSandbox('claude-settings-edited'); });
  after(() => box.dispose());

  it('SMK-CC-08 an edit to settings.json after install is kept; uninstall removes only the harness entries (#295)', async () => {
    assert.equal((await box.run('install-native-harness.ts', [...args(), '--profile', '8-role'], { steps: claudeCodeInstall('yes', 'no', { servers: 'github', allow: 'mcp__github__get_*' }) })).code, 0);
    const edited = JSON.parse(readFileSync(settingsPath(), 'utf8')) as Record<string, unknown>;
    edited.editorHint = true;
    writeFileSync(settingsPath(), JSON.stringify(edited, null, 2) + '\n');
    const result = await box.run('uninstall-native-harness.ts', args(), { steps: [ask('Type uninstall to continue', 'uninstall')] });
    assert.equal(result.code, 0, result.transcript);
    assert.match(result.stdout, /settings\.json: remove harness entries; keep your edits/);
    assert.deepEqual(JSON.parse(readFileSync(settingsPath(), 'utf8')), { editorHint: true });
  });
});

describe('SMK-AG edited AGENTS.md uninstall (non-TTY piped answers)', () => {
  let box: Sandbox;
  const args = () => ['--host', 'antigravity', '--scope', 'project', '--project', box.project];
  before(() => { box = createSandbox('antigravity-edited'); });
  after(() => box.dispose());

  it('SMK-AG-06 uninstall removes the model-preference block and keeps edits to AGENTS.md', async () => {
    assert.equal((await box.run('install-native-harness.ts', args(), { steps: antigravityInstall('yes') })).code, 0);
    const agents = join(box.project, 'AGENTS.md');
    assert.match(readFileSync(agents, 'utf8'), /advanced-harness:model-preferences:start/);
    writeFileSync(agents, `Hand edit.\n\n${readFileSync(agents, 'utf8')}`);
    const result = await box.run('uninstall-native-harness.ts', args(), { steps: [ask('Type uninstall to continue', 'uninstall')] });
    assert.equal(result.code, 0, result.transcript);
    const text = readFileSync(agents, 'utf8');
    assert.ok(text.startsWith('Hand edit.\n'), text);
    assert.doesNotMatch(text, /advanced-harness:model-preferences/);
  });
});

describe('SMK-AG Antigravity project lifecycle (non-TTY piped answers)', () => {
  let box: Sandbox;
  let pristine: Map<string, string>;
  const args = () => ['--host', 'antigravity', '--scope', 'project', '--project', box.project];
  before(() => { box = createSandbox('antigravity'); pristine = tree(box.project); });
  after(() => box.dispose());

  it('SMK-AG-01 answering no at the install confirmation cancels with no writes', async () => {
    const result = await box.run('install-native-harness.ts', args(), { steps: antigravityInstall('no') });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /Installation canceled by user\. No files written\./);
    assert.deepEqual(tree(box.project), pristine);
  });

  it('SMK-AG-02 Enter at the confirmation (default no) cancels with no writes', async () => {
    const result = await box.run('install-native-harness.ts', args(), { steps: antigravityInstall('') });
    assert.equal(result.code, 1, result.transcript);
    assert.match(result.stdout, /\(yes\/no\) \[no\]: /);
    assert.match(result.stdout, /Installation canceled by user\. No files written\./);
    assert.deepEqual(tree(box.project), pristine);
  });

  it('SMK-AG-03 install deploys rules, skills, merge guard hook, and MCP config; preferences go to AGENTS.md', async () => {
    const result = await box.run('install-native-harness.ts', args(), { steps: antigravityInstall('yes') });
    assert.equal(result.code, 0, result.transcript);
    assert.match(result.stdout, /Harness version: \d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)? \([0-9a-f]{40}\)/);
    assert.ok(receiptsFor(box.recoveryDirectory, 'antigravity').some(r => r.harnessVersion?.commit === headCommit()), 'receipt stamped with the checkout commit');
    const agents = join(box.project, '.agents');
    assert.ok(existsSync(join(agents, 'rules', 'advanced-harness-lead.md')));
    for (const role of ['operator', 'external', 'researcher', 'planner', 'implementer', 'reviewer', 'qa']) {
      assert.ok(existsSync(join(agents, 'agents', `${role}.md`)), `agent ${role}`);
    }
    for (const command of commands) assert.ok(existsSync(join(agents, 'skills', command, 'SKILL.md')), command);
    assert.ok(existsSync(join(agents, 'skills', 'harness-procedure-documentation-impact', 'SKILL.md')), 'canonical procedure skill does not replace workflow skills');
    assert.ok(existsSync(join(agents, 'scripts', 'antigravity-merge-guard.mjs')));
    assert.match(readFileSync(join(agents, 'hooks.json'), 'utf8'), /antigravity-merge-guard/);
    assert.ok(readFileSync(join(box.project, 'AGENTS.md'), 'utf8').startsWith(pristine.get('AGENTS.md')!.trimEnd()), 'original AGENTS.md content preserved');
  });

  it('SMK-AG-04 doctor reports the Antigravity footprint as installed', async () => {
    const result = await box.run('diagnose-native-harness.ts', ['--host', 'antigravity', '--project', box.project]);
    assert.equal(result.code, 0, result.transcript);
    assert.match(result.stdout, /Installed: Yes/);
  });

  it('SMK-AG-05 receipt-backed uninstall removes the Antigravity footprint and restores AGENTS.md', async () => {
    const result = await box.run('uninstall-native-harness.ts', args(), { steps: [ask('Type uninstall to continue', 'uninstall')] });
    assert.equal(result.code, 0, result.transcript);
    const agents = join(box.project, '.agents');
    assert.equal(existsSync(join(agents, 'rules', 'advanced-harness-lead.md')), false, 'lead rule');
    for (const role of ['operator', 'external', 'researcher', 'planner', 'implementer', 'reviewer', 'qa']) {
      assert.equal(existsSync(join(agents, 'agents', `${role}.md`)), false, `agent ${role}`);
    }
    for (const command of commands) assert.equal(existsSync(join(agents, 'skills', command, 'SKILL.md')), false, command);
    assert.equal(existsSync(join(agents, 'skills', 'harness-procedure-documentation-impact', 'SKILL.md')), false, 'installer-created procedure skill removed');
    assert.equal(existsSync(join(agents, 'scripts', 'antigravity-merge-guard.mjs')), false, 'merge guard script');
    assert.equal(existsSync(join(agents, 'hooks.json')), false, 'hooks.json');
    assert.equal(existsSync(join(agents, 'mcp_config.json')), false, 'mcp_config.json');
    assert.equal(readFileSync(join(box.project, 'AGENTS.md'), 'utf8'), pristine.get('AGENTS.md'));
  });
});
