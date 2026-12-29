import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadRoleDefinitions } from '../src/role-definitions.ts';
import { loadWorkflowCommands } from '../src/workflow-commands.ts';
import {
  antigravityChildRoles,
  antigravityToolsForRole,
  compileAntigravitySubagentFile,
  compileAntigravitySubagentSpec,
  compileAntigravitySubagents,
  compileLeadOrchestrationRule,
  extractReviewerRubric,
  parseAntigravitySubagentFrontmatter,
  compileAntigravityHooks,
  compileAntigravityMcpConfig,
  compileAntigravitySkill,
  mergeAntigravityHooksConfig,
  mergeAntigravityMcpConfig,
  getAntigravityMergeGuardMjsSource,
} from '../src/antigravity-compiler.ts';

const rolesDir = fileURLToPath(new URL('../agents/', import.meta.url));
const commandsDir = fileURLToPath(new URL('../commands/', import.meta.url));
const roles = loadRoleDefinitions(rolesDir);
const commands = loadWorkflowCommands(commandsDir);

test('compileAntigravitySubagentSpec maps each role to scoped tools allowlists and model tiers', () => {
  const operator = compileAntigravitySubagentSpec('operator', roles.operator);
  assert.equal(operator.enableWriteTools, true);
  assert.equal(operator.enableMCPTools, false);
  assert.equal(operator.model, 'flash_lite');
  assert.ok(operator.tools.includes('write_file'));
  assert.ok(operator.tools.includes('edit_file'));
  assert.ok(operator.tools.includes('run_command'));

  const external = compileAntigravitySubagentSpec('external', roles.external);
  assert.equal(external.enableWriteTools, false);
  assert.equal(external.enableMCPTools, true);
  assert.equal(external.model, 'flash_lite');
  assert.ok(external.tools.includes('run_command'));
  assert.equal(external.tools.includes('write_file'), false);
  assert.equal(external.tools.includes('edit_file'), false);

  const implementer = compileAntigravitySubagentSpec('implementer', roles.implementer);
  assert.equal(implementer.enableWriteTools, true);
  assert.equal(implementer.enableMCPTools, false);
  assert.equal(implementer.model, 'flash');
  assert.ok(implementer.tools.includes('write_file'));
  assert.ok(implementer.tools.includes('edit_file'));
  assert.ok(implementer.tools.includes('run_command'));

  const reviewer = compileAntigravitySubagentSpec('reviewer', roles.reviewer);
  assert.equal(reviewer.enableWriteTools, false);
  assert.equal(reviewer.enableMCPTools, false);
  assert.equal(reviewer.model, 'pro');
  assert.ok(reviewer.tools.includes('run_command'));
  assert.equal(reviewer.tools.includes('write_file'), false);
  assert.equal(reviewer.tools.includes('edit_file'), false);

  const planner = compileAntigravitySubagentSpec('planner', roles.planner);
  assert.equal(planner.enableWriteTools, false);
  assert.equal(planner.enableMCPTools, false);
  assert.equal(planner.model, 'pro');
  assert.deepEqual(planner.tools, ['read_file', 'grep_search', 'find_by_name', 'list_dir']);

  const qa = compileAntigravitySubagentSpec('qa', roles.qa);
  assert.equal(qa.enableWriteTools, false);
  assert.equal(qa.enableMCPTools, false);
  assert.equal(qa.model, 'flash');
  assert.ok(qa.tools.includes('run_command'));
  assert.equal(qa.tools.includes('write_file'), false);
  assert.equal(qa.tools.includes('edit_file'), false);

  const researcher = compileAntigravitySubagentSpec('researcher', roles.researcher);
  assert.equal(researcher.enableWriteTools, false);
  assert.equal(researcher.enableMCPTools, false);
  assert.equal(researcher.model, 'flash');
  assert.deepEqual(researcher.tools, ['read_file', 'grep_search', 'find_by_name', 'list_dir']);
});

