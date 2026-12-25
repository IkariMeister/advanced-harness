import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempRoot } from './temp-directory.ts';
import { runUpdateFlow, type UpdateFlowDependencies } from '../src/update-cli-flow.ts';
import { planUninstall, readInstallationReceipt } from '../src/installation-receipt.ts';
import { createSuccessorReceipt, discoverReceiptChain, finalizeSuccessor, receiptReconciliationOptions, writePendingSuccessor } from '../src/receipt-lineage.ts';
import { chooseConfiguration, loadNativeDefinitions, nativeRoles, parseConfiguration, type NativeRole } from '../src/native-installer.ts';
import { reconcilePermissions, type PermissionRule, type ReconciliationResult } from '../src/permission-reconciliation.ts';
import { resolveOpenCodePreflightCommand } from '../src/preflight-runtime-install.ts';
import { isOpenCodeGuardrailRule } from '../src/security-guardrails.ts';

const agentsDirectory = fileURLToPath(new URL('../agents', import.meta.url));
const definitions = loadNativeDefinitions(agentsDirectory);
const released = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/released-operator-permissions.json', import.meta.url)), 'utf8')) as Record<string, PermissionRule[]>;
const shell = (resource: string, effect: PermissionRule['effect']): PermissionRule => ({ action: 'shell', resource, effect });
const oldFetch = shell('git fetch *', 'deny');
const newFetch = shell('git fetch *', 'allow');
const operatorRules = (text: string, path: string) => (parseConfiguration(text, path).agents as Record<string, { permissions: PermissionRule[] }>).operator!.permissions;
const snapshotFiles = (directory: string) => readdirSync(directory).sort().map(name => [name, readFileSync(join(directory, name), 'utf8')] as const);
const headPath = (recovery: string, config: string) => join(recovery, discoverReceiptChain(recovery, config, 'opencode').head!.file);

