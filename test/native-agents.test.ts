import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadNativeDefinitions } from '../src/native-installer.ts';
import { loadProcedureSkill } from '../src/procedure-skills.ts';
import type { PermissionRule } from '../src/permission-reconciliation.ts';

const roles = ['lead', 'operator', 'external', 'researcher', 'planner', 'implementer', 'reviewer', 'qa'] as const;
const expectedAssignments = {
  lead: { model: 'openai/gpt-6-astra', reasoning: 'medium' },
  operator: { model: 'openai/gpt-5.3-codex-spark', reasoning: 'low' },
  external: { model: 'openai/gpt-5.3-codex-spark', reasoning: 'low' },
  researcher: { model: 'openai/gpt-6-luna', reasoning: 'medium' },
  planner: { model: 'openai/gpt-6.1-sol', reasoning: 'medium' },
  implementer: { model: 'openai/gpt-6-luna', reasoning: 'low' },
  reviewer: { model: 'openai/gpt-6.1-sol', reasoning: 'low' },
  qa: { model: 'openai/gpt-6-luna', reasoning: 'low' },
} as const;
const template = (role: typeof roles[number]) => readFileSync(new URL(`../agents/${role}.md`, import.meta.url), 'utf8');
const definitions = loadNativeDefinitions(fileURLToPath(new URL('../agents/', import.meta.url)));
const permissionRules = (role: typeof roles[number]) => definitions[role].permissions as PermissionRule[];
const hasRule = (role: typeof roles[number], action: string, resource: string, effect: PermissionRule['effect']) => permissionRules(role).some(rule => rule.action === action && rule.resource === resource && rule.effect === effect);
const globMatch = (pattern: string, value: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 's').test(value);
const effectiveShellEffect = (role: typeof roles[number], command: string) => permissionRules(role)
  .filter(rule => rule.action === 'shell' && globMatch(rule.resource, command)).at(-1)?.effect;

test('native roles preserve fixed model variants and deny before native exceptions', () => {
  for (const role of roles) {
    const text = template(role);
    const assigned = expectedAssignments[role];
    assert.ok(text.includes(`model: ${assigned.model}#${assigned.reasoning}\n`), role);
    assert.ok(text.includes(`mode: ${role === 'lead' ? 'primary' : 'subagent'}\n`), role);
    assert.deepEqual(permissionRules(role)[0], { action: '*', resource: '*', effect: role === 'external' ? 'ask' : 'deny' });
    assert.ok(!text.includes('harness_status') && !text.includes('harness_action'), role);
    assert.ok(hasRule(role, 'read', '*', 'allow'), role);
  }
});

test('native Lead delegates only to named roles and owns conversational approvals', () => {
  const text = template('lead');
  assert.deepEqual(permissionRules('lead').filter(rule => rule.action === 'subagent' && rule.effect === 'allow').map(rule => rule.resource), roles.filter(role => role !== 'lead'));
  assert.match(text, /WAIT for explicit human approval/);
  assert.match(text, /final approval before pushing\/opening a PR/);
  assert.match(text, /missing, ask again/);
  assert.match(text, /Evidence capture\/publication is optional/);
  assert.ok(!permissionRules('lead').some(rule => ['shell', 'edit', 'execute', 'webfetch', 'websearch'].includes(rule.action)));
  for (const role of roles.filter(role => role !== 'lead')) assert.ok(!permissionRules(role).some(rule => rule.action === 'subagent' && rule.effect !== 'deny'), role);
});

