import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MODULE_MANIFEST,
  MODULE_PRESETS,
  askCustomModuleList,
  askModuleSelection,
  assertRemovedModuleFilesMatch,
  defaultModuleSelection,
  detectDisallowedModuleReferences,
  diagnoseModuleReferences,
  diffModuleSelections,
  gateTextForModules,
  hasModule,
  installModuleIds,
  isInstallModuleSelection,
  parseModuleList,
  planRemovedModuleFiles,
  presetModuleSelection,
  resolveInstallModules,
  validateInstallModuleSelection,
} from '../src/install-modules.ts';
import { loadRoleDefinitions } from '../src/role-definitions.ts';
import { loadWorkflowCommands } from '../src/workflow-commands.ts';
import { validateV2Receipt } from '../src/receipt-lineage.ts';

const agentsDir = fileURLToPath(new URL('../agents/', import.meta.url));
const commandsDir = fileURLToPath(new URL('../commands/', import.meta.url));

test('module manifest defines all five modules and valid dependency IDs', () => {
  assert.deepEqual(Object.keys(MODULE_MANIFEST).sort(), [...installModuleIds].sort());
  for (const id of installModuleIds) {
    const entry = MODULE_MANIFEST[id];
    assert.equal(entry.id, id);
    assert.ok(entry.summary.length > 0);
    assert.ok(entry.contents.length > 0);
    assert.ok(entry.referencePatterns.length > 0);
    for (const dep of [...entry.requires, ...entry.recommends, ...entry.optional]) {
      assert.ok(installModuleIds.includes(dep), `unknown dependency ${dep} on ${id}`);
    }
  }
  assert.deepEqual(MODULE_PRESETS.minimal, ['skills']);
  assert.deepEqual(MODULE_PRESETS.standard, [...installModuleIds]);
});

test('validateInstallModuleSelection accepts presets and rejects unmet dependencies', () => {
  assert.equal(validateInstallModuleSelection(presetModuleSelection('minimal')).ok, true);
  assert.equal(validateInstallModuleSelection(presetModuleSelection('standard')).ok, true);
  assert.equal(validateInstallModuleSelection({ preset: 'custom', modules: [] }).ok, true);

  const preflightNoMemory = validateInstallModuleSelection({ preset: 'custom', modules: ['preflight'] });
  assert.equal(preflightNoMemory.ok, false);
  assert.ok(preflightNoMemory.errors.some(e => e.includes('"preflight" requires "memory"')));
  assert.ok(preflightNoMemory.warnings.some(w => w.includes('"preflight" recommends "git"')));

  const preflightWithMemory = validateInstallModuleSelection({ preset: 'custom', modules: ['memory', 'preflight'] });
  assert.equal(preflightWithMemory.ok, true);
  assert.ok(preflightWithMemory.warnings.some(w => w.includes('recommends "git"')));

  const workflowsMissingDeps = validateInstallModuleSelection({ preset: 'custom', modules: ['workflows'] });
  assert.equal(workflowsMissingDeps.ok, false);
  assert.equal(workflowsMissingDeps.errors.length, 3);

  const workflowsOk = validateInstallModuleSelection({ preset: 'custom', modules: ['memory', 'git', 'preflight', 'workflows'] });
  assert.equal(workflowsOk.ok, true);

  // Profile compatibility (#282 comment): 5-role requires skills
  assert.equal(validateInstallModuleSelection({ preset: 'custom', modules: [] }, '5-role').ok, false);
  assert.equal(validateInstallModuleSelection(presetModuleSelection('minimal'), '5-role').ok, true);
  assert.equal(validateInstallModuleSelection({ preset: 'custom', modules: [] }, 'solo').ok, true);
  assert.equal(validateInstallModuleSelection({ preset: 'custom', modules: [] }, '8-role').ok, true);
});