/** A v2 install of a released Operator policy, with every rule owned per rule in the receipt. */
function v2Install(t: test.TestContext, operator: readonly PermissionRule[], configDirectory?: (root: string) => string) {
  const root = makeTempRoot('harness-effect-change-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = configDirectory?.(root) ?? join(root, 'project');
  mkdirSync(directory, { recursive: true });
  const config = join(directory, 'opencode.json');
  const recovery = join(root, 'recovery');
  mkdirSync(recovery);
  const rulesFor = (role: NativeRole) => role === 'operator' ? operator : definitions[role].permissions as PermissionRule[];
  const plans = Object.fromEntries(nativeRoles.map(role => [role, reconcilePermissions({ existing: [], desired: rulesFor(role).map(rule => ({ rule, sources: [`native:${role}`] })) })])) as Record<NativeRole, ReconciliationResult>;
  const installed = JSON.stringify({ agents: Object.fromEntries(nativeRoles.map(role => [role, {
    description: definitions[role].description,
    mode: definitions[role].mode,
    model: 'custom/model#low',
    system: definitions[role].system,
    permissions: plans[role].rules
  }])) }, null, 2);
  const chain = discoverReceiptChain(recovery, config, 'opencode');
  const pending = writePendingSuccessor(chain, createSuccessorReceipt(chain, undefined, installed, plans, undefined, { host: 'opencode' }));
  writeFileSync(config, installed);
  finalizeSuccessor(pending, installed);
  return { root, directory, config, recovery, installed };
}

type Fixture = ReturnType<typeof v2Install>;
async function update(fixture: Fixture, final: string, options: { global?: boolean; template?: string; agentsDirectory?: string } = {}) {
  const questions: string[] = [], output: string[] = [], errors: string[] = [], log: string[] = [];
  const deps: UpdateFlowDependencies = {
    ask: async question => {
      questions.push(question);
      log.push(`? ${question}`);
      // ADR-014 D7 changed installed preflight command/guide references in role prompts, so template prompts are asked once.
      if (/^Update (?:lead|operator|reviewer|qa|external) system prompt/.test(question)) {
        if (options.template === undefined) throw new Error(`Unscripted prompt: ${question}`);
        return options.template;
      }
      if (question.startsWith('Choose new models')) return 'no';
      if (question.startsWith('Type update')) return final;
      throw new Error(`Unexpected prompt: ${question}`);
    },
    output: text => { output.push(text); log.push(text); }, error: text => errors.push(text),
    home: fixture.root, recoveryDirectory: fixture.recovery,
    runCommand: (_cmd, args) => args[0] === 'rev-parse' ? '1111222233334444' : '',
    verify: async () => ({ ok: true, checks: [] } as never), printReport: () => {},
    ...(options.global ? { xdgConfigHome: join(fixture.root, 'xdg') } : {}),
    ...(options.agentsDirectory ? { agentsDirectory: options.agentsDirectory } : {})
  };
  const status = await runUpdateFlow(options.global ? { scope: 'global', checkRemote: false } : { scope: 'project', project: fixture.directory, checkRemote: false }, deps);
  return { status, questions, output, errors, log };
}

for (const tag of ['v0.1.0', 'v0.2.0']) {
  test(`a ${tag} v2 install updates past the Operator git fetch policy change, and later uninstalls cleanly`, async t => {
    const operator = released[tag]!;
    assert.ok(operator.some(rule => JSON.stringify(rule) === JSON.stringify(oldFetch)));
    const fixture = v2Install(t, operator);

    const result = await update(fixture, 'update', { template: 'yes' });
    assert.equal(result.status, 0, result.errors.join('\n'));
    assert.ok(!result.questions.some(question => question.startsWith('Type migrate')));
    assert.ok(result.output.includes(`    - ${JSON.stringify(oldFetch)}`), result.output.join('\n'));
    assert.ok(result.output.includes(`    + ${JSON.stringify(newFetch)}`), result.output.join('\n'));
    assert.ok(result.output.includes('    ! effect change: shell git fetch * goes from deny to allow'), result.output.join('\n'));

    const saved = readFileSync(fixture.config, 'utf8');
    const rules = operatorRules(saved, fixture.config);
    assert.ok(!rules.some(rule => JSON.stringify(rule) === JSON.stringify(oldFetch)));
    // OpenCode rules are last-match: the upload-pack denials must stay after the broad allow.
    const at = (resource: string) => rules.findIndex(rule => rule.action === 'shell' && rule.resource === resource);
    assert.ok(at('git fetch *') >= 0);
    for (const denial of ['git fetch *--upl*', 'git fetch -u*', 'git fetch * -u*']) {
      assert.ok(at(denial) > at('git fetch *'), denial);
      assert.equal(rules[at(denial)]!.effect, 'deny');
    }
    // Everything else in the current policy is present, and nothing outside it survives.
    const key = (rule: PermissionRule) => JSON.stringify([rule.action, rule.resource, rule.effect]);
    // ADR-014 D7: the Operator preflight rules name the installed runtime, and the npm preflight rule is replaced.
    const installedPreflight = resolveOpenCodePreflightCommand({ home: fixture.root, scope: 'project', project: fixture.directory }).command;
    const installedAllow = shell(`${installedPreflight} *`, 'allow');
    const installed = loadNativeDefinitions(join(process.cwd(), 'agents'), installedPreflight).operator.permissions as PermissionRule[];
    assert.ok(rules.some(rule => JSON.stringify(rule) === JSON.stringify(installedAllow)), JSON.stringify(rules));
    assert.ok(!rules.some(rule => rule.action === 'shell' && rule.resource.startsWith('npm run harness:preflight')));
    assert.deepEqual(new Set(rules.map(key)), new Set(installed.map(key)));

    const head = readInstallationReceipt(headPath(fixture.recovery, fixture.config), fixture.config);
    assert.equal(head.version, 2);
    const evidence = head.version === 2 ? head.permissions.find(p => p.path[1] === 'operator')! : undefined;
    assert.deepEqual(evidence?.owned.find(o => o.rule.resource === 'git fetch *'), { rule: newFetch, sources: ['native:operator'] });

    const restore = planUninstall(head, saved);
    assert.deepEqual(restore.conflicts, []);
    assert.equal((parseConfiguration(restore.updated, fixture.config).agents as Record<string, Record<string, unknown>> | undefined)?.operator?.permissions, undefined);

    // A repeat update has no further effect change and leaves the rules as they are.
    const next = await update(fixture, 'update');
    assert.equal(next.status, 0, next.errors.join('\n'));
    assert.ok(!next.output.some(line => line.includes('effect change')), next.output.join('\n'));
    assert.deepEqual(operatorRules(readFileSync(fixture.config, 'utf8'), fixture.config), rules);
  });
}

test('cancelling the final confirmation after an effect-change preview writes nothing', async t => {
  const fixture = v2Install(t, released['v0.2.0']!);
  const before = snapshotFiles(fixture.recovery);
  const result = await update(fixture, 'cancel', { template: 'yes' });
  assert.equal(result.status, 0);
  assert.ok(result.output.includes('    ! effect change: shell git fetch * goes from deny to allow'));
  assert.ok(result.output.includes('Update cancelled. No files or receipts were modified.'));
  assert.equal(readFileSync(fixture.config, 'utf8'), fixture.installed);
  assert.deepEqual(snapshotFiles(fixture.recovery), before);
  assert.equal(existsSync(join(fixture.directory, '.opencode', 'commands')), false);
});

test('a hand-edited owned rule still blocks update with no writes', async t => {
  const fixture = v2Install(t, released['v0.2.0']!);
  const edited = fixture.installed.replace(/("resource": "git fetch \*",\s*"effect": )"deny"/, '$1"ask"');
  assert.notEqual(edited, fixture.installed);
  writeFileSync(fixture.config, edited);
  const before = snapshotFiles(fixture.recovery);
  const result = await update(fixture, 'update', { template: 'yes' });
  assert.equal(result.status, 2);
  assert.ok(result.errors.some(line => line.includes('[operator] invalid-prior')), result.errors.join('\n'));
  assert.ok(!result.questions.some(question => question.startsWith('Type update')));
  assert.equal(readFileSync(fixture.config, 'utf8'), edited);
  assert.deepEqual(snapshotFiles(fixture.recovery), before);
});

const retiring = { retiringSources: ['native:operator'] };
const native = (rule: PermissionRule) => ({ rule, sources: ['native:operator'] });

test('an owned rule retires for a new effect and takes the ordinary addition path', () => {
  const broad = shell('*', 'ask');
  const plan = reconcilePermissions({ existing: [broad, oldFetch], prior: [native(broad), native(oldFetch)], previousOrder: [broad, oldFetch], desired: [native(broad), native(newFetch)], ...retiring });
  assert.deepEqual(plan.preview.conflicts, []);
  assert.deepEqual(plan.preview.removals, [oldFetch]);
  assert.deepEqual(plan.preview.additions, [newFetch]);
  assert.deepEqual(plan.preview.retainedObsolete, []);
  assert.deepEqual(plan.rules, [broad, newFetch]);
  assert.deepEqual(plan.provenance, [native(broad), native(newFetch)]);
});

test('an effect change still honours existing restrictions on the addition path', () => {
  const restriction = shell('git *', 'deny');
  const plan = reconcilePermissions({ existing: [oldFetch, restriction], prior: [native(oldFetch)], desired: [native(newFetch)], ...retiring });
  assert.ok(plan.preview.conflicts.some(c => c.code === 'last-match'), JSON.stringify(plan.preview.conflicts));
  assert.deepEqual(plan.rules, [oldFetch, restriction]);
});

test('effect changes refuse rules the retiring sources do not fully own', () => {
  const blocked = (options: Parameters<typeof reconcilePermissions>[0]) => {
    const plan = reconcilePermissions(options);
    assert.ok(plan.preview.conflicts.some(c => c.code === 'identity'), JSON.stringify(plan.preview.conflicts));
    assert.deepEqual(plan.rules, [...options.existing]);
    assert.deepEqual(plan.preview.removals, []);
  };
  // The user's own rule: no receipt evidence, or evidence only for a different rule.
  const other = shell('other', 'ask');
  blocked({ existing: [oldFetch], desired: [native(newFetch)], ...retiring });
  blocked({ existing: [oldFetch, other], prior: [native(other)], desired: [native(newFetch), native(other)], ...retiring });
  // Another active source still needs the old effect.
  blocked({ existing: [oldFetch], prior: [{ rule: oldFetch, sources: ['native:operator', 'integration:github'] }], desired: [native(newFetch)], ...retiring });
  // Owned, but no source is being retired.
  blocked({ existing: [oldFetch], prior: [native(oldFetch)], desired: [native(newFetch)] });
});

test('required denials never retire for a weaker effect', () => {
  const merge = shell('gh pr merge *', 'deny');
  const reset = shell('git reset --hard *', 'deny');
  for (const denial of [merge, reset]) {
    const plan = reconcilePermissions({ existing: [denial], prior: [native(denial)], desired: [native({ ...denial, effect: 'allow' })], ...retiring });
    assert.ok(plan.preview.conflicts.some(c => c.code === 'identity'), JSON.stringify(plan.preview.conflicts));
    assert.deepEqual(plan.rules, [denial]);
  }
});

/** Creates a file symlink, or skips where the platform does not allow it (unprivileged Windows). */
function linkOrSkip(t: test.TestContext, target: string, path: string): boolean {
  try {
    symlinkSync(target, path, 'file');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    t.skip('file symlinks are not available');
    return false;
  }
}

test('a symlink to its sibling is one configuration, whichever name is the link', t => {
  const root = makeTempRoot('harness-config-alias-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [real, link] of [['opencode.json', 'opencode.jsonc'], ['opencode.jsonc', 'opencode.json']] as const) {
    const directory = join(root, real.replace('.', '-'));
    mkdirSync(directory);
    writeFileSync(join(directory, real), '{}');
    if (!linkOrSkip(t, real, join(directory, link))) return;
    assert.equal(chooseConfiguration(directory), join(directory, real));
  }
});

test('other JSON and JSONC pairs still require --config', t => {
  const root = makeTempRoot('harness-config-pair-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ambiguous = /Both opencode.json and opencode.jsonc exist/;

  const distinct = join(root, 'distinct');
  mkdirSync(distinct);
  writeFileSync(join(distinct, 'opencode.json'), '{}');
  writeFileSync(join(distinct, 'opencode.jsonc'), '{}');
  assert.throws(() => chooseConfiguration(distinct), ambiguous);

  // A link to some other file is not the sibling, even with identical contents.
  const elsewhere = join(root, 'elsewhere');
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, 'other.json'), '{}');
  writeFileSync(join(elsewhere, 'opencode.json'), '{}');
  if (!linkOrSkip(t, 'other.json', join(elsewhere, 'opencode.jsonc'))) return;
  assert.throws(() => chooseConfiguration(elsewhere), ambiguous);

  // Two links to one file leave no regular file to write through.
  const links = join(root, 'links');
  mkdirSync(links);
  writeFileSync(join(links, 'real.json'), '{}');
  symlinkSync('real.json', join(links, 'opencode.json'), 'file');
  symlinkSync('real.json', join(links, 'opencode.jsonc'), 'file');
  assert.throws(() => chooseConfiguration(links), ambiguous);
});

