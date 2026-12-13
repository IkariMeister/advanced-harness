import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loadRoleDefinitions } from '../src/role-definitions.ts';
import { nativeRoles } from '../src/native-role-types.ts';
import {
  claudeMcpServerOfToolEntry,
  claudeMcpServersFromTools,
  isValidClaudeMcpServer,
  normalizeClaudeMcpName,
  normalizeClaudeMcpServer,
  normalizeClaudeMcpServers,
  validateClaudeMcpAllowRule,
  validateClaudeMcpSelection,
} from '../src/claude-mcp.ts';
import {
  claudeDisclosures,
  compileClaudeLeadBlock,
  mappingsFor,
  mergeClaudeSettings,
  mergeClaudeSettingsWithOwnership,
} from '../src/claude-code-compiler.ts';

const definitions = loadRoleDefinitions(fileURLToPath(new URL('../agents/', import.meta.url)));
const selection = { servers: ['github', 'jira'], allow: ['mcp__github__get_*', 'mcp__jira__search'] };

test('server tokens normalize from mcp__<x>__, mcp__<x>, and bare names; other characters become underscores', () => {
  assert.equal(normalizeClaudeMcpServer('mcp__github__'), 'github');
  assert.equal(normalizeClaudeMcpServer('mcp__github'), 'github');
  assert.equal(normalizeClaudeMcpServer(' github '), 'github');
  assert.equal(normalizeClaudeMcpServer('my.server'), 'my_server');
  assert.equal(normalizeClaudeMcpName('a b/c'), 'a_b_c');
});

test('malformed server tokens are rejected: empty, whitespace, "*", "__" within the name, and a bare mcp', () => {
  for (const token of ['', '   ', 'mcp__', 'a b', 'a*', 'mcp', 'mcp__mcp__', 'a__b', 'mcp__a__b__', 'a.__b']) {
    assert.throws(() => normalizeClaudeMcpServer(token), Error, JSON.stringify(token));
  }
});

test('server names that normalize to a leading or trailing "_" are rejected, naming the input and the normalized value', () => {
  assert.throws(() => normalizeClaudeMcpServer('my.server.'), /"my\.server\." normalizes to "my_server_"/);
  assert.throws(() => normalizeClaudeMcpServer('_x'), /"_x" normalizes to "_x"/);
  assert.throws(() => normalizeClaudeMcpServer('mcp___x'), /must not start or end with "_"/);
  assert.throws(() => normalizeClaudeMcpServers(['github', '.jira']), /".jira" normalizes to "_jira"/);
  assert.throws(() => validateClaudeMcpSelection({ servers: ['_x'], allow: [] }), /Invalid claudeMcp server name "_x"/);
  assert.throws(() => validateClaudeMcpSelection({ servers: ['my_server_'], allow: [] }), /must not start or end with "_"/);
  assert.deepEqual(normalizeClaudeMcpServers(['my.server']), ['my_server'], 'interior underscores from normalization are still accepted');
});

test('duplicates and post-normalization collisions are explicit errors; distinct names are kept in order', () => {
  assert.throws(() => normalizeClaudeMcpServers(['github', 'mcp__github__']), /Duplicate MCP server "github"/);
  assert.throws(() => normalizeClaudeMcpServers(['my.server', 'my_server']), /both normalize to "my_server"/);
  assert.deepEqual(normalizeClaudeMcpServers(['jira', 'github']), ['jira', 'github']);
});

test('allow rules must name a selected server and an exact tool or a trailing-* prefix; server-wide rules are rejected', () => {
  assert.equal(validateClaudeMcpAllowRule('mcp__github__get_issue', ['github']), 'mcp__github__get_issue');
  assert.equal(validateClaudeMcpAllowRule('mcp__github__get_*', ['github']), 'mcp__github__get_*');
  for (const rule of ['mcp__github', 'mcp__github__', 'mcp__github__*', 'mcp__github__get*x', 'mcp__github__a b', 'mcp__github__a__b']) {
    assert.throws(() => validateClaudeMcpAllowRule(rule, ['github']), Error, rule);
  }
  assert.throws(() => validateClaudeMcpAllowRule('mcp__jira__search', ['github']), /not selected for External; selected servers: github\./);
  assert.throws(() => validateClaudeMcpAllowRule('mcp__jira__search', []), /selected servers: none\./);
  assert.throws(() => validateClaudeMcpAllowRule('Read(./docs/**)', ['github']), /must start with mcp__/);
});