test('parseModuleList and resolveInstallModules handle presets, custom lists, none, and errors', () => {
  assert.deepEqual(parseModuleList('none'), []);
  assert.deepEqual(parseModuleList(''), []);
  assert.deepEqual(parseModuleList('workflows, memory, git, memory'), ['memory', 'git', 'workflows']);
  assert.throws(() => parseModuleList('bogus'), /Unknown module/);

  assert.deepEqual(resolveInstallModules({ preset: 'minimal' }), presetModuleSelection('minimal'));
  assert.deepEqual(resolveInstallModules({ preset: 'standard' }), presetModuleSelection('standard'));
  assert.deepEqual(resolveInstallModules({ preset: 'custom', modules: 'memory,git' }), { preset: 'custom', modules: ['memory', 'git'] });
  assert.deepEqual(resolveInstallModules({ preset: 'custom', modules: 'none' }), { preset: 'custom', modules: [] });
  assert.deepEqual(resolveInstallModules({ modules: 'skills' }), presetModuleSelection('minimal'));
  assert.deepEqual(resolveInstallModules({}), defaultModuleSelection());
  assert.throws(() => resolveInstallModules({ preset: 'custom' }), /requires --modules/);
  assert.throws(() => resolveInstallModules({ preset: 'minimal', modules: 'git' }), /cannot be combined/);
  assert.throws(() => resolveInstallModules({ preset: 'unknown' }), /Invalid --preset/);
});

test('diffModuleSelections and hasModule report changes and default omitted selections to standard', () => {
  assert.equal(hasModule(undefined, 'preflight'), true);
  assert.equal(hasModule(presetModuleSelection('minimal'), 'preflight'), false);
  assert.equal(hasModule(presetModuleSelection('minimal'), 'skills'), true);

  const diff = diffModuleSelections(presetModuleSelection('minimal'), presetModuleSelection('standard'));
  assert.deepEqual(diff.added, ['memory', 'git', 'preflight', 'workflows']);
  assert.deepEqual(diff.removed, []);
  assert.deepEqual(diff.kept, ['skills']);
});

test('askModuleSelection retries invalid presets and unmet dependencies until valid', async () => {
  const answers = ['nope', 'custom', 'preflight', 'custom', 'memory,git,preflight'];
  const notices: string[] = [];
  const selected = await askModuleSelection(
    async () => answers.shift() ?? '',
    defaultModuleSelection(),
    message => notices.push(message)
  );
  assert.deepEqual(selected, { preset: 'custom', modules: ['memory', 'git', 'preflight'] });
  assert.ok(notices.some(n => n.includes('Invalid preset')));
  assert.ok(notices.some(n => n.includes('requires "memory"')));
});