test('global update through a JSONC alias writes the regular file and keeps the link', async t => {
  const fixture = v2Install(t, released['v0.2.0']!, root => join(root, 'xdg', 'opencode'));
  const alias = join(fixture.directory, 'opencode.jsonc');
  if (!linkOrSkip(t, 'opencode.json', alias)) return;
  const result = await update(fixture, 'update', { global: true, template: 'yes' });
  assert.equal(result.status, 0, result.errors.join('\n'));
  assert.ok(result.output.includes(`  Configuration file: ${fixture.config}`), result.output.join('\n'));
  assert.ok(lstatSync(alias).isSymbolicLink());
  assert.ok(!lstatSync(fixture.config).isSymbolicLink());
  assert.equal(readFileSync(alias, 'utf8'), readFileSync(fixture.config, 'utf8'));
  assert.ok(operatorRules(readFileSync(alias, 'utf8'), alias).some(rule => JSON.stringify(rule) === JSON.stringify(newFetch)));
});

// The ten rules the previous npm preflight form generated for Operator (ADR-014 D7): one allow, then one ask per shell-control guard.
const previousNpmPreflightRules = [
  shell('npm run harness:preflight -- *', 'allow'),
  ...['&', '`', '\n', '\r', '>', '<', '$', ';', '|'].map(character => shell(`npm run harness:preflight -- *${character}*`, 'ask')),
];

test('an owned previous npm preflight rule is replaced on update, and a non-matching obsolete rule is retained (ADR-014 D7)', async t => {
  assert.equal(previousNpmPreflightRules.length, 10);
  const similar = shell('npm run harness:preflight -- --json *', 'allow');
  const fixture = v2Install(t, [...released['v0.2.0']!, ...previousNpmPreflightRules, similar]);

  // The update path has no prompt for obsolete rules: the non-matching rule is kept, and the helper rejects any unscripted prompt.
  const result = await update(fixture, 'update', { template: 'yes' });
  assert.equal(result.status, 0, result.errors.join('\n'));
  for (const rule of previousNpmPreflightRules) {
    assert.ok(result.output.includes(`    - ${JSON.stringify(rule)}`), JSON.stringify(rule));
    assert.ok(result.output.includes(`Replaced previous npm preflight permission for operator (ADR-014 D7): ${JSON.stringify(rule)} is replaced by the installed preflight command rules.`), JSON.stringify(rule));
  }
  assert.ok(result.output.includes(`    = retained obsolete ${JSON.stringify({ rule: similar, sources: [] })}`), result.output.join('\n'));
  assert.ok(!result.questions.some(question => question.startsWith('Remove obsolete')), result.questions.join('\n'));

  const saved = readFileSync(fixture.config, 'utf8');
  const rules = operatorRules(saved, fixture.config);
  assert.deepEqual(rules.filter(rule => rule.resource.startsWith('npm run harness:preflight')), [similar]);
  // The installed command rules are present, as after any update.
  const installedPreflight = resolveOpenCodePreflightCommand({ home: fixture.root, scope: 'project', project: fixture.directory }).command;
  const installed = loadNativeDefinitions(join(process.cwd(), 'agents'), installedPreflight).operator.permissions as PermissionRule[];
  const key = (rule: PermissionRule) => JSON.stringify([rule.action, rule.resource, rule.effect]);
  assert.deepEqual(new Set(rules.map(key)), new Set([...installed.map(key), key(similar)]));

  const head = readInstallationReceipt(headPath(fixture.recovery, fixture.config), fixture.config);
  const evidence = head.version === 2 ? head.permissions.find(p => p.path[1] === 'operator')! : undefined;
  // Replaced npm rules are no longer owned; the retained non-matching rule is recorded as obsolete evidence with no active sources.
  assert.deepEqual(evidence?.owned.filter(o => o.rule.resource.startsWith('npm run harness:preflight')), [{ rule: similar, sources: [] }], JSON.stringify(evidence?.owned));
});