test('a stored selection is validated strictly: unknown keys, server-wide allow, and duplicates are rejected', () => {
  assert.deepEqual(validateClaudeMcpSelection(selection), selection);
  assert.throws(() => validateClaudeMcpSelection({ ...selection, extra: true }), /unsupported keys/);
  assert.throws(() => validateClaudeMcpSelection({ servers: ['github'], allow: ['mcp__github__*'] }), /server-wide/);
  assert.throws(() => validateClaudeMcpSelection({ servers: ['github', 'github'], allow: [] }), /duplicate server/);
  assert.throws(() => validateClaudeMcpSelection({ servers: ['github'], allow: ['mcp__github__a', 'mcp__github__a'] }), /duplicate allow/);
});

test('with no selection, no Claude role gets MCP tools, every non-External role denies mcp__*, and the none note stays', () => {
  const mappings = mappingsFor(definitions);
  for (const role of nativeRoles) assert.ok(mappings[role].tools.every(tool => !tool.startsWith('mcp__')), role);
  for (const role of nativeRoles.filter(role => role !== 'external')) assert.ok(mappings[role].disallowedTools.includes('mcp__*'), role);
  assert.ok(!mappings.external.disallowedTools.includes('mcp__*'));
  assert.ok(mappings.external.unsupported.some(line => /no MCP server selected/.test(line)));
  assert.ok(claudeDisclosures(mappings).some(line => /external: mcp\.tool/.test(line)));
});

test('with a selection, only External gets mcp__<server>__* tools, its mcp.tool note is dropped, and the others still deny mcp__*', () => {
  const mappings = mappingsFor(definitions, selection);
  assert.deepEqual(mappings.external.tools.filter(tool => tool.startsWith('mcp__')), ['mcp__github__*', 'mcp__jira__*']);
  assert.ok(!mappings.external.unsupported.some(line => /mcp\.tool/.test(line)), 'no External mcp.tool unsupported note with a selection');
  assert.ok(mappings.external.mapped.some(line => /mcp__github__\*/.test(line)));
  assert.ok(!mappings.external.disallowedTools.includes('mcp__*'));
  for (const role of nativeRoles.filter(role => role !== 'external')) {
    assert.ok(mappings[role].tools.every(tool => !tool.startsWith('mcp__')), role);
    assert.ok(mappings[role].disallowedTools.includes('mcp__*'), role);
    assert.ok(mappings[role].unsupported.some(line => /External-only/.test(line)) || !mappings[role].unsupported.some(line => /mcp\.tool/.test(line)), role);
  }
  assert.ok(mappings.external.tools.includes('Read'), 'External keeps its managed tools');
  // Code Mode stays unmapped even with a selection.
  assert.ok(mappings.external.unsupported.some(line => /code-mode\.execute/.test(line)));
});

test('the Lead block names the MCP rule in the table and the disclaimer, without claiming discovery', () => {
  const block = compileClaudeLeadBlock(mappingsFor(definitions, selection));
  assert.ok(block.includes('mcp__github__*'));
  assert.match(block, /only External may use the MCP servers the human selected at install/);
  assert.match(block, /No server or tool is discovered or guessed/);
  assert.match(block, /mcp__<server>__\* wildcard tool matching/);
});

test('settings merge unions and dedupes selected allow rules, keeps other rules, and writes no server-wide allow or ask', () => {
  const first = JSON.parse(mergeClaudeSettings(JSON.stringify({ permissions: { allow: ['Read(./docs/**)', 'mcp__github__get_*'] } }), selection));
  assert.deepEqual(first.permissions.allow, ['Read(./docs/**)', 'mcp__github__get_*', 'mcp__jira__search']);
  assert.ok(!JSON.stringify(first.permissions.ask).includes('mcp__'));
  const once = mergeClaudeSettings(undefined, selection);
  assert.equal(mergeClaudeSettings(once, selection), once, 'idempotent for an unchanged selection');
});