test('compileAntigravitySubagents emits deterministic YAML frontmatter files for all 7 child roles', () => {
  const projectAgents = compileAntigravitySubagents(roles, undefined, 'project');
  const globalAgents = compileAntigravitySubagents(roles, undefined, 'global');

  assert.equal(projectAgents.length, 7);
  assert.deepEqual(projectAgents.map(a => a.role), antigravityChildRoles);
  assert.deepEqual(projectAgents.map(a => a.relativePath), antigravityChildRoles.map(role => `.agents/agents/${role}.md`));
  assert.deepEqual(globalAgents.map(a => a.relativePath), antigravityChildRoles.map(role => `agents/${role}.md`));

  for (const agent of projectAgents) {
    const fm = parseAntigravitySubagentFrontmatter(agent.content);
    assert.ok(fm, `missing valid frontmatter for ${agent.role}`);
    assert.equal(fm.name, agent.role);
    assert.equal(fm.subagent, true);
    assert.ok(fm.description && fm.description.length > 0);
    assert.deepEqual(fm.tools, antigravityToolsForRole(agent.role));
    assert.equal(compileAntigravitySubagentFile(agent.role, roles[agent.role], undefined, 'project').content, agent.content);
  }

  const snapshot = requireReviewerSnapshot();
  const start = snapshot.indexOf('## Risk-tiered review\n');
  const end = snapshot.indexOf('\n## Checks and reporting', start);
  const expectedRubric = snapshot.slice(start + '## Risk-tiered review\n'.length, end).trim();
  assert.equal(extractReviewerRubric(roles.reviewer.instructions), expectedRubric);

  const expectedBodies: Partial<Record<(typeof antigravityChildRoles)[number], { title: string; body: string }>> = {
    operator: {
      title: 'Harness Git & Memory Operator',
      body: 'Owns local Git, worktree lifecycle, and shared MEMORY.md updates (plus approved AGENTS.md / AGENTS.personal.md consolidation). Does not edit app source. Runs preflight with `npm run harness:preflight -- --worktree <path> --base <confirmed-base> --task <key> --json`.',
    },
    external: {
      title: 'Harness Remote & Service Integrator',
      body: 'Exclusively owns MCP tools, remote Git pushing, and GitHub CLI operations. Does not merge PRs or edit application source. Do not push or open/update a PR until Lead supplies the human\'s explicit final approval of the current implementation and Operator\'s preflight handoff for that state. Stop and report to Lead if evidence is missing, malformed, inconsistent, stale, blocked, or inconclusive, unless an explicit, scoped human exception, quoted with the current result/state and waived checks, covers it. A later change voids it, and final approval is still required. Preflight command: `npm run harness:preflight --`.',
    },
    researcher: {
      title: 'Codebase Researcher',
      body: 'Explores codebase, reads files, and surveys architecture with read-only tools.',
    },
    planner: {
      title: 'Solution Architect & Planner',
      body: 'Develops scoped implementation plans, authors and maintains ADRs and design rationale (an ADR remains Proposed until accepted through the project\'s approval process, and file writes are performed by Implementer after approval), identifies documentation impact (affected artifacts and whether an ADR is needed), and defines test strategies and risk assessments. When project context sets minimumRigor, proposes conversational task rigor and rationale, identifies applicable inherited and mandatory minima, and chooses the narrowest bounded scope satisfying them. A task may raise but never silently lower or remove a minimum. If governance authority for lowering is unspecified, conflicting, or unconfirmed, preserve the minimum and ask Lead; plan approval is not authority to lower it. Does not implement.',
    },
    implementer: {
      title: 'Software Implementer',
      body: 'Implements approved changes, unit tests, and affected implementation documentation (examples, integration notes, and developer instructions); records an explicit documentation-impact assessment when impact is uncertain or when no documentation changes are needed; escalates material deviations from an approved ADR to Lead instead of silently rewriting an approved ADR or decision. Does not touch remote Git or MCP.',
    },
    reviewer: {
      title: 'Code Reviewer & Quality Gate',
      body: `Runs lint/build/unit checks where available, verifies documentation accuracy, and reports risk-tiered findings with re-run versus judged-from-evidence-only status. Does not modify app or documentation source.\n\n## Risk-tiered review\n\n${expectedRubric}`,
    },
    qa: {
      title: 'QA & Verification Specialist',
      body: 'Runs runtime/E2E verifications, Roborazzi, and device checks. Reports pass/fail findings without modifying application source.',
    },
  };

  for (const agent of projectAgents) {
    const fm = parseAntigravitySubagentFrontmatter(agent.content);
    assert.ok(fm, `missing valid frontmatter for ${agent.role}`);
    assert.equal(fm.name, agent.role);
    assert.equal(fm.subagent, true);
    assert.equal(fm.description, roles[agent.role].description.replace(/[\r\n]+/g, ' ').trim());
    assert.deepEqual(fm.tools, antigravityToolsForRole(agent.role));
    assert.equal(compileAntigravitySubagentFile(agent.role, roles[agent.role], undefined, 'project').content, agent.content);

    const bodyStart = agent.content.indexOf('\n---\n\n');
    assert.notEqual(bodyStart, -1, `missing body separator for ${agent.role}`);
    const expected = expectedBodies[agent.role]!;
    assert.equal(agent.content.slice(bodyStart + '\n---\n\n'.length), `# ${expected.title}\n\n${expected.body}\n`, `exact body for ${agent.role}`);
  }

  // Byte-exact assertion for researcher.md
  const researcherFile = projectAgents.find(a => a.role === 'researcher')!;
  assert.equal(
    researcherFile.content,
    [
      '---',
      'name: researcher',
      `description: ${roles.researcher.description}`,
      'subagent: true',
      'model: flash',
      'tools:',
      '  - read_file',
      '  - grep_search',
      '  - find_by_name',
      '  - list_dir',
      '---',
      '',
      '# Codebase Researcher',
      '',
      'Explores codebase, reads files, and surveys architecture with read-only tools.',
      '',
    ].join('\n')
  );
});