test('cancelling the final confirmation after an npm preflight replacement preview writes nothing (ADR-014 D7)', async t => {
  const fixture = v2Install(t, [...released['v0.2.0']!, ...previousNpmPreflightRules]);
  const before = snapshotFiles(fixture.recovery);
  const result = await update(fixture, 'cancel', { template: 'yes' });
  assert.equal(result.status, 0);
  assert.ok(result.output.includes(`    - ${JSON.stringify(previousNpmPreflightRules[0])}`), result.output.join('\n'));
  assert.ok(result.output.some(line => line.startsWith('Replaced previous npm preflight permission for operator (ADR-014 D7)')), result.output.join('\n'));
  assert.ok(result.output.includes('Update cancelled. No files or receipts were modified.'));
  assert.equal(readFileSync(fixture.config, 'utf8'), fixture.installed);
  assert.deepEqual(snapshotFiles(fixture.recovery), before);
});

test('keeping the installed Operator prompt keeps the previous npm preflight rules and notes it in the preview (ADR-014 D7)', async t => {
  const fixture = v2Install(t, [...released['v0.2.0']!, ...previousNpmPreflightRules]);
  const result = await update(fixture, 'update', { template: 'no' });
  assert.equal(result.status, 0, result.errors.join('\n'));
  assert.ok(result.output.includes('  Keeping installed operator system prompt.'), result.output.join('\n'));
  assert.ok(result.output.includes('    = keeping previous npm preflight permission(s) because the existing Operator prompt was kept.'), result.output.join('\n'));
  assert.equal(result.output.some(line => line.startsWith('Replaced previous npm preflight permission for operator')), false, result.output.join('\n'));
  assert.equal(result.output.some(line => line.includes('still names the previous npm preflight command')), false, result.output.join('\n'));
  const savedRules = operatorRules(readFileSync(fixture.config, 'utf8'), fixture.config);
  for (const rule of previousNpmPreflightRules) {
    assert.ok(savedRules.some(r => JSON.stringify(r) === JSON.stringify(rule)), `kept prompt retains ${JSON.stringify(rule)}`);
  }
});

test('cancelling the final confirmation after an npm preflight prompt-kept preview writes nothing (ADR-014 D7)', async t => {
  const fixture = v2Install(t, [...released['v0.2.0']!, ...previousNpmPreflightRules]);
  const before = snapshotFiles(fixture.recovery);
  const result = await update(fixture, 'cancel', { template: 'no' });
  assert.equal(result.status, 0, result.errors.join('\n'));
  assert.ok(result.output.includes('  Keeping installed operator system prompt.'), result.output.join('\n'));
  assert.ok(result.output.includes('    = keeping previous npm preflight permission(s) because the existing Operator prompt was kept.'), result.output.join('\n'));
  assert.equal(result.output.some(line => line.startsWith('Replaced previous npm preflight permission for operator')), false, result.output.join('\n'));
  assert.ok(result.output.includes('Update cancelled. No files or receipts were modified.'), result.output.join('\n'));
  assert.equal(readFileSync(fixture.config, 'utf8'), fixture.installed);
  assert.deepEqual(snapshotFiles(fixture.recovery), before);
});

test('accepting the Operator template update replaces the previous npm preflight rules without warning (ADR-014 D7)', async t => {
  const fixture = v2Install(t, [...released['v0.2.0']!, ...previousNpmPreflightRules]);
  const result = await update(fixture, 'update', { template: 'yes' });
  assert.equal(result.status, 0, result.errors.join('\n'));
  assert.ok(result.output.some(line => line.startsWith('Replaced previous npm preflight permission for operator (ADR-014 D7)')), result.output.join('\n'));
  assert.ok(!result.output.some(line => line.includes('still names the previous npm preflight command')), result.output.join('\n'));
  const savedRules = operatorRules(readFileSync(fixture.config, 'utf8'), fixture.config);
  assert.equal(savedRules.some(rule => rule.resource.startsWith('npm run harness:preflight')), false);
});

test('update deploys the missing installed preflight runtime after preview and confirmation, without a warning (ADR-014 D5, #265 H1)', async t => {
  const fixture = v2Install(t, released['v0.2.0']!);
  const result = await update(fixture, 'update', { template: 'yes' });
  assert.equal(result.status, 0, result.errors.join('\n'));
  const { folder } = resolveOpenCodePreflightCommand({ home: fixture.root, scope: 'project', project: fixture.directory });
  assert.ok(existsSync(join(folder, 'runtime.json')), 'update deploys the runtime');
  assert.ok(result.output.some(line => line.startsWith('Preflight runtime written: ') && line.includes(folder)), result.output.join('\n'));
  assert.ok(!result.output.some(line => line.startsWith('Warning: the installed preflight runtime')), result.output.join('\n'));
  assert.ok(result.output.includes('Harness update complete.'), result.output.join('\n'));
});

function seedV2Install(t: test.TestContext, prefix: string, rulesFor: (role: NativeRole) => readonly PermissionRule[]) {
  const root = makeTempRoot(prefix);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'project');
  mkdirSync(directory, { recursive: true });
  const config = join(directory, 'opencode.json');
  const recovery = join(root, 'recovery');
  mkdirSync(recovery);
  const plans = Object.fromEntries(nativeRoles.map(role => [role, reconcilePermissions({
    existing: [],
    desired: rulesFor(role).map(rule => ({ rule, sources: [`native:${role}`] })),
  })])) as Record<NativeRole, ReconciliationResult>;
  const installed = JSON.stringify({
    agents: Object.fromEntries(nativeRoles.map(role => [role, {
      description: definitions[role].description,
      mode: definitions[role].mode,
      model: 'custom/model#low',
      system: definitions[role].system,
      permissions: plans[role].rules,
    }])),
  }, null, 2);
  const chain = discoverReceiptChain(recovery, config, 'opencode');
  const pending = writePendingSuccessor(chain, createSuccessorReceipt(chain, undefined, installed, plans, undefined, { host: 'opencode' }));
  writeFileSync(config, installed);
  finalizeSuccessor(pending, installed);
  return { root, directory, config, recovery, installed };
}