test('settings merge retires only owned allow rules when the selection changes or clears, and keeps hand-added rules (#295)', () => {
  const baseline = JSON.stringify({ permissions: { allow: ['Read(./docs/**)'] } });
  const first = mergeClaudeSettingsWithOwnership(baseline, { servers: ['github'], allow: ['mcp__github__get_*'] });
  assert.deepEqual(first.ownership.owned.allow, ['mcp__github__get_*']);
  const edited = JSON.parse(first.text) as { permissions: { allow: string[] } };
  edited.permissions.allow.push('mcp__github__hand_added');
  const prior = { kind: 'receipt' as const, baseline, ownership: first.ownership };
  const replaced = mergeClaudeSettingsWithOwnership(JSON.stringify(edited), { servers: ['jira'], allow: ['mcp__jira__search*'] }, prior);
  assert.deepEqual(JSON.parse(replaced.text).permissions.allow, ['Read(./docs/**)', 'mcp__github__hand_added', 'mcp__jira__search*']);
  assert.deepEqual(replaced.retired, ['permissions.allow: mcp__github__get_*']);
  const cleared = mergeClaudeSettingsWithOwnership(replaced.text, { servers: [], allow: [] }, { ...prior, ownership: replaced.ownership });
  assert.deepEqual(JSON.parse(cleared.text).permissions.allow, ['Read(./docs/**)', 'mcp__github__hand_added']);
  const none = JSON.parse(mergeClaudeSettings(undefined));
  assert.equal(none.permissions.allow, undefined, 'no allow key is created for a none selection');
});

test('settings merge refuses an allow rule for an unselected server or a server-wide rule', () => {
  assert.throws(() => mergeClaudeSettings(undefined, { servers: ['github'], allow: ['mcp__jira__search'] }), /not selected/);
  assert.throws(() => mergeClaudeSettings(undefined, { servers: ['github'], allow: ['mcp__github__*'] }), /server-wide/);
  assert.throws(() => mergeClaudeSettings(undefined, { servers: ['github'], allow: ['mcp__github'] }), /server-wide/);
});

test('recorded tool entries imply their server prefixes, and malformed entries are ignored', () => {
  assert.deepEqual(claudeMcpServersFromTools(['Read', 'mcp__github__*', 'mcp__jira__*', 'mcp__github__*', 'mcp__bad', 'mcp__x__y']), ['github', 'jira']);
});

test('the installed-tools fallback ignores servers the validator rejects: leading or trailing "_", "__" inside, and a bare mcp (#279)', () => {
  const tools = ['mcp___x__*', 'mcp__x___*', 'mcp__a__b__*', 'mcp__mcp__*', 'mcp__github__*', 'mcp__github__*'];
  assert.deepEqual(claudeMcpServersFromTools(tools), ['github']);
  for (const tool of ['mcp___x__*', 'mcp__x___*', 'mcp__a__b__*', 'mcp__mcp__*']) {
    assert.equal(claudeMcpServerOfToolEntry(tool), undefined, tool);
    assert.equal(isValidClaudeMcpServer(claudeMcpServerOfToolEntry(tool) ?? tool.slice(5, -3)), false, tool);
  }
  assert.equal(claudeMcpServerOfToolEntry('mcp__github__*'), 'github');
  assert.equal(claudeMcpServerOfToolEntry('mcp__github__get_*'), undefined, 'only the installer-written server entry counts');
  assert.equal(claudeMcpServerOfToolEntry('mcp__github'), undefined);
});

test('the shared server check accepts what the selection validator accepts and nothing else', () => {
  assert.equal(isValidClaudeMcpServer('github'), true);
  assert.equal(isValidClaudeMcpServer('my_server'), true);
  assert.equal(isValidClaudeMcpServer('_x'), false);
  assert.equal(isValidClaudeMcpServer('x_'), false);
  assert.equal(isValidClaudeMcpServer('a__b'), false);
  assert.equal(isValidClaudeMcpServer('mcp'), false);
  assert.equal(isValidClaudeMcpServer('my.server'), false, 'normalization happens before storage, not in the check');
});
