import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'yaml';
import { nativeRoles } from '../src/native-role-types.ts';
import {
  checkPreflightCommand,
  defaultPreflightCommand,
  defaultPreflightGuide,
  installedPreflightCommand,
  installedPreflightGuide,
  installedPreflightLocation,
  loadRoleDefinition,
  loadRoleDefinitions,
  openCodePreflightCommand,
  preflightGuidePlaceholder,
  preflightLocationPlaceholder,
  preflightPlaceholder,
  substitutePreflightCommand
} from '../src/role-definitions.ts';
import { compileOpenCodeRole, compileOpenCodeRoles } from '../src/opencode-role-compiler.ts';

const agentsDirectory = fileURLToPath(new URL('../agents/', import.meta.url));
const operatorSource = readFileSync(new URL('../agents/operator.md', import.meta.url), 'utf8');
const leadSource = readFileSync(new URL('../agents/lead.md', import.meta.url), 'utf8');

// Operator's preflight ASK guards: each one is `*<character>*` after the preflight command.
const guardCharacters = ['&', '`', '\n', '\r', '>', '<', '$', ';', '|'];
// The previous literal native-pattern values (before the placeholder), in source order.
const previousPreflightPatterns = [
  'npm run harness:preflight -- *',
  ...guardCharacters.map(character => `npm run harness:preflight -- *${character}*`)
];
const installedRoot = '/example/harness';
const installedCommand = `node "${installedRoot}/scripts/preflight.ts"`;

function frontmatterOf(text: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  assert.ok(match, 'role source has frontmatter');
  return match[1]!;
}

function bodyOf(text: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  assert.ok(match, 'role source has frontmatter');
  return match[2]!;
}

function nativePatternValues(rules: readonly { resource: { kind: string } & Partial<{ value: string }> }[]): string[] {
  return rules.flatMap(rule => rule.resource.kind === 'native-pattern' && typeof rule.resource.value === 'string' ? [rule.resource.value] : []);
}

test('operator source uses the preflight placeholder in every preflight pattern and in prompt text', () => {
  const header = parseDocument(frontmatterOf(operatorSource)).toJSON() as { policy: { rules: { resource: { kind: string; value?: string } }[] } };
  const values = nativePatternValues(header.policy.rules);
  const preflight = values.filter(value => value.includes('preflight'));
  assert.equal(preflight.length, 10, 'one allow rule and nine ASK guards');
  for (const value of preflight) {
    assert.ok(value.startsWith(`${preflightPlaceholder} *`), value);
    assert.ok(!value.includes('npm run harness:preflight'), value);
  }
  assert.match(operatorSource, /value: "\{\{harness-preflight\}\} \*"/, 'unquoted plain scalar would parse as a flow mapping');
  const body = bodyOf(operatorSource);
  assert.ok(body.includes(`Run \`${preflightPlaceholder} --worktree <path> --base <confirmed-base> --task <key> --json\``));
  assert.ok(!body.includes('npm run harness:preflight'), 'no literal preflight command remains in the prompt text');
});

test('default loader output keeps the previous npm preflight patterns and prompt text byte-identical', () => {
  assert.equal(defaultPreflightCommand, 'npm run harness:preflight --');
  const definitions = loadRoleDefinitions(agentsDirectory);
  for (const role of nativeRoles) {
    assert.equal(definitions[role].preflightCommand, defaultPreflightCommand, role);
    assert.ok(!definitions[role].instructions.includes(preflightPlaceholder), `${role} instructions command substituted`);
    assert.ok(!definitions[role].instructions.includes(preflightGuidePlaceholder), `${role} instructions guide substituted`);
  }
  assert.deepEqual(nativePatternValues(definitions.operator.deployment.opencode.policy.rules).filter(value => value.includes('harness:preflight')), previousPreflightPatterns);
  assert.ok(definitions.operator.instructions.includes('Run `npm run harness:preflight -- --worktree <path> --base <confirmed-base> --task <key> --json` from the confirmed harness checkout, targeting'));
  assert.ok(definitions.operator.instructions.includes(defaultPreflightGuide));
  const compiled = compileOpenCodeRole(definitions.operator);
  assert.deepEqual(compiled.diagnostics, []);
  const permissions = compiled.definition!.permissions as { action: string; resource: string; effect: string }[];
  assert.deepEqual(permissions.filter(rule => rule.resource.includes('harness:preflight')).map(rule => rule.resource), previousPreflightPatterns);
  assert.deepEqual(permissions.find(rule => rule.resource === 'npm run harness:preflight -- *'), { action: 'shell', resource: 'npm run harness:preflight -- *', effect: 'allow' });
});