test('a pre-#261 post-BH-036 v2 install updates to add per-role skill rules before guardrails and uninstalls cleanly', async t => {
  const pre261 = (role: NativeRole) => (definitions[role].permissions as PermissionRule[]).filter(rule => rule.action !== 'skill');
  const fixture = seedV2Install(t, 'harness-skill-update-', pre261);

  const result = await update(fixture, 'update', { template: 'yes' });
  assert.equal(result.status, 0, result.errors.join('\n'));
  const saved = readFileSync(fixture.config, 'utf8');
  const parsedAgents = parseConfiguration(saved, fixture.config).agents as Record<string, { permissions: PermissionRule[] }>;
  for (const role of ['lead', 'planner', 'implementer', 'reviewer', 'qa'] as const) {
    const rules = parsedAgents[role]!.permissions;
    const firstGuardrail = rules.findIndex(isOpenCodeGuardrailRule);
    assert.ok(firstGuardrail >= 0 && rules.slice(firstGuardrail).every(isOpenCodeGuardrailRule), `${role} guardrails remain contiguous at the end`);
    const skillIndexes = rules.flatMap((rule, index) => rule.action === 'skill' ? [index] : []);
    assert.ok(skillIndexes.length > 0 && skillIndexes.every(index => index < firstGuardrail), `${role} skill rules precede guardrails`);
  }

  const head = readInstallationReceipt(headPath(fixture.recovery, fixture.config), fixture.config);
  const restore = planUninstall(head, saved);
  assert.deepEqual(restore.conflicts, []);
  for (const role of nativeRoles) {
    assert.equal((parseConfiguration(restore.updated, fixture.config).agents as Record<string, Record<string, unknown>> | undefined)?.[role]?.permissions, undefined, role);
  }
});

test('cancelling the update that adds per-role skill rules writes no config, backups, or receipts', async t => {
  const pre261 = (role: NativeRole) => (definitions[role].permissions as PermissionRule[]).filter(rule => rule.action !== 'skill');
  const fixture = seedV2Install(t, 'harness-skill-cancel-', pre261);
  const beforeRecovery = snapshotFiles(fixture.recovery);

  const result = await update(fixture, 'cancel', { template: 'yes' });
  assert.equal(result.status, 0, result.errors.join('\n'));
  assert.ok(result.output.some(line => line.includes('"action":"skill","resource":"harness-procedure-documentation-impact"')), result.output.join('\n'));
  assert.ok(result.output.includes('Update cancelled. No files or receipts were modified.'));
  assert.equal(readFileSync(fixture.config, 'utf8'), fixture.installed);
  assert.deepEqual(snapshotFiles(fixture.recovery), beforeRecovery);
  assert.equal(existsSync(join(fixture.directory, '.opencode', 'commands')), false);
});

// Limit: `runUpdateFlow` (`src/update-cli-flow.ts`) retains retired skill rules (`sources: []`) rather than deleting them;
// interactive removal on update is tracked separately, so direct removal is exercised via `reconcilePermissions(..., { removeObsolete })` below (`harness:uninstall` removes via receipt lineage).
test('retiring a previously owned skill rule when intendedRoles changes handles update retention cleanly (reconcilePermissions direct removal)', async t => {
  const fixture = seedV2Install(t, 'harness-skill-retire-', role => definitions[role].permissions as PermissionRule[]);
  const modifiedAgents = join(fixture.root, 'agents-modified');
  mkdirSync(modifiedAgents);
  const retiredRule = { action: 'skill', resource: 'harness-procedure-unit-tests', effect: 'allow' as const };
  for (const role of nativeRoles) {
    let text = readFileSync(join(agentsDirectory, `${role}.md`), 'utf8');
    if (role === 'implementer') {
      text = text.replace(
        /\n    - capability: skill\.load\r?\n      resource:\r?\n        kind: native-pattern\r?\n        host: opencode\r?\n        value: harness-procedure-unit-tests\r?\n      effect: allow\r?\n      binding:\r?\n        host: opencode\r?\n        action: skill/,
        ''
      );
    }
    writeFileSync(join(modifiedAgents, `${role}.md`), text);
  }

  const retained = await update(fixture, 'update', { agentsDirectory: modifiedAgents, template: 'yes' });
  assert.equal(retained.status, 0, retained.errors.join('\n'));
  assert.ok(retained.output.includes(`    = retained obsolete ${JSON.stringify({ rule: retiredRule, sources: [] })}`), retained.output.join('\n'));
  const head = readInstallationReceipt(headPath(fixture.recovery, fixture.config), fixture.config);
  assert.equal(head.version, 2);
  const implementerEvidence = head.version === 2 ? head.permissions.find(p => p.path[1] === 'implementer')! : undefined;
  assert.deepEqual(implementerEvidence?.owned.find(item => JSON.stringify(item.rule) === JSON.stringify(retiredRule)), { rule: retiredRule, sources: [] });

  const savedConfig = readFileSync(fixture.config, 'utf8');
  const currentImplementer = (parseConfiguration(savedConfig, fixture.config).agents as Record<string, { permissions: PermissionRule[] }>).implementer!.permissions;
  const remaining = (definitions.implementer.permissions as PermissionRule[]).filter(rule => JSON.stringify(rule) !== JSON.stringify(retiredRule));
  const receiptOptions = receiptReconciliationOptions(discoverReceiptChain(fixture.recovery, fixture.config, 'opencode')).permissions!.implementer!;
  // Direct `reconcilePermissions` check: `runUpdateFlow` (`src/update-cli-flow.ts`) passes receipt options without `removeObsolete`
  // (interactive removal on update is tracked separately), so this verifies receipt provenance satisfies `removeObsolete` directly (`harness:uninstall` removes via receipt lineage).
  const removalPlan = reconcilePermissions({
    existing: currentImplementer,
    ...receiptOptions,
    desired: remaining.map(rule => ({ rule, sources: ['native:implementer'] })),
    removeObsolete: [retiredRule],
  });
  assert.deepEqual(removalPlan.preview.conflicts, []);
  assert.deepEqual(removalPlan.preview.removals, [retiredRule]);
  assert.equal(removalPlan.rules.some(rule => JSON.stringify(rule) === JSON.stringify(retiredRule)), false);
});