test('compileAntigravitySubagentFile safely YAML-escapes colons, quotes, and newlines in descriptions', () => {
  const trickyDescription = 'Handles: "quoted" values, \'single\', # hashes\nand multiline text';
  const trickyRoles = { ...roles, qa: { ...roles.qa, description: trickyDescription } };
  const artifact = compileAntigravitySubagentFile('qa', trickyRoles.qa, undefined, 'project');
  const fm = parseAntigravitySubagentFrontmatter(artifact.content);
  assert.ok(fm);
  assert.equal(fm.name, 'qa');
  assert.equal(fm.subagent, true);
  assert.equal(fm.description, 'Handles: "quoted" values, \'single\', # hashes and multiline text');
  assert.deepEqual(fm.tools, antigravityToolsForRole('qa'));
});

test('parseAntigravitySubagentFrontmatter returns undefined for missing or invalid frontmatter', () => {
  assert.equal(parseAntigravitySubagentFrontmatter('no frontmatter here'), undefined);
  assert.equal(parseAntigravitySubagentFrontmatter('---\nname: [unclosed\n---\nbody\n'), undefined);
  assert.equal(parseAntigravitySubagentFrontmatter('---\n- list\n---\nbody\n'), undefined);
});

test('compileLeadOrchestrationRule generates slim rule referencing declarative subagents within 24KB limit', () => {
  const rule = compileLeadOrchestrationRule(roles);
  assert.equal(rule.path, '.agents/rules/advanced-harness-lead.md');
  assert.ok(rule.content.includes('Lead Orchestrator Rule'));
  assert.ok(rule.content.includes('invoke_subagent'));
  assert.ok(rule.content.includes('.agents/agents/<role>.md'));
  assert.equal(rule.content.includes('## Subagent Role Registration Table'), false);
  assert.equal(rule.content.includes('## Complete Child Role Instructions'), false);
  assert.equal(rule.content.includes('## Subagent Definition Lifecycle'), false);
  assert.equal(rule.content.includes('ask the human to start a fresh session'), false);
  assert.match(rule.content, /not verified at runtime/i);
  assert.match(rule.content, /`run_command` can still modify files.*not a write boundary/s);
  assert.match(rule.content, /frontmatter does not express an MCP server\/tool allowlist.*instruction-only/s);
  assert.match(rule.content, /\*\*Documentation & Verification Tracking:\*\*/);
  assert.match(rule.content, /When project context sets `minimumRigor`, state conversational task rigor and rationale/);
  assert.match(
    rule.content,
    /`Implementer` → `Operator` preflight handoff → `Reviewer` \(configured checks, doc review, verification basis\) and applicable `QA` → present findings and obtain human accept\/discard decisions → scoped fixes, refreshed Operator preflight handoff & affected rechecks → explicit final human publication approval → `External` pushes and opens the PR/
  );
  assert.match(
    rule.content,
    /Lead must not delegate pushing, or creating or updating a PR by any route \(including MCP\), to `External` before `Reviewer` \(and applicable `QA`\) have reported findings and the human has explicitly approved publication/
  );
  assert.match(
    rule.content,
    /Any later change invalidates the handoff, approval, and any exception\. Missing, malformed, inconsistent, stale, blocked, or inconclusive evidence stops publication unless the human gives a quoted, scoped exception naming the current state; waived is not passed\./
  );
  assert.match(rule.content, /advisory workflow guidance, not an independently enforced security gate/i);

  for (const role of antigravityChildRoles) {
    assert.ok(rule.content.includes(`**${role}**`), `Lead rule lists ${role}`);
  }

  const byteLength = Buffer.byteLength(rule.content, 'utf8');
  assert.ok(byteLength <= 24000, `Lead rule must be <= 24,000 bytes, got ${byteLength}`);
  assert.ok(byteLength < 6000, `Slimmed Lead rule should be compact, got ${byteLength}`);
});

