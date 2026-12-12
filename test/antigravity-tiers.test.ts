import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempRoot } from './temp-directory.ts';
import { diagnoseAntigravity, installAntigravity as installAntigravityWithoutStamp, installedAntigravityTiers } from '../src/antigravity-adapter.ts';
import { antigravityChildRoles, parseAntigravityLeadRuleTiers, parseAntigravitySubagentFrontmatter } from '../src/antigravity-compiler.ts';
import { createSuccessorReceipt, discoverReceiptChain, finalizeSuccessor, writePendingSuccessor } from '../src/receipt-lineage.ts';
import { runUpdateFlow } from '../src/update-cli-flow.ts';
import { readSourceVersion, toVersionStamp } from '../src/harness-version.ts';
import type { Ask } from '../src/native-installer.ts';

const rolesDir = fileURLToPath(new URL('../agents/', import.meta.url));
const commandsDir = fileURLToPath(new URL('../commands/', import.meta.url));
// Direct installs carry the stamp that the install and update flows compute from this checkout (ADR-014 D3).
const testHarnessVersion = toVersionStamp(readSourceVersion(fileURLToPath(new URL('..', import.meta.url))));
const installAntigravity = (options: Parameters<typeof installAntigravityWithoutStamp>[0]) => installAntigravityWithoutStamp({ harnessVersion: testHarnessVersion, ...options });