test('runUpdateFlow self-heals a misordered * * deny and reports a reorder preview instead of an effect change', async t => {
  const root = makeTempRoot('harness-reorder-preview-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'project');
  mkdirSync(directory, { recursive: true });
  const config = join(directory, 'opencode.json');
  const recovery = join(root, 'recovery');
  mkdirSync(recovery);

  const installedPreflight = resolveOpenCodePreflightCommand({ home: root, scope: 'project', project: directory }).command;
  const currentDefs = loadNativeDefinitions(agentsDirectory, installedPreflight);
  const leadRules = currentDefs.lead.permissions as PermissionRule[];
  const universalDeny = leadRules[0]!;
  assert.deepEqual(universalDeny, { action: '*', resource: '*', effect: 'deny' });
  const firstGuard = leadRules.findIndex(isOpenCodeGuardrailRule);
  assert.ok(firstGuard > 1);
  // Corrupt lead's permissions by placing * * deny right before the security guardrails.
  const corruptedLead = [...leadRules.slice(1, firstGuard), universalDeny, ...leadRules.slice(firstGuard)];

  const plans = Object.fromEntries(nativeRoles.map(role => {
    const roleRules = role === 'lead' ? corruptedLead : currentDefs[role].permissions as PermissionRule[];
    return [role, {
      rules: roleRules,
      provenance: roleRules.map(rule => ({ rule, sources: [`native:${role}`] })),
      preview: { additions: roleRules, removals: [], retainedObsolete: [], order: roleRules, conflicts: [] },
    }];
  })) as unknown as Record<NativeRole, ReconciliationResult>;

  const installed = JSON.stringify({
    agents: Object.fromEntries(nativeRoles.map(role => [role, {
      description: currentDefs[role].description,
      mode: currentDefs[role].mode,
      model: 'custom/model#low',
      system: currentDefs[role].system,
      permissions: plans[role].rules,
    }])),
  }, null, 2);

  const chain = discoverReceiptChain(recovery, config, 'opencode');
  const pending = writePendingSuccessor(chain, createSuccessorReceipt(chain, undefined, installed, plans, undefined, { host: 'opencode' }));
  writeFileSync(config, installed);
  finalizeSuccessor(pending, installed);

  const result = await update({ root, directory, config, recovery, installed }, 'update', { template: 'yes' });
  assert.equal(result.status, 0, result.errors.join('\n'));
  assert.ok(result.output.includes('    ! reordered: * * (deny) moved to restore precedence (may re-enable earlier allow/ask rules shadowed by this deny)'), result.output.join('\n'));
  assert.ok(!result.output.some(line => line.includes('goes from deny to deny')), result.output.join('\n'));

  const saved = readFileSync(config, 'utf8');
  const healedLead = (parseConfiguration(saved, config).agents as Record<string, { permissions: PermissionRule[] }>).lead!.permissions;
  assert.deepEqual(healedLead[0], universalDeny);
  assert.deepEqual(healedLead, leadRules);

  const head = readInstallationReceipt(headPath(recovery, config), config);
  assert.equal(head.version, 2);
  const leadEvidence = head.version === 2 ? head.permissions.find(p => p.path[1] === 'lead') : undefined;
  assert.deepEqual(leadEvidence?.owned[0], { rule: universalDeny, sources: ['native:lead'] });
  assert.deepEqual(leadEvidence?.owned.map(item => item.rule), leadRules);
});

const normalizeRule = (rule: PermissionRule): PermissionRule => ({ action: rule.action, resource: rule.resource, effect: rule.effect });
const nowLiveLine = (rule: PermissionRule) => `    ! now live: ${JSON.stringify(rule)} (not harness-owned; kept on uninstall)`;
const rolePermissions = (text: string, path: string, role: NativeRole) => (parseConfiguration(text, path).agents as Record<string, { permissions?: PermissionRule[] }>)[role]!.permissions;

type AppendedDenyOptions = {
  /** Default true. False is the reporter's receipt shape: only `* * deny` and the no-ai-slop skill rule are owned; the guardrails are unowned. */
  guardrailsOwned?: boolean;
  /** Native-desired default rules placed ahead of the deny and owned by the receipt. */
  ownedAhead?: PermissionRule[];
  /** Integration-owned rules placed ahead of the deny. */
  integrationAhead?: { rule: PermissionRule; source: string }[];
};

/**
 * Installed state for one role whose default allow/ask rules predate the harness (unowned), with its * * deny
 * appended after them (owned), followed by the owned no-ai-slop skill rule and the guardrails (owned by default).
 */
function seedAppendedDeny(t: test.TestContext, prefix: string, role: NativeRole, extraUnowned: PermissionRule[] = [], options: AppendedDenyOptions = {}) {
  const { guardrailsOwned = true, ownedAhead = [], integrationAhead = [] } = options;
  const root = makeTempRoot(prefix);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'project');
  mkdirSync(directory, { recursive: true });
  const config = join(directory, 'opencode.json');
  const recovery = join(root, 'recovery');
  mkdirSync(recovery);
  const defaults = (definitions[role].permissions as PermissionRule[]).map(normalizeRule);
  const deny = defaults.find(rule => rule.action === '*' && rule.resource === '*' && rule.effect === 'deny')!;
  const guardStart = defaults.findIndex(isOpenCodeGuardrailRule);
  const noAiSlop = defaults.filter(rule => rule.action === 'skill' && rule.resource === 'harness-procedure-no-ai-slop');
  const guardrails = defaults.slice(guardStart).filter(rule => !noAiSlop.includes(rule));
  const tail = [...noAiSlop, ...guardrails];
  const sameRule = (a: PermissionRule, b: PermissionRule) => JSON.stringify(a) === JSON.stringify(b);
  const unowned = defaults.slice(0, guardStart).filter(rule => rule !== deny && !noAiSlop.includes(rule) && !ownedAhead.some(owned => sameRule(owned, rule)));
  const installedRules = [...unowned, ...ownedAhead, ...integrationAhead.map(entry => entry.rule), ...extraUnowned, deny, ...tail];
  const rulesFor = (target: NativeRole) => target === role ? installedRules : definitions[target].permissions as PermissionRule[];
  const provenanceFor = (target: NativeRole): { rule: PermissionRule; sources: string[] }[] => target === role
    ? [
      ...ownedAhead.map(rule => ({ rule, sources: [`native:${role}`] })),
      ...integrationAhead.map(entry => ({ rule: entry.rule, sources: [entry.source] })),
      { rule: deny, sources: [`native:${role}`] },
      ...(guardrailsOwned ? tail : noAiSlop).map(rule => ({ rule, sources: [`native:${role}`] })),
    ]
    : (definitions[target].permissions as PermissionRule[]).map(rule => ({ rule, sources: [`native:${target}`] }));
  const plans = Object.fromEntries(nativeRoles.map(target => [target, {
    rules: rulesFor(target),
    provenance: provenanceFor(target),
    preview: { additions: [], removals: [], retainedObsolete: [], order: rulesFor(target), conflicts: [] },
  }])) as unknown as Record<NativeRole, ReconciliationResult>;
  const installed = JSON.stringify({
    agents: Object.fromEntries(nativeRoles.map(target => [target, {
      description: definitions[target].description,
      mode: definitions[target].mode,
      model: 'custom/model#low',
      system: definitions[target].system,
      permissions: plans[target].rules,
    }])),
  }, null, 2);
  const chain = discoverReceiptChain(recovery, config, 'opencode');
  const pending = writePendingSuccessor(chain, createSuccessorReceipt(chain, undefined, installed, plans, undefined, { host: 'opencode' }));
  writeFileSync(config, installed);
  finalizeSuccessor(pending, installed);
  return { fixture: { root, directory, config, recovery, installed }, deny, unowned, tail };
}