test('placeholder substitution happens after YAML parse and fills instructions and native patterns', () => {
  // The OpenCode form contains double quotes; substituting raw text would break the quoted YAML scalars.
  const definition = loadRoleDefinition(operatorSource, 'operator', 'operator.md', installedCommand);
  assert.equal(definition.preflightCommand, installedCommand);
  assert.ok(definition.instructions.includes(`Run \`${installedCommand} --worktree <path>`));
  assert.ok(definition.instructions.includes(`\`${installedCommand} --version\``));
  assert.ok(definition.instructions.includes(`\`${installedRoot}/docs/preflight.md\``));
  assert.ok(!definition.instructions.includes('confirmed harness checkout'));
  assert.ok(nativePatternValues(definition.deployment.opencode.policy.rules).includes(`${installedCommand} *`));
});

test('an unfilled or empty preflight placeholder fails closed', () => {
  assert.throws(() => loadRoleDefinition(leadSource.replace(/description: .+/, 'description: "Run {{harness-preflight}} first"'), 'lead'), /Unfilled preflight placeholder/);
  assert.throws(() => loadRoleDefinition(leadSource.replace(/description: .+/, 'description: "Read {{harness-preflight-guide}} first"'), 'lead'), /Unfilled preflight placeholder/);
  assert.throws(() => loadRoleDefinition(leadSource.replace(/description: .+/, 'description: "Run {{harness-preflight-location}}"'), 'lead'), /Unfilled preflight placeholder/);
  assert.equal(installedPreflightLocation(defaultPreflightCommand), ' from the confirmed harness checkout');
  assert.equal(installedPreflightLocation(installedCommand), '');
  assert.throws(() => substitutePreflightCommand(`run ${preflightPlaceholder}`, ''), /must not be empty/);
  assert.throws(() => substitutePreflightCommand(`run ${preflightPlaceholder}`, '   '), /must not be empty/);
  assert.throws(() => loadRoleDefinition(leadSource, 'lead', 'lead.md', ''), /must not be empty/);
  assert.throws(() => substitutePreflightCommand(`run ${preflightPlaceholder}`, preflightPlaceholder), /forbidden characters/);
  assert.equal(installedPreflightGuide(defaultPreflightCommand), defaultPreflightGuide);
  assert.equal(installedPreflightGuide(installedCommand), `\`${installedRoot}/docs/preflight.md\``);
});

test('unsafe preflight paths and commands are rejected and safe ones pass', () => {
  for (const path of [
    '/example/har"ness', '/example/har*ness', '/example/har?ness', '/example/har&ness', '/example/har`ness',
    '/example/har;ness', '/example/har|ness', '/example/har{ness', '/example/har}ness', '/example/har$ness',
    '/example/har<ness', '/example/har>ness', '/example/har\nness', '/example/har\rness',
    'C:\\example\\harness', 'relative/harness', '/example/harness/'
  ]) {
    assert.throws(() => openCodePreflightCommand(path), /Unsafe preflight path/, JSON.stringify(path));
  }
  assert.equal(openCodePreflightCommand(installedRoot), installedCommand);
  assert.equal(openCodePreflightCommand('C:/example/harness'), 'node "C:/example/harness/scripts/preflight.ts"');
  assert.doesNotThrow(() => checkPreflightCommand(defaultPreflightCommand));
  assert.doesNotThrow(() => checkPreflightCommand(installedCommand));
  for (const command of [
    'node "/example/a"b/scripts/preflight.ts"',
    'node "/example/a*/scripts/preflight.ts"',
    'npm run harness:preflight -- * ; rm',
    'npm run harness:preflight --&&git push'
  ]) {
    assert.throws(() => checkPreflightCommand(command), /Unsafe preflight/, command);
    assert.throws(() => loadRoleDefinition(operatorSource, 'operator', 'operator.md', command), /Unsafe preflight/, command);
  }
});

