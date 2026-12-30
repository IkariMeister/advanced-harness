import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempRoot } from './temp-directory.ts';
import {
  FIVE_ROLE_UNAVAILABLE,
  formatProfileSummary,
  parseInstallProfile,
  presetModuleSelection,
  profileAvailability,
  profileBlockReason,
  askInstallProfile,
  type InstallModuleSelection,
} from '../src/install-modules.ts';
import { claudeTarget, planClaudeDeployment } from '../src/claude-code-adapter.ts';
import { emptyClaudeMcpSelection } from '../src/claude-mcp.ts';
import { compileClaudeSoloBlock, soloEnforcedLines, soloInstructionOnlyLines } from '../src/solo-profile.ts';
import {
  claudeMarkers,
  claudeSettingsDeny,
  claudeSoloMarkers,
  extractClaudeLeadBlock,
  mergeClaudeMemory,
  mergeClaudeSettingsWithOwnership,
} from '../src/claude-code-compiler.ts';
import { CLAUDE_SOLO_DISCLOSURES, HOST_CAPABILITIES } from '../src/host-registry.ts';
import { claudeSoloPermissionRow, formatHostPermissionRow } from '../src/host-permission-capabilities.ts';
import { profileOfReceipt } from '../src/receipt-lineage.ts';

const withModules = (modules: InstallModuleSelection['modules']): InstallModuleSelection => ({ preset: 'custom', modules });

test('profile availability: solo only for Claude Code at project scope; 8-role everywhere; 5-role never', () => {
  const claudeProject = profileAvailability('claude-code', 'project');
  assert.equal(claudeProject.find(p => p.id === 'solo')?.available, true);
  assert.equal(claudeProject.find(p => p.id === 'solo')?.agentCount, 1);
  assert.equal(claudeProject.find(p => p.id === '8-role')?.agentCount, 8);
  assert.equal(claudeProject.find(p => p.id === '5-role')?.available, false);
  assert.equal(profileAvailability('claude-code', 'global').find(p => p.id === 'solo')?.available, false);
  for (const host of ['opencode', 'antigravity', 'codex', 'cursor'] as const) {
    for (const scope of ['project', 'global'] as const) {
      assert.equal(profileAvailability(host, scope).find(p => p.id === 'solo')?.available, false, `${host} ${scope}`);
      assert.equal(profileAvailability(host, scope).find(p => p.id === '8-role')?.available, true, `${host} ${scope}`);
    }
  }
});

test('profile block reasons name the blocked combination and never block 8-role', () => {
  assert.equal(profileBlockReason('8-role', 'opencode', 'global'), undefined);
  assert.equal(profileBlockReason('solo', 'claude-code', 'project'), undefined);
  assert.match(profileBlockReason('solo', 'claude-code', 'global') ?? '', /only at project scope/);
  assert.match(profileBlockReason('solo', 'codex', 'project') ?? '', /only for Claude Code/);
  assert.equal(profileBlockReason('5-role', 'claude-code', 'project'), FIVE_ROLE_UNAVAILABLE);
});