for (const role of ['lead', 'implementer', 'reviewer'] as const) {
  test(`${role}: an appended * * deny relocates ahead of unowned defaults, which are listed as now live before confirmation, and uninstall keeps them`, async t => {
    const { fixture, deny, unowned, tail } = seedAppendedDeny(t, `harness-relocate-${role}-`, role);

    const result = await update(fixture, 'update', { template: 'yes' });
    assert.equal(result.status, 0, result.errors.join('\n'));
    assert.ok(result.output.includes(`    - ${JSON.stringify(deny)}`), result.output.join('\n'));
    assert.ok(result.output.includes('    ! reordered: * * (deny) moved to restore precedence (may re-enable earlier allow/ask rules shadowed by this deny)'), result.output.join('\n'));
    const prompt = result.log.findIndex(entry => entry.startsWith('? Type update'));
    assert.ok(prompt > 0);
    // Only non-deny rules are made live by relocating the deny; unowned deny defaults are never listed as now live.
    for (const rule of unowned.filter(rule => rule.effect !== 'deny')) {
      const at = result.log.indexOf(nowLiveLine(rule));
      assert.ok(at >= 0 && at < prompt, nowLiveLine(rule));
    }
    for (const rule of unowned.filter(rule => rule.effect === 'deny')) {
      assert.ok(!result.log.includes(nowLiveLine(rule)), nowLiveLine(rule));
    }
    assert.ok(!result.output.some(line => line.includes('(harness-owned)')), result.output.join('\n'));

    const saved = readFileSync(fixture.config, 'utf8');
    const savedRules = rolePermissions(saved, fixture.config, role);
    assert.deepEqual(savedRules, [deny, ...unowned, ...tail]);
    // Unowned deny defaults keep their native position after the unowned shell * ask rule.
    const sameRule = (a: PermissionRule, b: PermissionRule) => a.action === b.action && a.resource === b.resource && a.effect === b.effect;
    const shellAsk = savedRules.findIndex(rule => sameRule(rule, { action: 'shell', resource: '*', effect: 'ask' }));
    for (const rule of unowned.filter(rule => rule.effect === 'deny' && rule.action === 'shell')) {
      assert.ok(shellAsk >= 0 && savedRules.findIndex(entry => sameRule(entry, rule)) > shellAsk, JSON.stringify(rule));
    }

    const head = readInstallationReceipt(headPath(fixture.recovery, fixture.config), fixture.config);
    const evidence = head.version === 2 ? head.permissions.find(p => p.path[1] === role) : undefined;
    const ownedKeys = (evidence?.owned ?? []).map(item => JSON.stringify(item.rule)).sort();
    assert.deepEqual(ownedKeys, [deny, ...tail].map(rule => JSON.stringify(rule)).sort());

    // Uninstall removes only the owned rules and keeps the unowned defaults.
    const restore = planUninstall(head, saved);
    assert.deepEqual(restore.conflicts, []);
    assert.deepEqual(rolePermissions(restore.updated, fixture.config, role), unowned);

    // A repeat update has nothing to relocate and shows no now-live rules.
    const next = await update(fixture, 'update', { template: 'yes' });
    assert.equal(next.status, 0, next.errors.join('\n'));
    assert.ok(!next.output.some(line => line.includes('now live') || line.includes('reordered') || line.includes('effect change')), next.output.join('\n'));
    assert.deepEqual(rolePermissions(readFileSync(fixture.config, 'utf8'), fixture.config, role), [deny, ...unowned, ...tail]);
  });
}

test('cancelling the relocation of an appended * * deny lists the now-live rules and writes nothing', async t => {
  const { fixture, unowned } = seedAppendedDeny(t, 'harness-relocate-cancel-', 'lead');
  const before = snapshotFiles(fixture.recovery);
  const result = await update(fixture, 'cancel', { template: 'yes' });
  assert.equal(result.status, 0, result.errors.join('\n'));
  assert.ok(result.output.includes(nowLiveLine(unowned[0]!)), result.output.join('\n'));
  assert.ok(result.output.includes('Update cancelled. No files or receipts were modified.'));
  assert.equal(readFileSync(fixture.config, 'utf8'), fixture.installed);
  assert.deepEqual(snapshotFiles(fixture.recovery), before);
  assert.equal(existsSync(join(fixture.directory, '.opencode', 'commands')), false);
});

test('an extra unowned custom rule ahead of an appended * * deny still blocks the update with no writes', async t => {
  const custom: PermissionRule = { action: 'shell', resource: 'custom-tool *', effect: 'allow' };
  const { fixture } = seedAppendedDeny(t, 'harness-relocate-custom-', 'lead', [custom]);
  const before = snapshotFiles(fixture.recovery);
  const result = await update(fixture, 'update', { template: 'yes' });
  assert.equal(result.status, 2, result.output.join('\n'));
  assert.ok(result.errors.some(line => line.includes('[lead] last-match: Cannot place/relocate * * deny because it would re-enable unowned rule shell custom-tool *.')), result.errors.join('\n'));
  assert.ok(!result.questions.some(question => question.startsWith('Type update')));
  assert.equal(readFileSync(fixture.config, 'utf8'), fixture.installed);
  assert.deepEqual(snapshotFiles(fixture.recovery), before);
});

test('a reviewer with an extra unowned meeting-task-extraction skill rule blocks the relocation with no writes', async t => {
  const meeting: PermissionRule = { action: 'skill', resource: 'harness-procedure-meeting-task-extraction', effect: 'allow' };
  const { fixture } = seedAppendedDeny(t, 'harness-relocate-meeting-', 'reviewer', [meeting]);
  const before = snapshotFiles(fixture.recovery);
  const result = await update(fixture, 'update', { template: 'yes' });
  assert.equal(result.status, 2, result.output.join('\n'));
  assert.ok(result.errors.some(line => line.includes('[reviewer] last-match: Cannot place/relocate * * deny because it would re-enable unowned rule skill harness-procedure-meeting-task-extraction.')), result.errors.join('\n'));
  assert.ok(!result.questions.some(question => question.startsWith('Type update')));
  assert.equal(readFileSync(fixture.config, 'utf8'), fixture.installed);
  assert.deepEqual(snapshotFiles(fixture.recovery), before);
});

const externalDirectoryAsk: PermissionRule = { action: 'external_directory', resource: '*', effect: 'ask' };
const noAiSlopSkill: PermissionRule = { action: 'skill', resource: 'harness-procedure-no-ai-slop', effect: 'allow' };
const readAllow: PermissionRule = { action: 'read', resource: '*', effect: 'allow' };