test('compileLeadOrchestrationRule rejects content over the 24,000-byte UTF-8 limit', () => {
  const oversizedRoles = { ...roles, qa: { ...roles.qa, description: 'x'.repeat(24001) } };
  assert.throws(() => compileLeadOrchestrationRule(oversizedRoles), /exceeds 24,000 bytes/);
});

function requireReviewerSnapshot(): string {
  return readFileSync(new URL('./fixtures/current-reviewer-system.txt', import.meta.url), 'utf8');
}

test('reviewer rubric extraction has literal boundary behavior', () => {
  const prefix = '## Risk-tiered review\n';
  assert.equal(extractReviewerRubric(`lead-in\n${prefix}body\n### Nested\nkept\n## Next\noutside`), 'body\n### Nested\nkept');
  assert.equal(extractReviewerRubric(`${prefix}body at eof`), 'body at eof');
  assert.equal(extractReviewerRubric(`lead\r\n${prefix.replaceAll('\n', '\r\n')}body\r\n## Next\r\noutside`), 'body');
  assert.throws(() => extractReviewerRubric('No rubric here.'), /missing the "## Risk-tiered review" section/);
});

test('compileAntigravityHooks configures PreToolUse gh pr merge guard', () => {
  const hooks = compileAntigravityHooks('/path/to/antigravity-merge-guard.mjs');
  assert.ok(hooks['gh-pr-merge-guard']);
  assert.equal(hooks['gh-pr-merge-guard'].enabled, true);
  assert.ok(hooks['gh-pr-merge-guard'].PreToolUse);
  const preToolUse = hooks['gh-pr-merge-guard'].PreToolUse;
  assert.ok(preToolUse);
  const firstHook = preToolUse[0];
  assert.ok(firstHook);
  assert.equal(firstHook.matcher, 'run_command');
  assert.equal(preToolUse[1]?.matcher, 'read_file|write_file|edit_file');
  assert.ok(firstHook.hooks[0]?.command.includes('antigravity-merge-guard.mjs'));
});

