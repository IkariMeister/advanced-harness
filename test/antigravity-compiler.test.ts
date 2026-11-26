import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadRoleDefinitions } from '../src/role-definitions.ts';
import { loadWorkflowCommands } from '../src/workflow-commands.ts';
import {
  compileAntigravitySubagentSpec,
  compileLeadOrchestrationRule,
  extractReviewerRubric,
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

test('compileAntigravitySubagentSpec maps each role to correct tool groups and model tiers', () => {
  const operator = compileAntigravitySubagentSpec('operator', roles.operator);
  assert.equal(operator.enableWriteTools, true);
  assert.equal(operator.enableMCPTools, false);
  assert.equal(operator.model, 'flash_lite');

  const external = compileAntigravitySubagentSpec('external', roles.external);
  assert.equal(external.enableWriteTools, true);
  assert.equal(external.enableMCPTools, true);
  assert.equal(external.model, 'flash_lite');

  const implementer = compileAntigravitySubagentSpec('implementer', roles.implementer);
  assert.equal(implementer.enableWriteTools, true);
  assert.equal(implementer.enableMCPTools, false);
  assert.equal(implementer.model, 'flash');

  const reviewer = compileAntigravitySubagentSpec('reviewer', roles.reviewer);
  assert.equal(reviewer.enableWriteTools, true);
  assert.equal(reviewer.enableMCPTools, false);
  assert.equal(reviewer.model, 'pro');

  const planner = compileAntigravitySubagentSpec('planner', roles.planner);
  assert.equal(planner.enableWriteTools, false);
  assert.equal(planner.enableMCPTools, false);
  assert.equal(planner.model, 'pro');

  const qa = compileAntigravitySubagentSpec('qa', roles.qa);
  assert.equal(qa.enableWriteTools, true);
  assert.equal(qa.enableMCPTools, false);
  assert.equal(qa.model, 'flash');

  const researcher = compileAntigravitySubagentSpec('researcher', roles.researcher);
  assert.equal(researcher.enableWriteTools, false);
  assert.equal(researcher.enableMCPTools, false);
  assert.equal(researcher.model, 'flash');
});

test('compileLeadOrchestrationRule generates valid rule conforming to 24KB limit', () => {
  const rule = compileLeadOrchestrationRule(roles);
  assert.equal(rule.path, '.agents/rules/advanced-harness-lead.md');
  assert.ok(rule.content.includes('Lead Orchestrator Rule'));
  assert.ok(rule.content.includes('define_subagent'));
  assert.ok(rule.content.includes('external'));
  assert.ok(rule.content.includes('operator'));
  assert.ok(rule.content.includes('implementer'));

  const byteLength = Buffer.byteLength(rule.content, 'utf8');
  assert.ok(byteLength <= 24000, `Lead rule must be <= 24,000 bytes, got ${byteLength}`);
});

test('compileLeadOrchestrationRule rejects content over the 24,000-byte UTF-8 limit', () => {
  const oversizedRoles = { ...roles, qa: { ...roles.qa, description: 'x'.repeat(24001) } };
  assert.throws(() => compileLeadOrchestrationRule(oversizedRoles), /exceeds 24,000 bytes/);
});

test('compileLeadOrchestrationRule grants command-running roles write tools with edit restrictions', () => {
  const rule = compileLeadOrchestrationRule(roles);
  const writeToolsFor = (role: string) => {
    const row = rule.content.split('\n').find(line => line.startsWith(`| **${role}** |`));
    assert.ok(row, `missing table row for ${role}`);
    return row.split('|')[3]?.trim();
  };

  assert.equal(writeToolsFor('external'), 'true');
  assert.equal(writeToolsFor('reviewer'), 'true');
  assert.equal(writeToolsFor('qa'), 'true');
  assert.equal(writeToolsFor('researcher'), 'false');
  assert.equal(writeToolsFor('planner'), 'false');
  assert.ok(rule.content.includes('Write Tools (edits + `run_command`)'));
  assert.match(rule.content, /External, Reviewer, and QA have write tools enabled only so they can run commands; they must never use file-edit tools/);
});

test('compileLeadOrchestrationRule reuses definitions only with reliable same-session evidence', () => {
  const rule = compileLeadOrchestrationRule(roles);
  assert.ok(rule.content.includes('## Subagent Definition Lifecycle'));
  assert.match(rule.content, /reliable visible evidence in this same current session proves its complete instructions and runtime settings/);
  assert.match(rule.content, /“already exists” response is not evidence of equivalence/);
  assert.match(rule.content, /missing, compacted, mismatched, or uncertain, stop and ask the human to start a fresh session/);
  assert.match(rule.content, /Do not infer\/read back hidden definitions/);
});

test('compileLeadOrchestrationRule carries all complete child instructions with safe boundaries', () => {
  const rule = compileLeadOrchestrationRule(roles);
  const snapshot = requireReviewerSnapshot();
  const start = snapshot.indexOf('## Risk-tiered review\n');
  const end = snapshot.indexOf('\n## Checks and reporting', start);
  assert.ok(start >= 0 && end > start, 'static reviewer snapshot contains rubric boundaries');
  const expectedRubric = snapshot.slice(start + '## Risk-tiered review\n'.length, end).trim();
  const rubric = extractReviewerRubric(roles.reviewer.instructions);
  const standaloneReviewer = compileAntigravitySubagentSpec('reviewer', roles.reviewer);
  assert.ok(standaloneReviewer.instructionSummary.includes(expectedRubric), 'standalone Reviewer spec embeds independent rubric text');
  assert.ok(rule.content.includes('## Complete Child Role Instructions'));
  assert.equal(rubric, expectedRubric, 'extractor matches the independent static current-reviewer snapshot');
  const expectedBodies = {
    operator: 'Owns local Git, worktree lifecycle, and shared MEMORY.md updates. Does not edit app source. Runs preflight with `npm run harness:preflight -- --worktree <path> --base <confirmed-base> --task <key> --json`.',
    external: 'Exclusively owns MCP tools, remote Git pushing, and GitHub CLI operations. Does not merge PRs. Preflight command: `npm run harness:preflight --`.',
    researcher: 'Explores codebase, reads files, and surveys architecture with read-only tools.',
    planner: 'Develops scoped implementation plans, authors and maintains ADRs and design rationale (an ADR remains Proposed until accepted through the project\'s approval process, and file writes are performed by Implementer after approval), identifies documentation impact (affected artifacts and whether an ADR is needed), and defines test strategies and risk assessments. When project context sets minimumRigor, proposes conversational task rigor and rationale, identifies applicable inherited and mandatory minima, and chooses the narrowest bounded scope satisfying them. A task may raise but never silently lower or remove a minimum. If governance authority for lowering is unspecified, conflicting, or unconfirmed, preserve the minimum and ask Lead; plan approval is not authority to lower it. Does not implement.',
    implementer: 'Implements approved changes, unit tests, and affected implementation documentation (examples, integration notes, and developer instructions); records an explicit documentation-impact assessment when impact is uncertain or when no documentation changes are needed; escalates material deviations from an approved ADR to Lead instead of silently rewriting an approved ADR or decision. Does not touch remote Git or MCP.',
    reviewer: standaloneReviewer.instructionSummary,
    qa: 'Runs runtime/E2E verifications, Roborazzi, and device checks. Reports pass/fail findings.',
  } as const;
  for (const role of ['operator', 'external', 'researcher', 'planner', 'implementer', 'reviewer', 'qa'] as const) {
    const section = extractBoundedRoleBody(rule.content, role);
    assert.equal(section.body, expectedBodies[role], `complete ${role} instruction bytes match independent expectation`);
    assert.ok(section.open.length >= 4 && /^~+$/.test(section.open), `${role} has an opening fence`);
    assert.equal(section.close, section.open, `${role} closes with its selected fence`);
  }
  const reviewerRow = '| **reviewer** | `pro` | true | false | `inherit` | Reviews changes and runs configured build, lint, unit, and Roborazzi checks |';
  assert.ok(rule.content.includes(reviewerRow), 'compact Reviewer table row remains exact');
  assert.ok(rule.content.includes(standaloneReviewer.instructionSummary), 'standalone Reviewer summary remains complete');
  assert.ok(!standaloneReviewer.instructionSummary.includes('see Reviewer Risk-Tiered Review below'));
  assert.match(standaloneReviewer.instructionSummary, /\*\*re-run\*\* versus \*\*judged from evidence only\*\*/);
  assert.match(standaloneReviewer.instructionSummary, /Check documentation accuracy, completeness, and alignment/);
  assert.match(rule.content, /\*\*Documentation & Verification Tracking:\*\* Lead tracks the documentation requirement, documentation-impact assessment, ADR\/documentation approval state, and Reviewer check verification basis \(\*\*re-run\*\* versus \*\*judged from evidence only\*\*, routing Reviewer re-run requests to an authorized command-running role when Reviewer cannot execute commands\) throughout the conversation and in the resume checklist on interruption or lost context\./);
  assert.match(extractBoundedRoleBody(rule.content, 'planner').body, /an ADR remains Proposed until accepted through the project's approval process, and file writes are performed by Implementer after approval/);
  assert.match(extractBoundedRoleBody(rule.content, 'implementer').body, /records an explicit documentation-impact assessment when impact is uncertain or when no documentation changes are needed; escalates material deviations from an approved ADR to Lead/);
  assert.match(rule.content, /When project context sets `minimumRigor`, state conversational task rigor and rationale/);
  for (const role of ['planner'] as const) {
    const body = extractBoundedRoleBody(rule.content, role).body;
    assert.match(body, /minimumRigor/);
    assert.match(body, /task rigor and rationale|conversational task rigor and rationale/);
    assert.match(body, /inherited and mandatory minima/);
    assert.match(body, /never silently lower or remove a minimum/);
    assert.match(body, /governance authority for lowering is unspecified, conflicting, or unconfirmed, preserve the minimum and ask Lead|governance authority for lowering is unspecified, conflicting, or unconfirmed, preserve the minimum and ask the human/);
    assert.match(body, /approval is not authority to lower it|approval are not authority to lower it/);
  }
  assert.ok(Buffer.byteLength(rule.content, 'utf8') <= 24_000, 'added guidance remains within the existing compiled-rule size limit');
});

test('instruction fences expand to avoid embedded delimiter collisions', () => {
  const adversarialInstruction = '\n~~~~~\nembedded zero indent\n ~~~~~ \nembedded one indent\n  ~~~~~\t\nembedded two indent\n   ~~~~~   \nembedded three indent\n';
  const collisionRoles = { ...roles, reviewer: { ...roles.reviewer, instructions: roles.reviewer.instructions.replace('### Specialized lenses', `${adversarialInstruction}\n### Specialized lenses`) } };
  const rule = compileLeadOrchestrationRule(collisionRoles);
  const reviewer = extractBoundedRoleBody(rule.content, 'reviewer');
  assert.equal(reviewer.open, '~~~~~~');
  assert.equal(reviewer.body, expectedReviewerWithAdversarialLines().replace('\n\n~~~~~', '\n\n\n~~~~~'));
  assert.ok(reviewer.body.includes(adversarialInstruction.trimStart().trimEnd()), 'all adversarial bytes remain inside the bounded body');
});

function extractBoundedRoleBody(rule: string, role: string): { open: string; body: string; close: string } {
  const sectionStart = rule.indexOf(`### ${role}\n`);
  assert.notEqual(sectionStart, -1, `missing ${role} section`);
  const section = rule.slice(sectionStart);
  const opener = /^Child role .* instruction body starts immediately below; only the matching fence closes this body\.\n(~+)\n/m.exec(section);
  assert.ok(opener, `missing opening boundary for ${role}`);
  const open = opener[1]!;
  const closeLine = `\n${open}\nEnd of child role ${role} instruction body.`;
  const closeAt = section.indexOf(closeLine, opener.index + opener[0].length);
  assert.notEqual(closeAt, -1, `missing bounded closing boundary for ${role}`);
  const afterClose = section.slice(closeAt + closeLine.length);
  assert.match(afterClose, /^\n\n### (?:operator|external|researcher|planner|implementer|reviewer|qa)\n|^\n\n## Subagent Definition Lifecycle\n/, `bounded ${role} closing boundary must precede the next rule section`);
  return { open, body: section.slice(opener.index + opener[0].length, closeAt), close: open };
}

function expectedReviewerWithAdversarialLines(): string {
  const snapshot = requireReviewerSnapshot();
  const start = snapshot.indexOf('## Risk-tiered review\n');
  const end = snapshot.indexOf('\n## Checks and reporting', start);
  const rubric = snapshot.slice(start + '## Risk-tiered review\n'.length, end).trim();
  return 'Runs lint/build/unit checks where available, verifies documentation accuracy, and reports risk-tiered findings with re-run versus judged-from-evidence-only status. Does not modify app or documentation source.\n\n## Risk-tiered review\n\n' + rubric.replace('### Specialized lenses', '~~~~~\nembedded zero indent\n ~~~~~ \nembedded one indent\n  ~~~~~\t\nembedded two indent\n   ~~~~~   \nembedded three indent\n\n### Specialized lenses');
}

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