test('installedPreflightCommand is the renamed command and openCodePreflightCommand is an alias of it', () => {
  assert.equal(openCodePreflightCommand, installedPreflightCommand);
  assert.equal(installedPreflightCommand(installedRoot), installedCommand);
  assert.equal(openCodePreflightCommand(installedRoot), installedCommand);
  assert.equal(installedPreflightCommand('C:/example/harness'), 'node "C:/example/harness/scripts/preflight.ts"');
  assert.throws(() => installedPreflightCommand('relative/harness'), /Unsafe preflight path/);
});

test('OpenCode installed form emits the node allow rule with every ASK guard kept after it', () => {
  const definitions = loadRoleDefinitions(agentsDirectory, installedCommand);
  assert.equal(definitions.operator.preflightCommand, installedCommand);
  const compiled = compileOpenCodeRole(definitions.operator, { installedPreflightCommand: installedCommand });
  assert.deepEqual(compiled.diagnostics, []);
  const permissions = compiled.definition!.permissions as { action: string; resource: string; effect: string }[];
  const allow = permissions.findIndex(rule => rule.action === 'shell' && rule.resource === `${installedCommand} *` && rule.effect === 'allow');
  assert.notEqual(allow, -1, 'node allow rule');
  for (const character of guardCharacters) {
    const guard = permissions.findIndex(rule => rule.action === 'shell' && rule.resource === `${installedCommand} *${character}*` && rule.effect === 'ask');
    assert.notEqual(guard, -1, JSON.stringify(character));
    assert.ok(guard > allow, 'guards follow the allow rule so last-match keeps them in force');
  }
  assert.ok(!permissions.some(rule => rule.resource.includes('npm run harness:preflight')), 'no npm preflight rule in the installed form');
  assert.ok(permissions.some(rule => rule.action === 'shell' && rule.resource === 'git push *' && rule.effect === 'deny'), 'remote Git denies are preserved');
  const all = compileOpenCodeRoles(definitions, { installedPreflightCommand: installedCommand });
  assert.deepEqual(all.diagnostics, []);
});

test('OpenCode compile throws when the supplied installed command differs from the recorded one', () => {
  const recorded = loadRoleDefinitions(agentsDirectory).operator;
  assert.doesNotThrow(() => compileOpenCodeRole(recorded));
  assert.doesNotThrow(() => compileOpenCodeRole(recorded, { installedPreflightCommand: defaultPreflightCommand }));
  assert.throws(() => compileOpenCodeRole(recorded, { installedPreflightCommand: installedCommand }), /does not match the command recorded/);
  const installed = loadRoleDefinitions(agentsDirectory, installedCommand).operator;
  assert.throws(() => compileOpenCodeRole(installed, { installedPreflightCommand: defaultPreflightCommand }), /does not match the command recorded/);
  assert.throws(() => compileOpenCodeRoles(loadRoleDefinitions(agentsDirectory), { installedPreflightCommand: installedCommand }), /does not match the command recorded/);
});

test('an installed OpenCode command whose path contains spaces is accepted and keeps the spaces', () => {
  const spacedRoot = 'C:/Users/example user/x';
  const spacedCommand = `node "${spacedRoot}/scripts/preflight.ts"`;
  assert.equal(openCodePreflightCommand(spacedRoot), spacedCommand);
  assert.doesNotThrow(() => checkPreflightCommand(spacedCommand));
  const definitions = loadRoleDefinitions(agentsDirectory, spacedCommand);
  assert.equal(definitions.operator.preflightCommand, spacedCommand);
  const compiled = compileOpenCodeRole(definitions.operator, { installedPreflightCommand: spacedCommand });
  assert.deepEqual(compiled.diagnostics, []);
  const permissions = compiled.definition!.permissions as { action: string; resource: string; effect: string }[];
  assert.ok(permissions.some(rule => rule.action === 'shell' && rule.resource === `${spacedCommand} *` && rule.effect === 'allow'), 'spaced node allow rule');
  assert.ok(permissions.some(rule => rule.action === 'shell' && rule.resource === `${spacedCommand} *&*` && rule.effect === 'ask'), 'spaced ASK guard');
});