test('--profile parsing: solo and 8-role accepted; 5-role refused by name; unknown values refused; omitted stays undefined', () => {
  assert.equal(parseInstallProfile('solo'), 'solo');
  assert.equal(parseInstallProfile(' 8-ROLE '), '8-role');
  assert.throws(() => parseInstallProfile('5-role'), new RegExp(FIVE_ROLE_UNAVAILABLE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.throws(() => parseInstallProfile('team'), /Invalid --profile/);
});

test('summaries show the real agent counts', () => {
  assert.equal(formatProfileSummary('8-role'), '8-role: 8 agents (Lead + 7 child roles)');
  assert.equal(formatProfileSummary('solo'), 'solo: 1 session agent, 0 child roles');
});

test('the install prompt keeps 8-role on Enter, accepts solo, and re-asks invalid answers', async () => {
  const notices: string[] = [];
  const answers = ['nope', 'solo'];
  const chosen = await askInstallProfile(async () => answers.shift() ?? '', message => notices.push(message));
  assert.equal(chosen, 'solo');
  assert.equal(notices.length, 1);
  assert.equal(await askInstallProfile(async () => ''), '8-role');
});

test('solo CLAUDE.md block: approval gates, human-only merge, self-review disclaimer, and no Reviewer rubric copy', () => {
  const block = compileClaudeSoloBlock(presetModuleSelection('standard'), 'node preflight.ts');
  assert.match(block, /^## Advanced Harness solo profile/m);
  assert.match(block, /Conversational approval gates/);
  assert.match(block, /gh pr merge` is denied in `\.claude\/settings\.json`/);
  assert.match(block, /does not replace independent review/);
  assert.match(block, /"you, with the human's approval"/);
  assert.match(block, /Enforced by Claude Code settings/);
  assert.match(block, /Instruction only \(not enforced\)/);
  assert.ok(!/Reviewer rubric|verdict:/i.test(block), 'no Reviewer rubric copy');
  assert.ok(soloEnforcedLines.length > 0 && soloInstructionOnlyLines.length > 0);
});

test('solo enforced claims match the project deny list: listed destructive forms are denied, bundled short force flags are not', () => {
  for (const rule of ['Bash(gh pr merge)', 'Bash(git reset --hard)', 'Bash(git clean)', 'Bash(git push --force)', 'Bash(git push -f)', 'Bash(git push * --force-with-lease*)', 'Bash(git push * +*)', 'Bash(git fetch -u*)']) {
    assert.ok(claudeSettingsDeny.includes(rule), `deny list includes ${rule}`);
  }
  assert.ok(!claudeSettingsDeny.some(rule => rule.includes('-uf')), 'no deny rule matches bundled short force flags such as git push -uf');
  assert.ok(soloEnforcedLines.some(line => /force pushes in the listed forms/.test(line)), 'the enforced line names the listed forms');
  assert.ok(soloInstructionOnlyLines.some(line => /git push -uf/.test(line) && /residual gap/.test(line)), 'the residual gap is instruction only');
  const block = compileClaudeSoloBlock(withModules([]), 'node preflight.ts');
  assert.match(block, /destructive Git, and force pushes in the listed forms \(--force, -f, --force-with-lease, \+refspec\) are denied/);
});

test('solo block rules are gated by modules; preflight line only with the preflight module', () => {
  const none = compileClaudeSoloBlock(withModules([]), 'node preflight.ts');
  assert.ok(!/Canonical checkout/.test(none));
  assert.ok(!/- Memory:/.test(none));
  assert.ok(!/Preflight: run/.test(none));
  const git = compileClaudeSoloBlock(withModules(['git']), 'node preflight.ts');
  assert.match(git, /Canonical checkout/);
  const memory = compileClaudeSoloBlock(withModules(['memory']), 'node preflight.ts');
  assert.match(memory, /- Memory:/);
  const preflight = compileClaudeSoloBlock(withModules(['preflight']), 'node preflight.ts');
  assert.match(preflight, /Preflight: run `node preflight\.ts`/);
});

test('solo block uses its own markers and the AGENTS.md reference is written only into CLAUDE.md', () => {
  const block = compileClaudeSoloBlock(withModules([]), 'node preflight.ts');
  const created = mergeClaudeMemory(undefined, block, true, claudeSoloMarkers);
  assert.ok(created.includes(claudeSoloMarkers.start) && created.includes(claudeSoloMarkers.end));
  assert.ok(created.includes('@AGENTS.md'));
  assert.ok(extractClaudeLeadBlock(created, claudeSoloMarkers)?.includes('## Advanced Harness solo profile'));
  assert.equal(extractClaudeLeadBlock(created, claudeMarkers), undefined);
});

test('solo and 8-role markers fail closed when the other profile is already present', () => {
  const soloText = mergeClaudeMemory(undefined, compileClaudeSoloBlock(withModules([]), 'node preflight.ts'), true, claudeSoloMarkers);
  assert.throws(() => mergeClaudeMemory(soloText, 'lead block', true, claudeMarkers));
  const leadText = mergeClaudeMemory(undefined, 'lead block', true, claudeMarkers);
  assert.throws(() => mergeClaudeMemory(leadText, compileClaudeSoloBlock(withModules([]), 'node preflight.ts'), true, claudeSoloMarkers));
});

test('solo settings merge writes no agent key and the same deny and ask rules as 8-role', () => {
  const solo = JSON.parse(mergeClaudeSettingsWithOwnership(undefined, undefined, undefined, 'solo').text) as Record<string, unknown>;
  const eight = JSON.parse(mergeClaudeSettingsWithOwnership(undefined, undefined, undefined, '8-role').text) as Record<string, unknown>;
  assert.equal(solo.agent, undefined, 'solo writes no agent key');
  assert.equal(eight.agent, 'lead', '8-role keeps the lead agent key');
  assert.deepEqual(solo.permissions, eight.permissions, 'deny and ask rules are identical to 8-role');
  assert.ok(JSON.stringify((solo.permissions as { deny: string[] }).deny).includes('gh pr merge'));
});

test('solo settings merge throws before any write when an agent key already exists', () => {
  assert.throws(() => mergeClaudeSettingsWithOwnership('{"agent":"lead"}', undefined, undefined, 'solo'), /already sets an agent key/);
  assert.throws(() => mergeClaudeSettingsWithOwnership('{"agent":"other"}', undefined, undefined, 'solo'), /already sets an agent key/);
});

test('a receipt with no recorded profile is read as 8-role', () => {
  assert.equal(profileOfReceipt(undefined), '8-role');
});

test('every project path planned for solo and 8-role is covered by claude-code configLocations (F8)', () => {
  // The planned paths come from the planner itself, so a new deployment path fails here until configLocations covers it.
  const tempProject = makeTempRoot('claude-footprint-');
  try {
    const locations = HOST_CAPABILITIES['claude-code'].configLocations.project;
    const agentsDir = fileURLToPath(new URL('../agents/', import.meta.url));
    const commandsDir = fileURLToPath(new URL('../commands/', import.meta.url));
    for (const profile of ['solo', '8-role'] as const) {
      const plan = planClaudeDeployment(claudeTarget('project', tempProject), agentsDir, commandsDir, [], undefined, emptyClaudeMcpSelection(), { kind: 'fresh' }, 'node preflight.ts', presetModuleSelection('standard'), profile);
      const planned = [
        ...plan.files.map(file => file.relativePath),
        ...plan.skills.map(file => relative(tempProject, file.path).split(sep).join('/')),
      ];
      assert.ok(planned.includes('CLAUDE.md') && planned.includes('.claude/settings.json'), `${profile} plans CLAUDE.md and settings.json`);
      for (const rel of planned) {
        assert.ok(locations.some(loc => rel === loc || rel.startsWith(`${loc}/`)), `${profile}: configLocations covers ${rel}`);
      }
    }
  } finally {
    rmSync(tempProject, { recursive: true, force: true });
  }
});

test('solo disclosures state the lost separation of duties and that no parity is claimed', () => {
  const text = CLAUDE_SOLO_DISCLOSURES.join('\n');
  assert.match(text, /Separation of duties is lost/);
  assert.match(text, /no parity is claimed|not verified against 8-role parity/);
});

test('the solo permission row keeps unsupported and unverified statuses and formats with the solo anchor', () => {
  const lines = formatHostPermissionRow(claudeSoloPermissionRow);
  assert.ok(lines.some(line => line.includes('claude-code solo')));
  assert.ok(lines.some(line => line.includes('#claude-code-solo-profile')));
  assert.equal(claudeSoloPermissionRow.capabilities.roleCommands.status, 'unsupported');
});