test('gateTextForModules preserves standard output verbatim and gates absent module references', () => {
  const standardRoles = loadRoleDefinitions(agentsDir, undefined, presetModuleSelection('standard'));
  const defaultRoles = loadRoleDefinitions(agentsDir);
  for (const role of Object.keys(defaultRoles) as (keyof typeof defaultRoles)[]) {
    assert.equal(standardRoles[role].instructions, defaultRoles[role].instructions);
  }

  const minimal = presetModuleSelection('minimal');
  const minimalRoles = loadRoleDefinitions(agentsDir, undefined, minimal);
  for (const [role, def] of Object.entries(minimalRoles)) {
    const findings = detectDisallowedModuleReferences(def.instructions, minimal);
    assert.deepEqual(findings, [], `role ${role} still references absent modules: ${JSON.stringify(findings)}`);
    assert.ok(def.instructions.includes('Core guardrails remain active'));
    assert.ok(def.instructions.includes('Unavailable modules:'));
  }

  const standardCommands = loadWorkflowCommands(commandsDir, presetModuleSelection('standard'));
  const defaultCommands = loadWorkflowCommands(commandsDir);
  assert.equal(standardCommands['start-issue'].body, defaultCommands['start-issue'].body);

  const coreOnly = { preset: 'custom' as const, modules: [] };
  const gatedCmd = loadWorkflowCommands(commandsDir, coreOnly);
  assert.deepEqual(detectDisallowedModuleReferences(gatedCmd['start-issue'].body, coreOnly), []);
  assert.ok(gatedCmd['start-issue'].body.includes('Module not installed:'));

  // Direct test that guardrail prose is untouched
  const sample = 'Never run gh pr merge.\nUpdate MEMORY.md after review.';
  const gated = gateTextForModules(sample, minimal);
  assert.ok(gated.includes('Never run gh pr merge.'));
  assert.ok(!gated.includes('Update MEMORY.md after review.'));

  // Regression test (T4): Lead's canonical-checkout restriction survives when git module is omitted
  const coreOnlyRoles = loadRoleDefinitions(agentsDir, undefined, coreOnly);
  assert.ok(coreOnlyRoles.lead.instructions.includes('The canonical checkout receives only remote updates: read-only'));
  assert.ok(coreOnlyRoles.lead.instructions.includes('branch/worktree collides.'));

  // Regression test (N2): External's unexpected-remote-state and uncertain-write instructions survive when preflight is omitted
  const noPreflight = { preset: 'custom' as const, modules: ['memory', 'git'] as ('memory' | 'git')[] };
  const noPreflightRoles = loadRoleDefinitions(agentsDir, undefined, noPreflight);
  assert.ok(noPreflightRoles.external.instructions.includes('Stop on unexpected remote/head/feedback/local state or uncertainty.'));
  assert.ok(noPreflightRoles.external.instructions.includes('Inspect uncertain writes read-only; never retry automatically.'));
  assert.ok(noPreflightRoles.external.instructions.includes('Final human publication approval remains separate.'));

  // Regression test (R2): Operator's AGENTS.md diff-approval clause survives when memory is omitted
  const noMemory = { preset: 'custom' as const, modules: ['git'] as ('git')[] };
  const noMemoryRoles = loadRoleDefinitions(agentsDir, undefined, noMemory);
  assert.ok(noMemoryRoles.operator.instructions.includes('ask Lead for approval of any AGENTS.md diff before publication.'));

  // Regression test (N4): all 8 commands compile and pass post-gating placeholder check with workflows enabled and skills omitted
  const workflowsNoSkills = { preset: 'custom' as const, modules: ['memory', 'git', 'preflight', 'workflows'] as ('memory' | 'git' | 'preflight' | 'workflows')[] };
  const compiledNoSkills = loadWorkflowCommands(commandsDir, workflowsNoSkills);
  assert.equal(Object.keys(compiledNoSkills).length, 8);
  for (const [id, cmd] of Object.entries(compiledNoSkills)) {
    assert.deepEqual(detectDisallowedModuleReferences(cmd.body, workflowsNoSkills), [], `command ${id} references omitted skills module`);
  }

  // Regression test (review finding #7): critical guardrail phrases remain present on every role under minimal and core-only
  const guardPhrases = ['gh pr merge', 'force-push', 'git reset --hard', 'git clean'];
  for (const [role, def] of Object.entries(minimalRoles)) {
    for (const phrase of guardPhrases) {
      assert.ok(def.instructions.toLowerCase().includes(phrase), `role ${role} missing guardrail "${phrase}" under minimal`);
    }
  }
  const doctorFindings = diagnoseModuleReferences(
    [{ source: 'agents.operator.system', text: 'Update MEMORY.md before commit.' }],
    minimal
  );
  assert.equal(doctorFindings.length, 1);
  assert.equal(doctorFindings[0]!.source, 'agents.operator.system');
  assert.equal(doctorFindings[0]!.module, 'memory');
  assert.deepEqual(diagnoseModuleReferences([{ source: 'agents.operator.system', text: minimalRoles.operator.instructions }], minimal), []);
});

test('lineage receipt validator accepts valid optional modules and rejects invalid ones', () => {
  const target = join(process.cwd(), 'opencode.json');
  const baseReceipt = {
    version: 2,
    id: '00000000-0000-0000-0000-000000000001',
    target,
    complete: true,
    status: 'complete',
    provenance: 'installer',
    host: 'opencode',
    predecessor: null,
    changes: [{ path: ['default_agent'], before: { absent: true }, after: { value: 'lead' } }],
    createdContainers: [],
    permissions: [],
  };
  assert.doesNotThrow(() => validateV2Receipt(baseReceipt, target));
  assert.doesNotThrow(() => validateV2Receipt({ ...baseReceipt, modules: presetModuleSelection('minimal') }, target));
  assert.doesNotThrow(() => validateV2Receipt({ ...baseReceipt, modules: { preset: 'custom', modules: ['memory', 'git'] } }, target));

  assert.equal(isInstallModuleSelection({ preset: 'minimal', modules: ['git'] }), false);
  assert.equal(isInstallModuleSelection({ preset: 'custom', modules: ['git', 'memory'] }), false);
  assert.throws(() => validateV2Receipt({ ...baseReceipt, modules: { preset: 'minimal', modules: ['git'] } }, target), /Invalid modules selection/);

  // T7: custom receipts with unmet dependencies must be rejected for both v2 and v3
  assert.throws(
    () => validateV2Receipt({ ...baseReceipt, modules: { preset: 'custom', modules: ['workflows'] } }, target),
    /requires "memory"/
  );
  assert.throws(
    () => validateV2Receipt({ ...baseReceipt, version: 3, host: 'claude-code', modules: { preset: 'custom', modules: ['preflight'] } }, target),
    /requires "memory"/
  );
  assert.doesNotThrow(
    () => validateV2Receipt({ ...baseReceipt, version: 3, host: 'claude-code' }, target)
  );
});

