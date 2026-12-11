import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { makeTempRoot } from './temp-directory.ts';
import { runPromptDeploymentFlow } from '../src/prompt-deployment-flow.ts';
import { parsePromptDeploymentArgs } from '../src/prompt-deployment-cli.ts';
import { nativeRoles, parseConfiguration, type NativeDefinition } from '../src/native-installer.ts';
import { saveInstallation } from '../src/native-installer.ts';
import { applyPreflightRuntimeDeployment, planPreflightRuntimeDeployment, resolveOpenCodePreflightCommand } from '../src/preflight-runtime-install.ts';
import { planPreflightRuntime } from '../src/preflight-runtime.ts';
import { createSuccessorReceipt, discoverReceiptChain, finalizeSuccessor, writePendingSuccessor } from '../src/receipt-lineage.ts';

const repoRoot = resolve(import.meta.dirname, '..');
const definitions = Object.fromEntries(nativeRoles.map(role => [role, { description: `new ${role}`, system: `new system ${role}` }])) as Record<typeof nativeRoles[number], NativeDefinition>;

test('CLI argument adapter maps explicit option flags to production flow fields', () => {
  assert.deepEqual(parsePromptDeploymentArgs(['--scope', 'global', '--project', 'D:/project', '--config', 'D:/config.json']), {
    scope: 'global', project: 'D:/project', config: 'D:/config.json'
  });
});
function seedRuntimeForTarget(root: string, scope: 'project' | 'global', project?: string) {
  const { folder, command } = resolveOpenCodePreflightCommand({ home: root, scope, ...(project ? { project } : {}) });
  const plan = planPreflightRuntime(repoRoot, { version: '0.5.0-test', commit: '1'.repeat(40) });
  const deployment = planPreflightRuntimeDeployment(plan, repoRoot, folder);
  applyPreflightRuntimeDeployment(deployment);
  return { folder, command, deployment };
}
function fixture(t: { after(fn: () => void): void }) {
  const root = makeTempRoot('prompt-flow-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const target = join(project, 'opencode.json');
  const global = join(root, 'global');
  const backup = join(root, 'backups');
  const runtime = seedRuntimeForTarget(root, 'project', project);
  const preflightCommand = runtime.command;
  const agents = Object.fromEntries(nativeRoles.map(role => [role, {
    description: 'old',
    system: 'old',
    model: `custom/${role}#low`,
    permissions: role === 'operator'
      ? [{ action: 'shell', resource: `${preflightCommand} *`, effect: 'allow' }]
      : [{ action: 'shell', resource: '*', effect: 'deny' }],
  }]));
  const original = JSON.stringify({ agents }, null, 2);
  mkdirSync(project, { recursive: true });
  mkdirSync(global, { recursive: true });
  writeFileSync(target, original);
  return { root, project, target, global, backup, original, preflightCommand, runtime };
}

test('actual prompt deployment flow cancellation causes no config, backup, or receipt writes', async t => {
  const f = fixture(t); const answers = ['no']; const output: string[] = [];
  await runPromptDeploymentFlow({ scope: 'project', project: f.project, config: f.target }, {
    cwd: f.root, home: f.root, xdgConfigHome: f.global, environment: { ADVANCED_HARNESS_RECOVERY_DIR: f.backup },
    loadDefinitions: () => definitions,
    ask: async () => answers.shift()!, output: value => output.push(value)
  });
  assert.equal(readFileSync(f.target, 'utf8'), f.original);
  assert.equal(existsSync(f.backup), false);
  assert.match(output.join('\n'), /Cancelled/);
});

test('actual flow retries invalid scope and uses project default on Enter; alternate global target is selected', async t => {
  const f = fixture(t); const globalTarget = join(f.global, 'opencode', 'opencode.json');
  const { command: globalCommand } = seedRuntimeForTarget(f.root, 'global');
  const globalConfig = JSON.parse(f.original);
  globalConfig.agents.operator.permissions = [{ action: 'shell', resource: `${globalCommand} *`, effect: 'allow' }];
  mkdirSync(join(f.global, 'opencode'), { recursive: true });
  writeFileSync(globalTarget, JSON.stringify(globalConfig, null, 2));
  const prompts: Array<[string, string | undefined]> = [];
  const answers = ['bogus', 'global', 'deploy'];
  await runPromptDeploymentFlow({ config: globalTarget }, {
    cwd: f.root, home: f.root, xdgConfigHome: f.global, environment: { ADVANCED_HARNESS_RECOVERY_DIR: f.backup },
    loadDefinitions: () => definitions, ask: async (q, d) => { prompts.push([q, d]); return answers.shift()!; }, output: () => {}
  });
  assert.deepEqual(prompts[0], ['Deploy scope: project or global', 'project']);
  assert.equal(prompts.at(-1)?.[0], 'Type deploy to confirm prompt deployment');
  const deployed = parseConfiguration(readFileSync(globalTarget, 'utf8'), globalTarget).agents as Record<string, Record<string, unknown>>;
  assert.equal(deployed.lead?.system, definitions.lead.system);
  assert.equal(readFileSync(f.target, 'utf8'), f.original);
});

test('actual flow accepts project scope and directory defaults on Enter', async t => {
  const f = fixture(t); const prompts: Array<[string, string | undefined]> = [];
  const answers = ['', '', 'cancel'];
  await runPromptDeploymentFlow({ config: f.target }, {
    cwd: f.root, home: f.root, xdgConfigHome: f.global, environment: { ADVANCED_HARNESS_RECOVERY_DIR: f.backup },
    loadDefinitions: () => definitions, ask: async (q, d) => { prompts.push([q, d]); return answers.shift()!; }, output: () => {}
  });
  assert.deepEqual(prompts.slice(0, 2), [['Deploy scope: project or global', 'project'], ['Project directory', f.root]]);
  assert.equal(readFileSync(f.target, 'utf8'), f.original);
  assert.equal(existsSync(f.backup), false);
});

test('actual flow requires fresh confirmation when config or templates drift after preview', async t => {
  for (const drift of ['config', 'templates']) {
    const f = fixture(t); let count = 0;
    await assert.rejects(runPromptDeploymentFlow({ scope: 'project', project: f.project, config: f.target }, {
      cwd: f.root, home: f.root, xdgConfigHome: f.global, environment: { ADVANCED_HARNESS_RECOVERY_DIR: f.backup },
      loadDefinitions: () => { count++; return count > 1 && drift === 'templates' ? { ...definitions, lead: { ...definitions.lead, system: 'drift' } } : definitions; },
      ask: async () => { if (drift === 'config') writeFileSync(f.target, f.original + ' '); return 'deploy'; }, output: () => {}
    }), /changed since preview/);
    assert.equal(existsSync(f.backup), false);
    assert.equal(readdirSync(f.root).some(name => name.includes('receipt')), false);
  }
});

test('actual flow keeps pending/save/finalization failures explicit', async t => {
  for (const failure of ['pending', 'save', 'finalize']) {
    const f = fixture(t); let pendingCalled = 0, saveCalled = 0, finalizeCalled = 0;
    const deps: any = {
      writePending: (...args: unknown[]) => { pendingCalled++; if (failure === 'pending') throw new Error('pending failure'); return writePendingSuccessor(...args as Parameters<typeof writePendingSuccessor>); },
      save: (...args: Parameters<typeof saveInstallation>) => { saveCalled++; if (failure === 'save') throw new Error('save failure'); return saveInstallation(...args); },
      finalize: (...args: Parameters<typeof finalizeSuccessor>) => { finalizeCalled++; if (failure === 'finalize') throw new Error('finalize failure'); return finalizeSuccessor(...args); }
    };
    const call = runPromptDeploymentFlow({ scope: 'project', project: f.project, config: f.target }, {
      cwd: f.root, home: f.root, xdgConfigHome: f.global, environment: { ADVANCED_HARNESS_RECOVERY_DIR: f.backup },
      loadDefinitions: () => definitions, deployDependencies: deps, ask: async () => 'deploy', output: () => {}
    });
    await assert.rejects(call, failure === 'pending' ? /^Error: pending failure$/ : failure === 'save' ? /^Error: save failure$/ : /Configuration saved but receipt finalization failed; pending evidence at .*finalize failure/);
    assert.equal(pendingCalled, 1);
    assert.equal(saveCalled, failure === 'pending' ? 0 : 1);
    assert.equal(finalizeCalled, failure === 'finalize' ? 1 : 0);
    const receipts = existsSync(f.backup) ? readdirSync(f.backup).filter(name => name.endsWith('.json')) : [];
    if (failure === 'pending') {
      assert.equal(readFileSync(f.target, 'utf8'), f.original);
      assert.deepEqual(receipts, []);
    } else if (failure === 'save') {
      assert.equal(readFileSync(f.target, 'utf8'), f.original);
      assert.deepEqual(receipts, []);
    } else {
      assert.notEqual(readFileSync(f.target, 'utf8'), f.original);
      assert.equal(receipts.length, 1);
      assert.equal(JSON.parse(readFileSync(join(f.backup, receipts[0]!), 'utf8')).status, 'pending');
      const backupDirectories = readdirSync(f.backup, { withFileTypes: true }).filter(entry => entry.isDirectory());
      assert.equal(backupDirectories.length, 1);
      assert.ok(readdirSync(join(f.backup, backupDirectories[0]!.name)).includes('opencode.json'));
    }
  }
});

test('deploy-prompts stops and redirects to harness:update when the runtime is missing or unmatched, or when old npm rules remain', async t => {
  // 1. Missing preflight runtime
  const missing = fixture(t);
  const missingFolder = resolveOpenCodePreflightCommand({ home: missing.root, scope: 'project', project: missing.project }).folder;
  rmSync(missingFolder, { recursive: true, force: true });
  const missingErrors: string[] = [];
  const missingCode = await runPromptDeploymentFlow({ scope: 'project', project: missing.project, config: missing.target }, {
    cwd: missing.root, home: missing.root, xdgConfigHome: missing.global, environment: { ADVANCED_HARNESS_RECOVERY_DIR: missing.backup },
    loadDefinitions: () => definitions,
    ask: async () => { throw new Error('must not prompt when runtime is missing'); },
    output: () => {},
    error: msg => missingErrors.push(msg),
  });
  assert.equal(missingCode, 1);
  assert.ok(missingErrors.some(msg => msg.includes('Preflight runtime is missing or does not match')), missingErrors.join('\n'));
  assert.ok(missingErrors.some(msg => msg.includes('npm run harness:update')), missingErrors.join('\n'));
  assert.equal(readFileSync(missing.target, 'utf8'), missing.original);
  assert.equal(existsSync(missing.backup), false);

  // 2. Old npm run harness:preflight rules still present
  const oldRules = fixture(t);
  const oldParsed = JSON.parse(oldRules.original);
  oldParsed.agents.operator.permissions = [{ action: 'shell', resource: 'npm run harness:preflight -- *', effect: 'allow' }];
  const oldText = JSON.stringify(oldParsed, null, 2);
  writeFileSync(oldRules.target, oldText);
  const oldErrors: string[] = [];
  const oldCode = await runPromptDeploymentFlow({ scope: 'project', project: oldRules.project, config: oldRules.target }, {
    cwd: oldRules.root, home: oldRules.root, xdgConfigHome: oldRules.global, environment: { ADVANCED_HARNESS_RECOVERY_DIR: oldRules.backup },
    loadDefinitions: () => definitions,
    ask: async () => { throw new Error('must not prompt when Operator permissions are unmigrated'); },
    output: () => {},
    error: msg => oldErrors.push(msg),
  });
  assert.equal(oldCode, 1);
  assert.ok(oldErrors.some(msg => msg.includes('not migrated to the installed preflight command')), oldErrors.join('\n'));
  assert.ok(oldErrors.some(msg => msg.includes('npm run harness:update')), oldErrors.join('\n'));
  assert.equal(readFileSync(oldRules.target, 'utf8'), oldText);
  assert.equal(existsSync(oldRules.backup), false);

  // 3. Receipt-owned runtime has drifted on disk (unmatched)
  const drifted = fixture(t);
  const { deployment } = drifted.runtime;
  mkdirSync(drifted.backup, { recursive: true });
  const chain = discoverReceiptChain(drifted.backup, drifted.target, 'opencode');
  const pending = writePendingSuccessor(chain, createSuccessorReceipt(chain, drifted.original, drifted.original, {}, undefined, { host: 'opencode', managedFiles: deployment.evidence }));
  finalizeSuccessor(pending, drifted.original);
  writeFileSync(join(deployment.folder, 'scripts', 'preflight.ts'), 'tampered\n');
  const driftedErrors: string[] = [];
  const driftedCode = await runPromptDeploymentFlow({ scope: 'project', project: drifted.project, config: drifted.target }, {
    cwd: drifted.root, home: drifted.root, xdgConfigHome: drifted.global, environment: { ADVANCED_HARNESS_RECOVERY_DIR: drifted.backup },
    loadDefinitions: () => definitions,
    ask: async () => { throw new Error('must not prompt when runtime drifted from receipt'); },
    output: () => {},
    error: msg => driftedErrors.push(msg),
  });
  assert.equal(driftedCode, 1);
  assert.ok(driftedErrors.some(msg => msg.includes('Preflight runtime is missing or does not match')), driftedErrors.join('\n'));
  assert.ok(driftedErrors.some(msg => msg.includes('npm run harness:update')), driftedErrors.join('\n'));
  assert.equal(readFileSync(drifted.target, 'utf8'), drifted.original);
  assert.equal(readdirSync(drifted.backup).length, 1, 'no new backup or receipt written');
});