test('an installed OpenCode command whose path contains a single quote is accepted (bash-safe)', () => {
  // Inside the double-quoted node argument, bash treats a single quote as a literal character.
  const quotedRoot = "C:/Users/example's user/x";
  const quotedCommand = `node "${quotedRoot}/scripts/preflight.ts"`;
  assert.equal(openCodePreflightCommand(quotedRoot), quotedCommand);
  assert.doesNotThrow(() => checkPreflightCommand(quotedCommand));
  const definitions = loadRoleDefinitions(agentsDirectory, quotedCommand);
  const compiled = compileOpenCodeRole(definitions.operator, { installedPreflightCommand: quotedCommand });
  assert.deepEqual(compiled.diagnostics, []);
  const permissions = compiled.definition!.permissions as { action: string; resource: string; effect: string }[];
  assert.ok(permissions.some(rule => rule.action === 'shell' && rule.resource === `${quotedCommand} *` && rule.effect === 'allow'), 'single-quote node allow rule');
});

test('an installed OpenCode command whose path contains % or ^ is accepted under bash, not rejected (current behaviour)', () => {
  // Current behaviour: neither % nor ^ is in forbiddenPreflightCharacters, so both pass the path check.
  // Quoting and guard behaviour for these characters under cmd or PowerShell is not covered (see docs/preflight.md).
  for (const root of ['C:/Users/example%user/x', 'C:/Users/example^user/x']) {
    const command = `node "${root}/scripts/preflight.ts"`;
    assert.equal(openCodePreflightCommand(root), command, root);
    assert.doesNotThrow(() => checkPreflightCommand(command), root);
  }
});

test('handoff roles receive the installed guide and --version while non-handoff roles and non-operator permissions are unchanged', () => {
  const defaults = loadRoleDefinitions(agentsDirectory);
  const installed = loadRoleDefinitions(agentsDirectory, installedCommand);
  const handoffRoles = new Set(['lead', 'operator', 'external', 'reviewer', 'qa']);
  for (const role of nativeRoles) {
    const source = readFileSync(new URL(`../agents/${role}.md`, import.meta.url), 'utf8');
    if (handoffRoles.has(role)) {
      if (role === 'operator') {
        assert.ok(source.includes(preflightPlaceholder), `${role} source uses command placeholder`);
      }
      assert.ok(source.includes(preflightGuidePlaceholder), `${role} source uses guide placeholder`);
      assert.ok(installed[role].instructions.includes(`\`${installedRoot}/docs/preflight.md\``), `${role} installed instructions point to installed guide`);
      assert.ok(installed[role].instructions.includes(`\`${installedCommand} --version\``), `${role} installed instructions point to installed --version`);
      assert.ok(!installed[role].instructions.includes('confirmed harness checkout'), `${role} installed instructions drop checkout requirement`);
      if (role === 'lead' || role === 'reviewer') {
        assert.ok(installed[role].instructions.includes('harnessVersion'), `${role} compares against receipt harnessVersion`);
        assert.ok(installed[role].instructions.includes('[dirty local changes]'), `${role} uses exact dirty suffix`);
      } else if (role === 'qa' || role === 'external') {
        assert.ok(!installed[role].instructions.includes('harnessVersion'), `${role} consumes relayed --version without receipt comparison`);
      }
      if (role !== 'operator') {
        assert.ok(!defaults[role].instructions.includes('no harness checkout required'), `${role} default instructions omit installed-runtime note (R3-04)`);
        assert.ok(!defaults[role].instructions.includes('runtime.json'), `${role} default instructions omit runtime.json (R3-04)`);
      }
    } else {
      assert.ok(!source.includes(preflightPlaceholder), `${role} source has no preflight placeholder`);
      assert.ok(!source.includes(preflightGuidePlaceholder), `${role} source has no guide placeholder`);
      assert.equal(installed[role].instructions, defaults[role].instructions, `${role} instructions`);
    }
    if (role !== 'operator') {
      assert.deepEqual(installed[role].deployment, defaults[role].deployment, `${role} deployment and permissions`);
    }
  }
  assert.notDeepEqual(installed.operator.deployment, defaults.operator.deployment, 'operator is the only role whose permissions receive the installed command');
});