const tierPrompt = (question: string) => /^(\w+): Antigravity model tier \(/.exec(question)?.[1];

function sandbox(t: { after(fn: () => void): void }) {
  const root = makeTempRoot('ag-tiers-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const home = join(root, 'home');
  mkdirSync(project);
  mkdirSync(home);
  const recovery = join(root, 'recovery');
  return {
    root,
    project,
    home,
    recovery,
    rule: join(project, '.agents', 'rules', 'advanced-harness-lead.md'),
    agent: (role: string) => join(project, '.agents', 'agents', `${role}.md`),
  };
}

function installedTiersFromAgents(box: ReturnType<typeof sandbox>): Record<string, string | undefined> {
  return Object.fromEntries(
    antigravityChildRoles.map(role => [role, parseAntigravitySubagentFrontmatter(readFileSync(box.agent(role), 'utf8'))?.model])
  );
}

/** Answers tier prompts from `tiers` (Enter otherwise), accepts other suggestions, and confirms with `confirmation`. */
function answers(tiers: Record<string, string> = {}, confirmation = 'yes', extra: (question: string) => string | undefined = () => undefined) {
  const prompts: string[] = [];
  const suggestions: Record<string, string | undefined> = {};
  const ask: Ask = async (question, suggested) => {
    prompts.push(question);
    const custom = extra(question);
    if (custom !== undefined) return custom;
    const role = tierPrompt(question);
    if (role) { suggestions[role] = suggested; return tiers[role] ?? ''; }
    if (question.startsWith('Type yes to install the Antigravity')) return confirmation;
    return suggested ?? '';
  };
  return { ask, prompts, suggestions };
}

async function install(box: ReturnType<typeof sandbox>, ask: Ask, output: string[] = [], errors: string[] = []) {
  return installAntigravity({
    scope: 'project', project: box.project, home: box.home, recoveryDirectory: box.recovery,
    agentsDirectory: rolesDir, commandsDirectory: commandsDir,
    ask, output: message => output.push(message), error: message => errors.push(message),
  });
}

test('child tiers accept a listed number or a tier name, Lead is not prompted, and the subagent frontmatter records them', async t => {
  const box = sandbox(t);
  const output: string[] = [];
  const { ask, prompts } = answers({ planner: '3', reviewer: 'inherit', qa: 'pro' });
  assert.equal(await install(box, ask, output), 0);
  assert.deepEqual(installedTiersFromAgents(box), {
    operator: 'flash_lite', external: 'flash_lite', researcher: 'flash', planner: 'flash', implementer: 'flash', reviewer: 'inherit', qa: 'pro',
  });
  assert.equal(prompts.some(question => tierPrompt(question) === 'lead'), false);
  assert.ok(output.some(line => /Exact per-role model binding and model discovery are unsupported/.test(line)));
  assert.ok(output.includes('\nRole tiers (harness-configured tiers; exact-ID Antigravity host acceptance and routing unverified):'));
  assert.ok(output.includes('  lead: inherit (session model)'));
  assert.ok(output.includes('  qa (harness-configured tier pro, not changed by preferences; exact-ID host acceptance and routing unverified): unconfigured'));
  const doctor = await diagnoseAntigravity({ project: box.project, home: box.home });
  assert.ok(doctor.notes.some(note => note.includes('planner=flash') && note.includes('qa=pro')), doctor.notes.join('\n'));
});

test('a rerun suggests installed tiers; Enter keeps them with no writes, and a change rewrites only the changed subagent', async t => {
  const box = sandbox(t);
  assert.equal(await install(box, answers({ planner: 'flash' }).ask), 0);
  const skill = join(box.project, '.agents', 'skills', 'start-issue', 'SKILL.md');
  const skillBefore = readFileSync(skill, 'utf8');
  const plannerBefore = readFileSync(box.agent('planner'), 'utf8');

  const keep = answers();
  const keepOutput: string[] = [];
  assert.equal(await install(box, keep.ask, keepOutput), 0);
  assert.equal(keep.suggestions.planner, 'flash');
  assert.equal(keep.suggestions.reviewer, 'pro');
  assert.ok(keepOutput.includes('  .agents/rules/advanced-harness-lead.md (current (up to date))'));
  assert.ok(keepOutput.includes('  .agents/agents/planner.md (current (up to date))'));

  const changeOutput: string[] = [];
  assert.equal(await install(box, answers({ implementer: 'pro' }).ask, changeOutput), 0);
  assert.ok(changeOutput.includes('  .agents/agents/implementer.md (update)'));
  assert.ok(changeOutput.includes('  .agents/rules/advanced-harness-lead.md (current (up to date))'));
  const tiers = installedTiersFromAgents(box);
  assert.equal(tiers.implementer, 'pro');
  assert.equal(tiers.planner, 'flash');
  assert.equal(readFileSync(box.agent('planner'), 'utf8'), plannerBefore);
  assert.equal(readFileSync(skill, 'utf8'), skillBefore);
});

test('installedAntigravityTiers falls back to legacy Lead rule table when declarative agents are absent', t => {
  const box = sandbox(t);
  mkdirSync(join(box.project, '.agents', 'rules'), { recursive: true });
  writeFileSync(box.rule, '# Legacy\n| **planner** | `inherit` | false | false | `inherit` | p |\n');
  const tiers = installedAntigravityTiers('project', box.project, box.home);
  assert.equal(tiers.planner, 'inherit');
  assert.equal(tiers.operator, 'flash_lite');
});

test('three invalid tier answers stop before any file, backup, or receipt', async t => {
  const box = sandbox(t);
  const errors: string[] = [];
  const { ask, prompts } = answers({ external: 'gemini-ultra' });
  assert.equal(await install(box, ask, [], errors), 2);
  assert.equal(prompts.filter(question => tierPrompt(question) === 'external').length, 3);
  assert.ok(errors.includes('Antigravity tier for external remained invalid after 3 attempts. No files were changed.'));
  assert.equal(prompts.some(question => question.startsWith('Type yes')), false);
  assert.equal(existsSync(join(box.project, '.agents')), false);
  assert.equal(existsSync(box.recovery), false);
});

test('an invalid tier is retried, and a closed tier prompt stops without writes', async t => {
  const box = sandbox(t);
  let tries = 0;
  const output: string[] = [];
  assert.equal(await install(box, answers({}, 'yes', question => tierPrompt(question) === 'operator' && tries++ === 0 ? '9' : undefined).ask, output), 0);
  assert.equal(installedTiersFromAgents(box).operator, 'flash_lite');
  assert.ok(output.some(line => /one of inherit, flash_lite, flash, pro for operator; nothing is substituted/.test(line)));

  const closed = sandbox(t);
  const errors: string[] = [];
  assert.equal(await install(closed, async question => { if (tierPrompt(question)) throw new Error('stdin closed'); return ''; }, [], errors), 2);
  assert.ok(errors.includes('Antigravity tier prompt was closed or rejected. No files were changed.'));
  assert.equal(existsSync(join(closed.project, '.agents')), false);
  assert.equal(existsSync(closed.recovery), false);
});

test('cancelling after choosing tiers writes nothing', async t => {
  const box = sandbox(t);
  const output: string[] = [];
  assert.equal(await install(box, answers({ planner: 'flash' }, '').ask, output), 1);
  assert.ok(output.includes('Installation canceled by user. No files written.'));
  assert.equal(existsSync(join(box.project, '.agents')), false);
  assert.equal(existsSync(box.recovery), false);
});

test('declining overwrite of a customized subagent file reports that the entered tier was not applied', async t => {
  const box = sandbox(t);
  assert.equal(await install(box, answers().ask), 0);
  const customized = `${readFileSync(box.agent('qa'), 'utf8')}\nTeam addition.\n`;
  writeFileSync(box.agent('qa'), customized);
  const output: string[] = [];
  const { ask } = answers({ qa: 'pro' }, 'yes', question => question.startsWith('Overwrite customized/unowned file .agents/agents/qa.md') ? 'no' : undefined);
  assert.equal(await install(box, ask, output), 0);
  assert.ok(output.includes('  Preserving customized file: .agents/agents/qa.md; the tier entered above was not applied'));
  assert.equal(readFileSync(box.agent('qa'), 'utf8'), customized);
});

test('doctor reports a missing or invalid tier in the installed subagent frontmatter', async t => {
  const box = sandbox(t);
  assert.equal(await install(box, answers().ask), 0);
  writeFileSync(box.agent('planner'), readFileSync(box.agent('planner'), 'utf8').replace(/^model:\s*pro$/m, 'model: ultra'));
  writeFileSync(box.agent('qa'), readFileSync(box.agent('qa'), 'utf8').replace(/^model:\s*flash\r?\n/m, ''));
  const doctor = await diagnoseAntigravity({ project: box.project, home: box.home });
  assert.equal(doctor.ok, false);
  assert.ok(doctor.issues.includes('Project subagent tier for planner "ultra" is invalid; rerun the installer to choose one explicitly.'), doctor.issues.join('\n'));
  assert.ok(doctor.issues.includes('Project subagent tier for qa is missing; rerun the installer to choose one explicitly.'), doctor.issues.join('\n'));
});

test('Antigravity update uses the same per-role tier prompts', async t => {
  const box = sandbox(t);
  assert.equal(await install(box, answers().ask), 0);
  const { ask, prompts } = answers({ researcher: 'pro' });
  const status = await runUpdateFlow({ scope: 'project', project: box.project, host: 'antigravity' }, {
    ask, output: () => {}, error: () => {}, home: box.home, recoveryDirectory: box.recovery,
    agentsDirectory: rolesDir, workflowCommandsDirectory: commandsDir,
    sharedLocations: async () => 'skipped' as const,
  });
  assert.equal(status, 0);
  assert.equal(prompts.filter(question => tierPrompt(question)).length, 7);
  assert.equal(installedTiersFromAgents(box).researcher, 'pro');
});

test('upgrading from a receipt-owned legacy Lead rule creates all 7 agent files and carries over legacy tiers (F7)', async t => {
  const box = sandbox(t);
  const legacyRule = [
    '# Advanced Harness Lead Orchestrator Rule',
    '',
    '## Subagent Role Registration Table',
    '| Role | Model Tier | Write Tools (edits + `run_command`) | MCP Tools | Workspace | Role Description |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
    '| **operator** | `inherit` | true | false | `inherit` | op |',
    '| **external** | `pro` | true | true | `inherit` | ext |',
    '| **researcher** | `flash_lite` | false | false | `inherit` | res |',
    '| **planner** | `flash` | false | false | `inherit` | pln |',
    '| **implementer** | `pro` | true | false | `inherit` | imp |',
    '| **reviewer** | `inherit` | true | false | `inherit` | rev |',
    '| **qa** | `pro` | true | false | `inherit` | qa |',
  ].join('\n');

  mkdirSync(join(box.project, '.agents', 'rules'), { recursive: true });
  writeFileSync(box.rule, legacyRule);
  const hooksPath = join(box.project, '.agents', 'hooks.json');
  writeFileSync(hooksPath, '{}\n');
  const snapshot = discoverReceiptChain(box.recovery, hooksPath, 'antigravity');
  const pending = writePendingSuccessor(snapshot, createSuccessorReceipt(
    snapshot,
    undefined,
    '{}\n',
    {},
    undefined,
    { host: 'antigravity', managedFiles: [{ path: box.rule, kind: 'rules', before: { absent: true }, after: { content: legacyRule } }] }
  ));
  finalizeSuccessor(pending, '{}\n');

  const { ask, suggestions } = answers();
  const status = await runUpdateFlow({ scope: 'project', project: box.project, host: 'antigravity' }, {
    ask, output: () => {}, error: () => {}, home: box.home, recoveryDirectory: box.recovery,
    agentsDirectory: rolesDir, workflowCommandsDirectory: commandsDir,
    sharedLocations: async () => 'skipped' as const,
  });
  assert.equal(status, 0);
  assert.equal(suggestions.operator, 'inherit');
  assert.equal(suggestions.external, 'pro');
  assert.equal(suggestions.researcher, 'flash_lite');
  assert.deepEqual(installedTiersFromAgents(box), {
    operator: 'inherit', external: 'pro', researcher: 'flash_lite', planner: 'flash', implementer: 'pro', reviewer: 'inherit', qa: 'pro',
  });
  assert.equal(readFileSync(box.rule, 'utf8').includes('## Subagent Role Registration Table'), false);
  assert.equal((await diagnoseAntigravity({ project: box.project, home: box.home })).ok, true);
});

test('declining overwrite of a customized legacy Lead rule emits a warning and preserves it (F8)', async t => {
  const box = sandbox(t);
  const customLegacyRule = [
    '# Custom Legacy Lead Rule',
    '## Subagent Role Registration Table',
    '| **qa** | `pro` | true | false | `inherit` | qa |',
  ].join('\n');
  mkdirSync(join(box.project, '.agents', 'rules'), { recursive: true });
  writeFileSync(box.rule, customLegacyRule);

  const output: string[] = [];
  const { ask } = answers({}, 'yes', q => q.startsWith('Overwrite customized/unowned file .agents/rules/advanced-harness-lead.md') ? 'no' : undefined);
  assert.equal(await install(box, ask, output), 0);
  assert.ok(
    output.includes('  Preserving customized file: .agents/rules/advanced-harness-lead.md; warning: legacy define_subagent registration table remains alongside declarative subagents'),
    output.join('\n')
  );
  assert.equal(readFileSync(box.rule, 'utf8'), customLegacyRule);
  const doctor = await diagnoseAntigravity({ project: box.project, home: box.home });
  assert.equal(doctor.ok, false);
  assert.ok(doctor.issues.some(i => i.includes('legacy define_subagent registration table')));
});

test('agent frontmatter overrides legacy table, and an invalid agent file falls back to preset rather than stale legacy tier (F7, F8)', t => {
  const box = sandbox(t);
  mkdirSync(join(box.project, '.agents', 'rules'), { recursive: true });
  mkdirSync(join(box.project, '.agents', 'agents'), { recursive: true });
  writeFileSync(box.rule, '# Legacy\n| **planner** | `inherit` | false | false | `inherit` | p |\n| **qa** | `pro` | true | false | `inherit` | q |\n| **operator** | `pro` | true | false | `inherit` | o |\n');
  // Valid agent file overrides legacy Lead rule tier
  writeFileSync(box.agent('planner'), '---\nname: planner\ndescription: p\nsubagent: true\nmodel: flash\ntools:\n  - read_file\n---\n');
  // Invalid agent file on disk must NOT fall back to stale legacy tier (pro); falls back to preset (flash)
  writeFileSync(box.agent('qa'), '---\nname: qa\ndescription: q\nsubagent: true\nmodel: invalid-tier\ntools:\n  - read_file\n---\n');
  // Missing operator.md still falls back to legacy table (pro)

  const tiers = installedAntigravityTiers('project', box.project, box.home);
  assert.equal(tiers.planner, 'flash');
  assert.equal(tiers.qa, 'flash');
  assert.equal(tiers.operator, 'pro');
});