// The reporter's receipt owns only `* * deny` and the no-ai-slop skill rule per role; the guardrail denies after them are unowned.
for (const role of ['lead', 'implementer', 'reviewer'] as const) {
  test(`${role}: receipt ownership (guardrails unowned) relocates the appended * * deny, lists now-live rules before confirmation, keeps only the deny and no-ai-slop owned, and uninstalls to the unowned rules and guardrails`, async t => {
    const { fixture, deny, unowned, tail } = seedAppendedDeny(t, `harness-receipt-shape-${role}-`, role, [], { guardrailsOwned: false });
    const guardrails = tail.filter(rule => isOpenCodeGuardrailRule(rule));

    // Preview, then confirm with `update`.
    const result = await update(fixture, 'update', { template: 'yes' });
    assert.equal(result.status, 0, result.errors.join('\n'));
    assert.ok(result.output.includes(`    - ${JSON.stringify(deny)}`), result.output.join('\n'));
    assert.ok(result.output.includes('    ! reordered: * * (deny) moved to restore precedence (may re-enable earlier allow/ask rules shadowed by this deny)'), result.output.join('\n'));
    const prompt = result.log.findIndex(entry => entry.startsWith('? Type update'));
    assert.ok(prompt > 0);
    for (const rule of unowned.filter(rule => rule.effect !== 'deny')) {
      const at = result.log.indexOf(nowLiveLine(rule));
      assert.ok(at >= 0 && at < prompt, nowLiveLine(rule));
    }
    for (const rule of [...unowned.filter(rule => rule.effect === 'deny'), ...guardrails]) {
      assert.ok(!result.log.includes(nowLiveLine(rule)), nowLiveLine(rule));
    }
    assert.ok(!result.output.some(line => line.includes('(harness-owned)')), result.output.join('\n'));

    // Saved order: the deny moves to the front, unowned defaults keep their order, and the owned skill rule and guardrails follow.
    const saved = readFileSync(fixture.config, 'utf8');
    assert.deepEqual(rolePermissions(saved, fixture.config, role), [deny, ...unowned, ...tail]);

    // Owned set matches the receipt shape exactly.
    const head = readInstallationReceipt(headPath(fixture.recovery, fixture.config), fixture.config);
    const evidence = head.version === 2 ? head.permissions.find(p => p.path[1] === role) : undefined;
    assert.deepEqual(evidence?.owned, [
      { rule: deny, sources: [`native:${role}`] },
      { rule: noAiSlopSkill, sources: [`native:${role}`] },
    ]);

    // Uninstall removes only the owned rules and keeps the unowned defaults and guardrails.
    const restore = planUninstall(head, saved);
    assert.deepEqual(restore.conflicts, []);
    assert.deepEqual(rolePermissions(restore.updated, fixture.config, role), [...unowned, ...guardrails]);

    // A repeat update has nothing to relocate and shows no now-live rules.
    const next = await update(fixture, 'update', { template: 'yes' });
    assert.equal(next.status, 0, next.errors.join('\n'));
    assert.ok(!next.output.some(line => line.includes('now live') || line.includes('reordered') || line.includes('effect change')), next.output.join('\n'));
    assert.deepEqual(rolePermissions(readFileSync(fixture.config, 'utf8'), fixture.config, role), [deny, ...unowned, ...tail]);
  });
}

test('lead: an owned native default ahead of an appended * * deny is listed as now live (harness-owned) and stays owned', async t => {
  const { fixture, deny, tail } = seedAppendedDeny(t, 'harness-owned-ahead-', 'lead', [], { ownedAhead: [externalDirectoryAsk] });

  const result = await update(fixture, 'update', { template: 'yes' });
  assert.equal(result.status, 0, result.errors.join('\n'));
  assert.ok(result.output.includes(`    ! now live: ${JSON.stringify(externalDirectoryAsk)} (harness-owned)`), result.output.join('\n'));

  // The owned rule stays owned by the native lead source; nothing else gains ownership.
  const head = readInstallationReceipt(headPath(fixture.recovery, fixture.config), fixture.config);
  const evidence = head.version === 2 ? head.permissions.find(p => p.path[1] === 'lead') : undefined;
  const ownedKeys = (evidence?.owned ?? []).map(item => JSON.stringify(item.rule)).sort();
  assert.deepEqual(ownedKeys, [deny, externalDirectoryAsk, ...tail].map(rule => JSON.stringify(rule)).sort());
  assert.deepEqual(evidence?.owned.find(item => JSON.stringify(item.rule) === JSON.stringify(externalDirectoryAsk)), { rule: externalDirectoryAsk, sources: ['native:lead'] });
});

test('lead: an integration-owned rule ahead of an appended * * deny still blocks the update with no writes', async t => {
  const integrationRule: PermissionRule = { action: 'shell', resource: 'gh pr view *', effect: 'allow' };
  const { fixture } = seedAppendedDeny(t, 'harness-relocate-integration-', 'lead', [], { integrationAhead: [{ rule: integrationRule, source: 'integration:gh' }] });
  const before = snapshotFiles(fixture.recovery);

  const result = await update(fixture, 'update', { template: 'yes' });
  assert.equal(result.status, 2, result.output.join('\n'));
  assert.ok(result.errors.some(line => line.includes('[lead] last-match: Cannot place/relocate * * deny because it would re-enable retained rule shell gh pr view *.')), result.errors.join('\n'));
  assert.ok(!result.questions.some(question => question.startsWith('Type update')));
  assert.equal(readFileSync(fixture.config, 'utf8'), fixture.installed);
  assert.deepEqual(snapshotFiles(fixture.recovery), before);
});

test('lead: a duplicated unowned native rule ahead of an appended * * deny blocks the update with no writes', async t => {
  const { fixture } = seedAppendedDeny(t, 'harness-relocate-duplicate-', 'lead', [readAllow]);
  const before = snapshotFiles(fixture.recovery);

  const result = await update(fixture, 'update', { template: 'yes' });
  assert.equal(result.status, 2, result.output.join('\n'));
  assert.ok(result.errors.some(line => line.includes('[lead] identity: Conflicting existing permission rule read *.')), result.errors.join('\n'));
  assert.ok(!result.questions.some(question => question.startsWith('Type update')));
  assert.equal(readFileSync(fixture.config, 'utf8'), fixture.installed);
  assert.deepEqual(snapshotFiles(fixture.recovery), before);
});