test('native operational roles expose shell and keep edit defaults role-scoped', () => {
  for (const role of ['operator', 'external', 'implementer', 'reviewer', 'qa'] as const) {
    assert.ok(hasRule(role, 'shell', '*', 'ask'), role);
  }
  for (const role of ['researcher', 'planner'] as const) {
    assert.ok(!permissionRules(role).some(rule => ['shell', 'edit'].includes(rule.action)), role);
  }
  assert.ok(hasRule('implementer', 'edit', '*', 'allow'));
  assert.ok(hasRule('operator', 'edit', '*', 'ask'));
  assert.ok(hasRule('operator', 'shell', 'npm run harness:preflight -- *', 'allow'));
  const safe = 'npm run harness:preflight -- --worktree task --base main --task 186 --json';
  assert.equal(effectiveShellEffect('operator', safe), 'allow');
  assert.equal(effectiveShellEffect('operator', 'npm test'), 'ask');
  assert.equal(effectiveShellEffect('operator', 'npm run typecheck'), 'ask');
  assert.equal(effectiveShellEffect('operator', 'git push origin issue/186'), 'deny');
  for (const [operator, separator] of [['&', ' & '], ['&', '&'], ['&&', ' && '], ['&&', '&&'], [';', ' ; '], [';', ';'], ['|', ' | '], ['|', '|'], ['||', ' || '], ['||', '||'], ['`', '`id`'], ['$', '${HOME}'], ['$', '$(echo x)'], ['$', '"$quoted-path"'], ['>', '>out'], ['<', '<in'], ['>', '>>out'], ['<', '<(echo)'], ['LF', '\n'], ['CR', '\r'], ['CRLF', '\r\n']]) {
    const command = `npm run harness:preflight -- --worktree task ${separator}git push origin issue/186`;
    assert.equal(effectiveShellEffect('operator', command), 'ask', `${operator}: ${command}`);
  }
  for (const benign of [
    'npm run harness:preflight -- --worktree "folder with spaces" --base main --json',
    "npm run harness:preflight -- --worktree 'folder with spaces' --json",
    'npm run harness:preflight -- --json --worktree task --base main',
    'npm run harness:preflight -- --worktree task --base main --json --allow-note "no findings"'
  ]) assert.equal(effectiveShellEffect('operator', benign), 'allow', benign);
  assert.ok(!permissionRules('operator').some(rule => rule.action === 'shell' && rule.effect === 'allow' && globMatch(rule.resource, 'npm run typecheck')),
    'a broad npm allow must not be introduced');
  assert.ok(hasRule('operator', 'shell', '*', 'ask'));
  for (const command of ['npm test', 'npm run typecheck', 'git push', 'git pull', 'git clone']) {
    assert.ok(!permissionRules('operator').some(rule => rule.action === 'shell' && rule.effect === 'allow' && rule.resource === command), command);
  }
  for (const role of ['reviewer', 'qa'] as const) assert.ok(!permissionRules(role).some(rule => rule.action === 'edit'), role);
  assert.ok(hasRule('external', 'edit', '*', 'deny'));
  assert.ok(!permissionRules('external').some(rule => rule.action === 'edit' && rule.effect !== 'deny'), 'no later rule may re-allow edit for external');
  const figmaRule = permissionRules('external').findLast(rule => globMatch(rule.action, 'figma-dev-mode-mcp-server_get_code'));
  assert.equal(figmaRule?.effect, 'ask', 'hyphenated figma-dev-mode-mcp-server tool resolves to ask via * ask catch-all / figma*');
  const unlistedMcp = permissionRules('external').findLast(rule => globMatch(rule.action, 'firebase-mcp-server_x'));
  assert.equal(unlistedMcp?.effect, 'ask', 'unlisted MCP server resolves to ask via * ask catch-all');
});

test('External source permission exceptions are narrowly scoped and merge stays denied', () => {
  assert.ok(hasRule('external', 'shell', '*', 'ask'));
  assert.ok(hasRule('external', 'shell', 'git push', 'allow'));
  assert.ok(hasRule('external', 'shell', 'git push *', 'allow'));
  for (const executable of ['gh', 'gh.exe']) {
    for (const command of ['pr view', 'pr create', 'pr edit', 'pr comment', 'pr review', 'issue create', 'issue edit', 'issue comment', 'workflow run', 'run rerun', 'run cancel']) {
      assert.ok(hasRule('external', 'shell', `${executable} ${command}`, 'allow'));
      assert.ok(hasRule('external', 'shell', `${executable} ${command} *`, 'allow'));
    }
    assert.ok(hasRule('external', 'shell', `${executable} pr merge`, 'deny'));
    assert.ok(hasRule('external', 'shell', `${executable} pr merge *`, 'deny'));
    assert.ok(!permissionRules('external').some(rule => rule.action === 'shell' && rule.resource === `${executable} *` && rule.effect === 'allow'));
  }
  assert.ok(hasRule('external', 'execute', '*', 'allow'));
});