test('compileAntigravityHooks leaves the guard path unquoted on Windows and keeps POSIX quoting (#94)', () => {
  const windowsPath = 'C:\\Users\\dev\\.gemini\\config\\scripts\\antigravity-merge-guard.mjs';
  const hooks = compileAntigravityHooks(windowsPath, 'win32');
  assert.equal(hooks['gh-pr-merge-guard']?.PreToolUse?.[0]?.hooks[0]?.command, `node ${windowsPath}`);

  const posixPath = '/home/dev/.gemini/config/scripts/antigravity-merge-guard.mjs';
  assert.equal(compileAntigravityHooks(posixPath, 'linux')['gh-pr-merge-guard']?.PreToolUse?.[0]?.hooks[0]?.command, `node "${posixPath}"`);
  assert.equal(compileAntigravityHooks(posixPath, 'darwin')['gh-pr-merge-guard']?.PreToolUse?.[0]?.hooks[0]?.command, `node "${posixPath}"`);
});

test('compileAntigravityHooks rejects whitespace guard paths on Windows and keeps quoting elsewhere', () => {
  const spaced = 'C:\\Users\\Jane Doe\\.gemini\\config\\scripts\\antigravity-merge-guard.mjs';
  assert.throws(() => compileAntigravityHooks(spaced, 'win32'), /path contains whitespace.*no spaces/s);
  assert.throws(() => mergeAntigravityHooksConfig(undefined, spaced, undefined, 'win32'), /path contains whitespace/);

  const posixSpaced = '/home/jane/My Projects/app/.agents/scripts/antigravity-merge-guard.mjs';
  assert.equal(compileAntigravityHooks(posixSpaced, 'linux')['gh-pr-merge-guard']?.PreToolUse?.[0]?.hooks[0]?.command, `node "${posixSpaced}"`);
});

test('mergeAntigravityHooksConfig upgrades the legacy quoted guard without prior ownership evidence', () => {
  const guardPath = 'C:\\Users\\dev\\.gemini\\config\\scripts\\antigravity-merge-guard.mjs';
  const legacy = JSON.stringify({
    'other-hook': { PreToolUse: [{ matcher: 'run_command', hooks: [{ command: './check.sh' }] }] },
    'gh-pr-merge-guard': {
      enabled: true,
      PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: `node "${guardPath}"`, timeout: 10 }] }],
    },
  });

  const merged = mergeAntigravityHooksConfig(legacy, guardPath, undefined, 'win32');
  assert.equal(merged['gh-pr-merge-guard']?.PreToolUse?.[0]?.hooks[0]?.command, `node ${guardPath}`);
  assert.equal(merged['gh-pr-merge-guard']?.PreToolUse?.[1]?.matcher, 'read_file|write_file|edit_file');

  const unquotedLegacy = JSON.stringify({
    'gh-pr-merge-guard': {
      enabled: true,
      PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: `node ${guardPath}`, timeout: 10 }] }],
    },
  });
  const mergedUnquoted = mergeAntigravityHooksConfig(unquotedLegacy, guardPath, undefined, 'win32');
  assert.equal(mergedUnquoted['gh-pr-merge-guard']?.PreToolUse?.[0]?.hooks[0]?.command, `node ${guardPath}`);
  assert.equal(mergedUnquoted['gh-pr-merge-guard']?.PreToolUse?.[1]?.matcher, 'read_file|write_file|edit_file');
  const foreignUnquoted = unquotedLegacy.replace('antigravity-merge-guard.mjs', 'someone-else.mjs');
  assert.throws(() => mergeAntigravityHooksConfig(foreignUnquoted, guardPath, undefined, 'win32'), /Conflicting unowned/);
  assert.ok(merged['other-hook']);

  // A quoted command for a different script is still an unowned conflict
  const foreign = legacy.replace('antigravity-merge-guard.mjs', 'someone-else.mjs');
  assert.throws(() => mergeAntigravityHooksConfig(foreign, guardPath, undefined, 'win32'), /Conflicting unowned "gh-pr-merge-guard"/);
});