test('planRemovedModuleFiles keeps customized files and assertRemovedModuleFilesMatch aborts on drift (T2)', () => {
  const owned = Buffer.from('original-owned-content');
  const modified = Buffer.from('user-customized-content');
  const files = new Map<string, Buffer>([
    ['/fake/owned.md', owned],
    ['/fake/custom.md', modified],
  ]);
  const plan = planRemovedModuleFiles(
    [
      { path: '/fake/owned.md', kind: 'commands', after: { content: 'original-owned-content' } },
      { path: '/fake/custom.md', kind: 'commands', after: { content: 'original-owned-content' } },
    ],
    ['workflows'],
    {
      assertSafePath: () => {},
      exists: p => files.has(p),
      read: p => files.get(p)!,
      sha256: b => b.toString('hex'),
    }
  );
  assert.deepEqual(plan.toRemove.map(item => item.path), ['/fake/owned.md']);
  assert.deepEqual(plan.keptCustomized, ['/fake/custom.md']);

  // Simulate post-preview drift -> must throw before any deletion or absent receipt state
  files.set('/fake/owned.md', Buffer.from('drifted-after-preview'));
  assert.throws(
    () => assertRemovedModuleFilesMatch(plan.toRemove, {
      assertSafePath: () => {},
      exists: p => files.has(p),
      read: p => files.get(p)!,
    }),
    /changed after preview/
  );
});

test('planRemovedModuleFiles removes legacy Codex workflow SKILL.md entries recorded as skills and keeps customized ones (R6)', () => {
  const ownedPath = '/home/user/.agents/skills/start-issue/SKILL.md';
  const customPath = '/home/user/.agents/skills/review-pr/SKILL.md';
  const procPath = '/home/user/.agents/skills/harness-procedure-unit-tests/SKILL.md';
  const files = new Map<string, Buffer>([
    [ownedPath, Buffer.from('owned-workflow')],
    [customPath, Buffer.from('customized-workflow')],
    [procPath, Buffer.from('procedure-skill')],
  ]);
  const plan = planRemovedModuleFiles(
    [
      { path: ownedPath, kind: 'skills', after: { content: 'owned-workflow' } },
      { path: customPath, kind: 'skills', after: { content: 'owned-workflow' } },
      { path: procPath, kind: 'skills', after: { content: 'procedure-skill' } },
    ],
    ['workflows'],
    {
      assertSafePath: () => {},
      exists: p => files.has(p),
      read: p => files.get(p)!,
      sha256: b => b.toString('hex'),
    }
  );
  assert.deepEqual(plan.toRemove.map(i => i.path), [ownedPath]);
  assert.equal(plan.toRemove[0]!.kind, 'commands');
  assert.deepEqual(plan.keptCustomized, [customPath]);

  // P5: skills-only removal must NOT delete legacy Codex workflow SKILL.md entries recorded as `skills`
  const skillsOnlyPlan = planRemovedModuleFiles(
    [
      { path: ownedPath, kind: 'skills', after: { content: 'owned-workflow' } },
      { path: procPath, kind: 'skills', after: { content: 'procedure-skill' } },
    ],
    ['skills'],
    {
      assertSafePath: () => {},
      exists: p => files.has(p),
      read: p => files.get(p)!,
      sha256: b => b.toString('hex'),
    }
  );
  assert.deepEqual(skillsOnlyPlan.toRemove.map(i => i.path), [procPath]);
});

test('askCustomModuleList opens module list directly and preserves seeded receipt list on Enter (P1)', async () => {
  const prompts: string[] = [];
  const seeded = presetModuleSelection('minimal');
  const result = await askCustomModuleList(
    async q => { prompts.push(q); return ''; },
    seeded
  );
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0]!.includes('Modules to install'));
  assert.deepEqual(result, { preset: 'custom', modules: ['skills'] });
});