test('Lead and External require evidence for missing native tools without broadening access', () => {
  for (const role of ['lead', 'external'] as const) {
    const text = definitions[role].system.replace(/\s+/g, ' ');
    assert.match(text, /Native shell[\s\S]*separate from the[\s\S]*Code Mode catalog/, role);
    assert.match(text, /empty catalog search[\s\S]*does not prove shell is unavailable/, role);
    assert.match(text, /actual authorized invocation\/error[\s\S]*or captured offered-tool evidence/, role);
    assert.match(text, /availability as[\s\S]*unverified/, role);
    assert.match(text, /separately approved read-only/, role);
    assert.match(text, /ASK prompts intact/, role);
    assert.match(text, /broaden[\s\S]*permissions/, role);
    assert.match(text, /restart the service/, role);
    assert.match(text, /probes automatically/, role);
  }
  assert.match(definitions.lead.system, /child's self-report is not tool-exposure evidence/);
  assert.match(definitions.external.system, /tools actually exposed within approved scope/);
  assert.match(definitions.external.system, /diagnostic approval does not authorize publishing/);
  assert.ok(hasRule('external', 'shell', '*', 'ask'));
  assert.ok(!permissionRules('lead').some(rule => ['shell', 'execute'].includes(rule.action)));
});

test('native MCP and web permissions belong only to External and do not imply connections', () => {
  for (const role of roles) {
    const externalLines = permissionRules(role).filter(rule => ['execute', 'webfetch', 'websearch'].includes(rule.action) || /^(jira|github|figma|stitch)\*$/.test(rule.action));
    assert.equal(externalLines.length, role === 'external' ? 7 : 0, role);
  }
});

test('Lead, External, and product docs honor optional services without design fallback', () => {
  const definitions = loadNativeDefinitions(fileURLToPath(new URL('../agents/', import.meta.url)));
  for (const role of ['lead', 'external'] as const) {
    const text = definitions[role].system.replace(/\s+/g, ' ');
    assert.match(text, /GitHub, Jira, and design are individually optional|Respect none/, role);
    assert.match(text, /project\/task acceptance criteria/, role);
    assert.match(text, /Use only the explicitly selected design source; never silently substitute/, role);
    assert.doesNotMatch(text, /Figma first|Prefer Figma|otherwise Stitch|otherwise Jira/, role);
  }
  assert.match(definitions.external.system.replace(/\s+/g, ' '), /only when Jira is selected and the human has approved the state mapping and update scope/);
  assert.match(definitions.external.system, /repos\/\{owner\}\/\{repo\}\/pulls\/\{pull_number\}\/reviews/);
  assert.match(definitions.external.system, /repos\/\{owner\}\/\{repo\}\/pulls\/\{pull_number\}\/comments/);
  assert.match(definitions.external.system, /-F line=<number>/);
  assert.match(definitions.external.system, /"line":<number>/);
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /Jira\/design access is not a general setup prerequisite/);
  assert.match(readme, /project\/task acceptance criteria/);
  assert.match(readme, /are implemented locally with automated tests/);
  assert.doesNotMatch(readme, /Jira remains the source of acceptance criteria|Model access validation, project setup, integrations, and a real Android pilot remain to be delivered/);
});

test('native implementation and verification templates require human scope and treat evidence as optional', () => {
  assert.match(template('implementer'), /If Lead has not/);
  assert.match(template('implementer'), /without\nchanging files/);
  assert.match(template('planner'), /waits for explicit\nhuman approval/);
  for (const role of ['implementer', 'reviewer', 'qa', 'external'] as const) assert.match(template(role), /optional unless/, role);
  for (const role of ['operator', 'implementer', 'reviewer', 'qa'] as const) assert.ok(hasRule(role, 'shell', 'gh *', 'deny'), role);
});