test('compileAntigravitySkill generates reusable skill without placeholder arguments', () => {
  const startIssue = compileAntigravitySkill('start-issue', commands['start-issue'], 'project');
  assert.equal(startIssue.relativePath, '.agents/skills/start-issue/SKILL.md');
  assert.ok(startIssue.content.includes('name: start-issue'));
  assert.ok(startIssue.content.includes('user\'s current chat invocation prompt'));
  assert.ok(!startIssue.content.includes('$ARGUMENTS'));
  assert.ok(!startIssue.content.includes('workflow instructions'));

  const defect = compileAntigravitySkill('report-defect', commands['report-defect'], 'global');
  assert.equal(defect.relativePath, 'skills/report-defect/SKILL.md');
  assert.ok(defect.content.includes('name: report-defect'));
  assert.ok(defect.content.includes('parent issue key/URL'));
  assert.ok(!defect.content.includes('$1'));
  assert.ok(!defect.content.includes('$2'));
  assert.ok(!defect.content.includes('issue-id'));
});

test('mergeAntigravityHooksConfig preserves unrelated hooks and rejects malformed JSON', () => {
  const existing = JSON.stringify({
    'lint-checker': {
      PostToolUse: [{ matcher: 'run_command', hooks: [{ command: './scripts/lint.sh' }] }],
    },
  }, null, 2);

  const merged = mergeAntigravityHooksConfig(existing, '/path/to/guard.mjs');
  assert.ok(merged['lint-checker']);
  assert.ok(merged['gh-pr-merge-guard']);

  // Malformed JSON throws
  assert.throws(() => mergeAntigravityHooksConfig('{ bad json', '/path/to/guard.mjs'), /Malformed existing hooks\.json/);

  // Conflicting unowned definition throws even if matcher is run_command
  const conflictCustomCommand = JSON.stringify({
    'gh-pr-merge-guard': {
      PreToolUse: [{ matcher: 'run_command', hooks: [{ command: './custom-script.sh' }] }],
    },
  });
  assert.throws(
    () => mergeAntigravityHooksConfig(conflictCustomCommand, '/path/to/guard.mjs'),
    /Conflicting unowned "gh-pr-merge-guard"/
  );

  // Disabled unowned definition throws
  const conflictDisabled = JSON.stringify({
    'gh-pr-merge-guard': {
      enabled: false,
      PreToolUse: [],
    },
  });
  assert.throws(
    () => mergeAntigravityHooksConfig(conflictDisabled, '/path/to/guard.mjs'),
    /Conflicting unowned "gh-pr-merge-guard"/
  );

  // Updating an attributable receipt-owned definition succeeds
  const priorOwned = compileAntigravityHooks('/old/path/guard.mjs');
  const priorOwnedText = JSON.stringify(priorOwned, null, 2);
  const updatedFromPrior = mergeAntigravityHooksConfig(priorOwnedText, '/new/path/guard.mjs', priorOwnedText);
  const guard = updatedFromPrior['gh-pr-merge-guard'];
  assert.ok(guard && guard.PreToolUse && guard.PreToolUse[0]?.hooks[0]?.command.includes('/new/path/guard.mjs'));
});

test('mergeAntigravityMcpConfig preserves unrelated servers and top-level fields', () => {
  const existing = JSON.stringify({
    customTopLevel: true,
    mcpServers: {
      customServer: { command: 'node', args: ['server.js'] },
    },
  }, null, 2);

  const merged = mergeAntigravityMcpConfig(existing, {
    newServer: { url: 'https://example.com/mcp' },
  });

  assert.equal((merged as any).customTopLevel, true);
  assert.ok(merged.mcpServers.customServer);
  assert.ok(merged.mcpServers.newServer);

  // Malformed JSON throws
  assert.throws(() => mergeAntigravityMcpConfig('{ bad json'), /Malformed existing mcp_config\.json/);
});