test('QA keeps Git with Operator: Git/GitHub shell is denied and Lead supplies the Git context', () => {
  for (const resource of ['git *', 'gh *']) assert.ok(hasRule('qa', 'shell', resource, 'deny'), resource);
  assert.ok(hasRule('qa', 'shell', '*', 'ask'));
  const qa = template('qa').replace(/\s+/g, ' ');
  assert.match(qa, /shell commands that run `git` or `gh` are denied for QA, including read-only ones/);
  assert.match(qa, /any compound command that contains one/);
  assert.match(qa, /ask Lead to get it from Operator/);
  assert.match(qa, /Do not retry a denied command in another form/);
  assert.match(template('lead').replace(/\s+/g, ' '), /When delegating to Reviewer or QA, include the local Git context Operator reported/);
});

test('Operator owns narrow preflight handoff while Reviewer and QA consume evidence without Git wrapper execution', () => {
  const operator = template('operator').replace(/\s+/g, ' ');
  const reviewer = template('reviewer').replace(/\s+/g, ' ');
  const qa = template('qa').replace(/\s+/g, ' ');
  assert.match(operator, /\{\{harness-preflight\}\} --worktree <path> --base <confirmed-base> --task <key> --json/);
  assert.match(definitions.operator.system, /`npm run harness:preflight -- --worktree <path> --base <confirmed-base> --task <key> --json` from the confirmed harness checkout/, 'default Operator prompt names the confirmed harness checkout (R2-03)');
  assert.match(operator, /\{\{harness-preflight-location\}\}/);
  assert.match(operator, /\{\{harness-preflight\}\} --version/);
  assert.match(operator, /https:\/\/github\.com\/IkariMeister\/advanced-harness\/blob\/main\/docs\/preflight\.md#operator-evidence-handoff/);
  assert.match(operator, /authoritative instructions are \{\{harness-preflight-guide\}\}/);
  assert.match(operator, /If that guide or the runtime version cannot be confirmed, report this to Lead and stop/);
  assert.match(operator, /If shell is not offered, the command is denied, or its permission prompt is declined/);
  assert.match(operator, /human may run this exact command and supply an attributed result/);
  assert.match(operator, /`--version` output \(when using an installed runtime\), worktree, branch, HEAD, and working-change state/);
  assert.match(operator, /ordered literal-pattern ASK guards cover identified command separators, substitutions, control characters, and redirections/i);
  assert.match(operator, /quoted literal characters and are not a shell parser or sandbox/);
  assert.match(operator, /on Claude Code, the installed command runs at Claude Code's default Bash prompt/i);
  assert.match(operator, /on Codex, Operator runs with `danger-full-access` and no preflight-specific guard/i);
  assert.match(operator, /on Antigravity, the `PreToolUse` hook guards destructive Git and `gh pr merge`/i);
  for (const role of [reviewer, qa]) {
    assert.match(role, /https:\/\/github\.com\/IkariMeister\/advanced-harness\/blob\/main\/docs\/preflight\.md#operator-evidence-handoff/);
    assert.match(role, /authoritative instructions are \{\{harness-preflight-guide\}\}\{\{harness-preflight-version-note\}\}/);
    assert.match(role, /If the version, receipt, or guide cannot be confirmed, ask Lead and stop; do not fetch another version/);
    assert.match(role, /Operator'?s? exact command|Consume the exact Operator command/i);
    assert.match(role, /do not (?:run|execute) `--version`, the Git-backed wrapper/i);
  }
  for (const role of ['lead', 'reviewer', 'qa', 'external'] as const) {
    assert.doesNotMatch(definitions[role].system, /no harness checkout required/);
    assert.doesNotMatch(definitions[role].system, /runtime\.json/);
  }
  const guide = readFileSync(new URL('../docs/preflight.md', import.meta.url), 'utf8');
  assert.equal((guide.match(/^## Publication handoff and manual smoke$/gm) ?? []).length, 1);
  assert.match(guide, /exit 2 takes precedence over exit 1/i);
  assert.match(guide, /The JSON `approved` field is an automated verdict only/);
  assert.match(guide, /a scoped exception must be an explicit human\s+message in the conversation/);
  assert.match(guide, /expected prior remote head/);
  assert.match(guide, /remote head equals the approved handoff HEAD/);
  assert.match(guide, /authorized disposable\s+local Git fixture/);
  assert.match(guide, /interactive TTY/);
  assert.match(guide, /pagination for the thread[\s\S]*each nested reply collection[\s\S]*verbatim text[\s\S]*metadata/i);
  assert.match(guide, /no worktree\/application files,\s+backups, commits, or service\/remote writes/);
  assert.match(guide, /only that\s+corresponding fix.*publication remains paused/s);
  assert.match(guide, /no role\/tool bypass/);
  assert.match(guide, /legitimate unpublished difference alone must not be misclassified as stale/s);
  assert.match(guide, /never hand\s+off missing, malformed, inconsistent, stale, blocked, or inconclusive evidence/);
});

test('Lead and External distinguish automated evidence from authorization and verify remote handoff state', () => {
  const lead = template('lead').replace(/\s+/g, ' ');
  const external = template('external').replace(/\s+/g, ' ');
  assert.match(lead, /require the Operator handoff described in \{\{harness-preflight-guide\}\}\{\{harness-preflight-version-note\}\}/);
  assert.match(lead, /https:\/\/github\.com\/IkariMeister\/advanced-harness\/blob\/main\/docs\/preflight\.md#operator-evidence-handoff/);
  assert.match(lead, /If the version, receipt, or guide cannot be confirmed, stop and ask rather than fetching/);
  assert.match(lead, /A human exception is an explicit conversational message quoted with current evidence identity and waived checks/);
  assert.match(external, /Before publishing, use \{\{harness-preflight-guide\}\}\{\{harness-preflight-version-note\}\}/);
  assert.match(external, /https:\/\/github\.com\/IkariMeister\/advanced-harness\/blob\/main\/docs\/preflight\.md#publication-handoff-and-manual-smoke/);
  assert.match(external, /compare expected prior remote branch\/PR head with authoritative remote state/);
  assert.match(external, /do not treat legitimate newer unpublished local HEAD as stale solely because it differs from prior remote HEAD/);
  assert.match(external, /After push, verify remote HEAD equals approved handoff HEAD/);
  assert.match(external, /Inspect uncertain writes read-only; never retry automatically/);
  assert.match(external, /Final human publication approval remains separate/);
});

test('all native roles distinguish offered tools, configured policy, invocation, and ownership', () => {
  const docs = readFileSync(new URL('../docs/opencode-native-workflow.md', import.meta.url), 'utf8');
  const guide = readFileSync(new URL('../agents/README.md', import.meta.url), 'utf8');
  for (const role of roles) {
    const text = template(role).replace(/\s+/g, ' ');
    assert.match(text, /Capability reporting/, role);
    assert.match(text, /offered/, role);
    assert.match(text, /permissions?/, role);
    assert.match(text, /invocation|invoked|outcomes|results|result/, role);
    assert.match(text, /ownership|owns|owner/, role);
  }
  assert.match(docs, /tools actually offered\/visible/);
  assert.match(docs, /configured allow\/ask\/deny policy/);
  assert.match(docs, /observed invocation and its result/);
  assert.match(docs, /task ownership/);
  assert.match(guide, /Direct MCP tools and nested Code Mode actions/);
});

test('tool guidance distinguishes native shell, direct MCP, nested actions, and escalation', () => {
  const workflow = readFileSync(new URL('../docs/opencode-native-workflow.md', import.meta.url), 'utf8');
  const troubleshooting = readFileSync(new URL('../docs/tool-troubleshooting.md', import.meta.url), 'utf8');
  const configuration = readFileSync(new URL('../docs/configuration.md', import.meta.url), 'utf8');
  for (const text of [workflow, troubleshooting, configuration].map(value => value.replace(/\s+/g, ' '))) {
    assert.match(text, /native[^.]{0,80}(?:separate|separately)[^.]{0,100}(?:Code Mode|catalog)/i);
    assert.match(text, /Direct MCP[^.]*nested Code Mode/i);
    assert.match(text, /unverified/);
    assert.match(text, /permission[^\n]*(?:plan approval|plan)/i);
  }
  assert.match(troubleshooting, /Operator handles local Git/);
  assert.match(troubleshooting, /External handles/);
  assert.match(troubleshooting, /Do not grant permissions,?\s*switch roles\/models, retry, or restart/);
});

test('permission documentation separates narrow External ALLOW from conversational authorization', () => {
  const workflow = readFileSync(new URL('../docs/opencode-native-workflow.md', import.meta.url), 'utf8');
  const configuration = readFileSync(new URL('../docs/configuration.md', import.meta.url), 'utf8');
  const external = template('external');
  for (const text of [workflow, configuration, external].map(value => value.replace(/\s+/g, ' '))) {
    assert.match(text, /git push/);
    assert.match(text, /workflow run/);
    assert.match(text, /run rerun\/cancel/);
    assert.match(text, /pr merge/);
    assert.match(text, /explicit human request/);
    assert.match(text, /not a sandbox|not.*approval gate|does not authorize|do not authorize/);
  }
  assert.match(workflow, /other shell\/gh operations remain ASK/);
  assert.match(configuration, /MCP tool mappings stay ASK|preserves ASK for unresolved MCP tool mappings/);
});

test('BH-010: native agent templates enforce non-destructive resume and unconfirmed approval reporting', () => {
  const lead = template('lead');
  const operator = template('operator');
  const external = template('external');
  const implementer = template('implementer');
  const reviewer = template('reviewer');
  const qa = template('qa');

  // Lead resume checklist, unconfirmed status, and non-inference
  const leadClean = lead.replace(/\s+/g, ' ');
  assert.match(leadClean, /On interruption, compaction, or lost context/);
  assert.match(leadClean, /preserve existing local and remote work untouched/);
  assert.match(leadClean, /resume checklist/);
  assert.match(leadClean, /unconfirmed/);
  assert.match(leadClean, /never infer plan, fix, publishing, or cleanup approval from existing diffs, commits, child reports, or dated notes/);
  assert.match(leadClean, /Wait for explicit human confirmation before resuming/);
  assert.match(leadClean, /return any material plan change to the human/);

  // Operator non-destructive read-only inspection and preservation
  const operatorClean = operator.replace(/\s+/g, ' ');
  assert.match(operatorClean, /On interruption or context loss/);
  assert.match(operatorClean, /preserve uncommitted and unpushed work untouched/);
  assert.match(operatorClean, /wait for Lead's human-confirmed resume/);

  // Implementer waiting for human re-confirmation on lost context
  const implementerClean = implementer.replace(/\s+/g, ' ');
  assert.match(implementerClean, /On interruption, lost context, or uncertain outcomes, preserve existing files untouched/);
  assert.match(implementerClean, /wait for explicit human re-confirmation/);
  assert.match(implementerClean, /Existing worktree changes never constitute plan approval/);

  // Reviewer and QA reporting observed vs unrun without claiming pass
  const reviewerClean = reviewer.replace(/\s+/g, ' ');
  assert.match(reviewerClean, /On interruption or uncertain check execution/);
  assert.match(reviewerClean, /do not infer a pass from partial runs/);
  assert.match(reviewerClean, /Wait for Lead's human-confirmed resume/);
  const qaClean = qa.replace(/\s+/g, ' ');
  assert.match(qaClean, /On interruption or uncertain verification execution/);
  assert.match(qaClean, /wait for Lead's human-confirmed resume/);
});

test('BH-010: native templates and docs enforce two-branch inspect-before-retry rule for uncertain mutations', () => {
  const lead = template('lead');
  const operator = template('operator');
  const external = template('external');
  const workflow = readFileSync(new URL('../docs/opencode-native-workflow.md', import.meta.url), 'utf8');
  const taskWorkflows = readFileSync(new URL('../docs/task-workflows.md', import.meta.url), 'utf8');
  const troubleshooting = readFileSync(new URL('../docs/tool-troubleshooting.md', import.meta.url), 'utf8');

  for (const raw of [lead, operator, external, workflow, taskWorkflows, troubleshooting]) {
    const text = raw.replace(/\s+/g, ' ');
    assert.match(text, /inspect.*read-only|read-only.*inspect/i);
    assert.match(text, /already completed|verified outcome|verified completion|verified result/i);
    assert.match(text, /without repeating/i);
    assert.match(text, /wait for (?:explicit )?human confirmation before (?:retrying|repairing)|wait for human confirmation before (?:retrying|repairing)|wait for (?:explicit )?human confirmation before retrying/i);
  }

  // Disclaims automatic recovery or workflow database
  for (const text of [lead, operator, workflow]) {
    assert.match(text, /workflow database|workflow engine/);
    assert.match(text, /automatic recovery/);
  }
});

test('BH-012: Lead and Operator enforce bootstrap rules, conflict precedence, and approved rule promotion', () => {
  const lead = template('lead').replace(/\s+/g, ' ');
  const operator = template('operator').replace(/\s+/g, ' ');

  // Conflict precedence
  assert.match(lead, /Precedence is Current Human Decision > AGENTS\.md > personal rules > MEMORY\.md/);
  assert.match(operator, /(?:Order of precedence|Precedence) is Current Human Decision > AGENTS\.md > personal rules > MEMORY\.md/);

  // Non-blocking bootstrap
  assert.match(lead, /Operator creates task worktrees without blocking on other existing worktrees unless target branch\/worktree collides/);
  assert.match(operator, /Other existing worktrees do not block bootstrap/);
  assert.doesNotMatch(operator, /untouched canonical changes do not block bootstrap/);
  assert.doesNotMatch(operator, /branch from the local base/);
  assert.match(operator, /stop and ask Lead only if settings are missing\/invalid, target branch\/worktree already exists, or creation fails/);

  // Serialized memory updates and rejection of secrets/logs
  assert.match(operator, /Write serialized updates using baseline verification/);
  assert.match(operator, /reject secrets or operational log dumps/);

  // Rule consolidation
  assert.match(lead, /Present candidate memory learnings for individual or batch disposition/);
  assert.match(lead, /Promoted rules require an explicit diff preview and human approval before publication, rejecting secrets or local operational paths and preserving embedded sections/);
  assert.match(operator, /Evaluate candidate learnings once for approved consolidation into AGENTS\.md/);
  assert.match(operator, /Never promote secrets or machine-local worktree paths/);
});

test('BH-035: Lead instructs bounded delegation trigger rules and 4-state human status reporting', () => {
  const lead = template('lead').replace(/\s+/g, ' ');

  // Inline-first execution for understood, low-risk edits/read inspection
  assert.match(lead, /Lead defaults to direct inline execution for understood, low-risk read-only context inspection and scoping/);
  assert.match(lead, /avoiding over-delegation to Researcher or Planner for trivial lookups/);

  // File count never decides delegation
  assert.match(lead, /File count never decides delegation: multi-file edits stay in a single cohesive unit if understood/);

  // Never split a single unit of behavior across separate code/test/doc subagents
  assert.match(lead, /Never split a single unit of behavior across disjoint code, test, and doc subagents/);
  assert.match(lead, /a delegated Implementer worker owns code, tests, and documentation together/);

  // Named reasons for optional delegation
  assert.match(lead, /Bounded delegation triggers apply to optional research and planning: delegate those steps only for named reasons \(context budget exceeded, disjoint parallel units, or high-risk changes requiring independent verification\) while preserving all mandatory role handoffs throughout the workflow sequence/);

  // Lead preserves strict tool policy (no edit/shell)
  assert.match(lead, /Lead retains no edit or shell tools; all source\/test edits belong strictly to Implementer/);
  assert.ok(!permissionRules('lead').some(rule => ['shell', 'edit', 'execute'].includes(rule.action)));

  // 4-state human status contract
  assert.match(lead, /Human status contract: standardize progress reporting around four explicit states:/);
  assert.match(lead, /- Working: changes or approved context steps are in progress\./);
  assert.match(lead, /- Checking: verification, build, lint, or tests are running\./);
  assert.match(lead, /- Ready: work is verified with evidence; ready for human review or PR publication\./);
  assert.match(lead, /- Needs your decision: paused only at mandatory human gates/);
});

test('BH-047: role contracts define ADR-001 documentation ownership and ADR-002 Reviewer evidence-only reporting without role/tool changes', () => {
  const planner = template('planner').replace(/\s+/g, ' ');
  const implementer = template('implementer').replace(/\s+/g, ' ');
  const reviewer = template('reviewer').replace(/\s+/g, ' ');
  const lead = template('lead').replace(/\s+/g, ' ');

  // Planner: authors/maintains ADRs and design rationale, identifies documentation impact and whether an ADR is needed
  assert.match(planner, /documentation impact \(affected documentation artifacts and whether an architectural change requires a new or updated ADR\)/);
  assert.match(planner, /Author and maintain architectural decision records \(ADRs\) and design rationale/);
  assert.match(planner, /an ADR remains Proposed until accepted/);

  // Implementer: updates implementation docs/examples/developer instructions, records assessment when uncertain, escalates ADR deviations
  assert.match(implementer, /affected implementation documentation \(examples, integration notes, and developer instructions\)/);
  assert.match(implementer, /Record an explicit documentation-impact assessment when impact is uncertain or when no documentation changes are needed/);
  assert.match(implementer, /Material approach\/scope changes or deviations from an approved ADR return to Lead for renewed approval before proceeding; never silently rewrite an approved ADR or decision/);

  // Reviewer: checks documentation accuracy, reports re-run vs judged from evidence only, asks Lead for re-runs when command execution is withheld, does not silently edit
  assert.match(reviewer, /Check documentation accuracy, completeness, and alignment with the implementation and approved ADRs\/decisions: verify commands, paths, examples, configuration names, links, and that claims have objective evidence/);
  assert.match(reviewer, /Report findings without silently editing the work under review/);
  assert.match(reviewer, /verification basis \(\*\*re-run\*\* versus \*\*judged from evidence only\*\*\)/);
  assert.match(reviewer, /verification status \(including whether verification was \*\*re-run\*\* or \*\*judged from evidence only\*\*\)/);
  assert.match(reviewer, /Where the host does not allow Reviewer to execute commands, judge recorded evidence \(commands, exit status, output, and artifacts\) and ask Lead for re-runs by an authorized command-running role/);
  assert.match(reviewer, /State for every check whether it was \*\*re-run\*\* by Reviewer or \*\*judged from evidence only\*\*/);

  // Lead: tracks documentation requirement, approval state, and Reviewer re-run/evidence-only reporting
  assert.match(lead, /Planner plan \(including documentation impact and any ADR draft\/update\)/);
  assert.match(lead, /Implementer code, tests, and implementation documentation \(with explicit documentation-impact assessment when uncertain\)/);
  assert.match(lead, /Reviewer configured checks, documentation review, and verification basis reporting \(re-run versus judged from evidence only, routing Reviewer re-run requests to an authorized command-running role when Reviewer lacks command execution\)/);
  assert.match(lead, /Track the documentation requirement and approval state throughout the conversation and resume checklist/);

  // No role added or removed; no tool or permission changes
  assert.deepEqual(Object.keys(definitions).sort(), [...roles].sort());
});

test('OpenCode skill.load allow rules match canonical procedure skills intendedRoles 1:1 without wildcards', () => {
  const skillsRoot = fileURLToPath(new URL('../skills/', import.meta.url));
  const skillDirs = readdirSync(skillsRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort();
  assert.ok(skillDirs.length > 0);
  const expectedByRole = Object.fromEntries(roles.map(role => [role, [] as string[]])) as Record<typeof roles[number], string[]>;
  for (const dir of skillDirs) {
    const skill = loadProcedureSkill(join(skillsRoot, dir));
    for (const role of skill.intendedRoles) expectedByRole[role].push(skill.name);
  }
  for (const role of roles) {
    const skillRules = permissionRules(role).filter(rule => rule.action === 'skill');
    assert.ok(!skillRules.some(rule => rule.resource === '*' && rule.effect === 'allow'), `${role} must not allow wildcard skill *`);
    assert.ok(skillRules.filter(rule => rule.resource !== '*').every(rule => rule.effect === 'allow'), `${role} skill rules must be allow`);
    assert.deepEqual(
      skillRules.filter(rule => rule.resource !== '*').map(rule => rule.resource),
      expectedByRole[role].slice().sort(),
      `${role} skill.load allow rules match sorted canonical intendedRoles`
    );
  }
});
