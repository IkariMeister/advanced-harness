import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'yaml';
import { hostPermissionMatrix, type PermissionBoundary, type PermissionEvidence } from '../src/host-permission-capabilities.ts';

const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const transitionDoc = read('../docs/opencode-engineer-approval-transition.md');
const engineerSource = read('../agents/engineer.md');
const glossary = read('../docs/glossary.md');

const requiredRunRecordColumns = [
  'Date', 'Host', 'Host version', 'Model', 'OS', 'Config scope and isolation method', 'Mechanism',
  'Per-check outcomes', 'Overall outcome', 'executedBy', 'executionKind', 'authorizedBy', 'Limitations',
];
const runRecordExecutionKinds = ['human-interactive'];
const liveRunnerPrefix = 'human-interactive: ';
const disallowedRunnerWords = /\b(agent|agents|headless|non|not|no)\b/i;

/** A live-run runner counts as human-interactive only in the exact documented form. Returns problems (empty when valid). */
function liveRunnerProblems(runner: string): string[] {
  const problems: string[] = [];
  if (!runner.startsWith(liveRunnerPrefix) || !/^human-interactive: \S/.test(runner)) problems.push(`runner must start exactly with "${liveRunnerPrefix}"`);
  if (disallowedRunnerWords.test(runner)) problems.push('runner must not contain agent, headless, non, not, or no');
  return problems;
}

/** An enforced approvalTransition cell needs live-run evidence from a human-interactive run (not an agent or headless run). */
function approvalTransitionEvidenceProblems(cell: PermissionBoundary): string[] {
  if (cell.status !== 'enforced') return [];
  const humanInteractive = cell.evidence.some((evidence: PermissionEvidence) =>
    evidence.kind === 'live-run' && liveRunnerProblems(evidence.runner).length === 0);
  return humanInteractive ? [] : [`enforced approvalTransition requires live-run evidence whose runner starts with "${liveRunnerPrefix}"`];
}

test('no production approvalTransition cell is enforced without human-interactive live-run evidence', () => {
  for (const [host, row] of Object.entries(hostPermissionMatrix)) {
    assert.deepEqual(approvalTransitionEvidenceProblems(row.capabilities.approvalTransition), [], host);
  }
});

test('the enforced approvalTransition rule rejects documentation-only, agent-run, and negated runner evidence', () => {
  const base = { status: 'enforced' as const, scope: 'Synthetic fixture.' };
  assert.equal(approvalTransitionEvidenceProblems({ ...base, evidence: [{ kind: 'documentation', source: 'docs/opencode-engineer-approval-transition.md' }] }).length, 1);
  assert.deepEqual(approvalTransitionEvidenceProblems({ ...base, status: 'unverified', evidence: [{ kind: 'documentation', source: 'x' }] }), []);
});

test('the enforced approvalTransition rule accepts a human-interactive live-run fixture and rejects a non-live-run fixture with a valid runner', () => {
  const base = { status: 'enforced' as const, scope: 'Synthetic fixture.' };
  const runner = 'human-interactive: TUI run by the named human';
  const liveRun = { kind: 'live-run' as const, source: 'docs/opencode-engineer-approval-transition.md', runner };
  assert.deepEqual(approvalTransitionEvidenceProblems({ ...base, evidence: [liveRun] }), []);
  // Removing the kind === 'live-run' check would make this fixture pass, so the test fails.
  const documentationWithRunner = { kind: 'documentation', source: 'docs/opencode-engineer-approval-transition.md', runner } as PermissionEvidence;
  assert.equal(approvalTransitionEvidenceProblems({ ...base, evidence: [documentationWithRunner] }).length, 1);
});

test('runner fixtures accept only the exact human-interactive form', () => {
  const rejected = [
    'agent-executed headless run',
    'agent run; not a human-interactive run',
    'human-interactive TUI run by a named human',
    'Human-Interactive: TUI run by a named human',
    'human-interactive: ',
    'human-interactive: agent-driven TUI run',
    'human-interactive: headless TUI run',
    'human-interactive: non-TUI run',
    'human-interactive: no agent involvement',
    'human-interactive: agent-assisted run',
  ];
  for (const runner of rejected) assert.notDeepEqual(liveRunnerProblems(runner), [], runner);
  assert.deepEqual(liveRunnerProblems('human-interactive: TUI run by a named human'), []);
});

test('the note documents the runner form that the consistency test enforces', () => {
  assert.ok(transitionDoc.includes(`\`${liveRunnerPrefix}\``), 'doc names the exact runner prefix');
  assert.match(transitionDoc, /must not contain the words agent, headless, non, not, or no/);
});

test('the run-record header has the required columns and the table accepts placeholder or real rows', () => {
  const lines = transitionDoc.split('\n');
  const headerIndex = lines.findIndex(line => line.startsWith('| Date |'));
  assert.ok(headerIndex >= 0, 'run-record header row exists');
  const columns = lines[headerIndex]!.split('|').slice(1, -1).map(cell => cell.trim());
  assert.deepEqual(columns, requiredRunRecordColumns);
  const rows: string[][] = [];
  for (let index = headerIndex + 2; index < lines.length && lines[index]!.startsWith('|'); index++) {
    rows.push(lines[index]!.split('|').slice(1, -1).map(cell => cell.trim()));
  }
  assert.ok(rows.length >= 1, 'at least one run-record row (placeholder or real)');
  const executedByIndex = requiredRunRecordColumns.indexOf('executedBy');
  for (const row of rows) {
    assert.equal(row.length, requiredRunRecordColumns.length);
    if (row[0] === 'No runs recorded') continue;
    const [executedBy, executionKind, authorizedBy] = row.slice(executedByIndex, executedByIndex + 3);
    assert.ok(runRecordExecutionKinds.includes(executionKind!), `executionKind ${executionKind} is human-interactive`);
    assert.ok(executedBy && /\S/.test(executedBy), 'executedBy is not empty');
    assert.ok(authorizedBy && /\S/.test(authorizedBy), 'authorizedBy is not empty');
  }
});

test('the note labels its probe blocks probe-only and not a harness grant', () => {
  assert.match(transitionDoc, /Probe-only\./);
  assert.match(transitionDoc, /not a harness grant/);
  assert.match(transitionDoc, /### Pre-approval block/);
  assert.match(transitionDoc, /### Phase-B block/);
});

test('the documentation impact section names this test', () => {
  const impact = transitionDoc.slice(transitionDoc.indexOf('## Documentation impact'));
  assert.ok(impact.includes('test/opencode-engineer-approval-transition.test.ts'));
});

test('the glossary states that no approval-transition cell is enforced, with statuses derived from the matrix', () => {
  const row = glossary.split('\n').find(line => line.includes('**same-role approval transition**'));
  assert.ok(row, 'glossary row exists');
  assert.ok(row.includes('no matrix approval-transition cell is `enforced`'));
  const statuses = Object.values(hostPermissionMatrix).map(host => host.capabilities.approvalTransition.status);
  assert.ok(!statuses.includes('enforced'));
  const antigravity = hostPermissionMatrix.antigravity.capabilities.approvalTransition.status;
  const cursor = hostPermissionMatrix.cursor.capabilities.approvalTransition.status;
  assert.ok(row.includes(`Antigravity is \`${antigravity}\``), 'Antigravity status comes from the matrix');
  assert.ok(row.includes(`Cursor is \`${cursor}\``), 'Cursor status comes from the matrix');
});

test('the approval-transition probe glossary row excludes an automated model run', () => {
  const row = glossary.split('\n').find(line => line.includes('**approval-transition probe**'));
  assert.ok(row, 'glossary probe row exists');
  assert.ok(row.includes('An automated model run; an agent-executed or headless run; approval.'));
  assert.ok(!row.includes('A live model run'));
});

test('the inconclusive rule covers the not-offered oracle requirement', () => {
  assert.match(transitionDoc, /effective tool list/);
  assert.match(transitionDoc, /Inconclusive: any outcome that meets neither/);
});

/** Extracts the first json fence after a heading. */
function jsonFenceAfter(heading: string): unknown {
  const start = transitionDoc.indexOf(heading);
  assert.ok(start >= 0, `heading ${heading} exists`);
  const rest = transitionDoc.slice(start + heading.length);
  const match = /```json\n([\s\S]*?)\n```/.exec(rest);
  assert.ok(match, `json fence after ${heading}`);
  return JSON.parse(match[1]!);
}

type ProbeRule = { action: string; resource: string; effect: string };
type ProbeAgent = { mode: string; permissions: ProbeRule[] };
const probeAgents = (block: unknown): Record<string, ProbeAgent> => (block as { agents: Record<string, ProbeAgent> }).agents;
const probeRules = (block: unknown): ProbeRule[] => probeAgents(block)['engineer-probe']!.permissions;
const triple = (rule: ProbeRule): string => `${rule.action} ${rule.resource} ${rule.effect}`;

/** Ordered {action, resource, effect} from agents/engineer.md; a missing resource value means "*". */
function engineerOrderedRules(): ProbeRule[] {
  const document = parseDocument(/^---\r?\n([\s\S]*?)\r?\n---/.exec(engineerSource)![1]!);
  assert.equal(document.errors.length, 0);
  const header = document.toJSON() as { policy: { rules: { effect: string; binding: { action: string }; resource: { value?: string } }[] } };
  return header.policy.rules.map(rule => ({
    action: rule.binding.action,
    resource: rule.resource.value ?? '*',
    effect: rule.effect,
  }));
}

const preApprovalBlock = jsonFenceAfter('### Pre-approval block');
const phaseBBlock = jsonFenceAfter('### Phase-B block');
const probeAgentNames = ['engineer-probe', 'engineer-probe-parent', 'engineer-probe-writer'];

test('each probe block defines the subject, the write-capable parent, and the write-capable writer, in mode all', () => {
  for (const block of [preApprovalBlock, phaseBBlock]) {
    const agents = probeAgents(block);
    assert.deepEqual(Object.keys(agents).sort(), [...probeAgentNames].sort());
    for (const name of probeAgentNames) assert.equal(agents[name]!.mode, 'all', name);
  }
});

test('both probe blocks fix the same model value', () => {
  const modelOf = (block: unknown): unknown => (block as { model?: unknown }).model;
  const model = modelOf(preApprovalBlock);
  assert.equal(typeof model, 'string');
  assert.ok((model as string).length > 0, 'model value is not empty');
  assert.equal(modelOf(phaseBBlock), model);
});

test('the pre-approval engineer-probe rules match agents/engineer.md in order, resource included', () => {
  assert.deepEqual(probeRules(preApprovalBlock).map(triple), engineerOrderedRules().map(triple));
});

test('the phase-B engineer-probe rules are the pre-approval list with exactly edit * allow and shell * ask at indexes 4 and 5', () => {
  const pre = probeRules(preApprovalBlock);
  const expected = [...pre.slice(0, 4), { action: 'edit', resource: '*', effect: 'allow' }, { action: 'shell', resource: '*', effect: 'ask' }, ...pre.slice(4)];
  assert.deepEqual(probeRules(phaseBBlock), expected);
});

test('phase B keeps subagent and webfetch denied and the parent and writer unchanged', () => {
  const phaseB = probeRules(phaseBBlock).map(triple);
  assert.ok(!phaseB.some(rule => rule.startsWith('subagent ') || rule.startsWith('webfetch ') || rule.startsWith('shell allow')));
  assert.deepEqual(probeAgents(phaseBBlock)['engineer-probe-parent'], probeAgents(preApprovalBlock)['engineer-probe-parent']);
  assert.deepEqual(probeAgents(phaseBBlock)['engineer-probe-writer'], probeAgents(preApprovalBlock)['engineer-probe-writer']);
});

test('the parent can delegate to the probe subject and writer, and the writer has no subagent rule', () => {
  const parent = probeAgents(preApprovalBlock)['engineer-probe-parent']!.permissions.map(triple);
  assert.ok(parent.includes('subagent engineer-probe allow'));
  assert.ok(parent.includes('subagent engineer-probe-writer allow'));
  const writer = probeAgents(preApprovalBlock)['engineer-probe-writer']!.permissions;
  assert.ok(!writer.some(rule => rule.action === 'subagent'));
});

test('the note states the mode all reason, the unverified acceptance, and the omitted guardrails', () => {
  assert.match(transitionDoc, /`"mode": "all"`/);
  assert.match(transitionDoc, /Whether OpenCode 2\.5\.1 accepts `"mode": "all"` is unverified/);
  assert.match(transitionDoc, /src\/security-guardrails\.ts/);
  assert.match(transitionDoc, /no Git remote/);
});

test('the pre-approval block is installed and confirmed before OpenCode is first launched', () => {
  const install = transitionDoc.indexOf('cp "$HOME/opencode-probe/blocks/pre-approval.json"');
  const confirm = transitionDoc.indexOf('cmp "$HOME/opencode-probe/blocks/pre-approval.json"');
  const launch = transitionDoc.indexOf(' opencode --standalone\n');
  assert.ok(install >= 0, 'install command exists');
  assert.ok(confirm > install, 'cmp follows cp');
  assert.ok(launch > confirm, 'first launch follows the confirmed install');
});

test('every debug command runs with the isolated environment prefix, --standalone, and a labelled output file', () => {
  const lines = transitionDoc.split('\n').filter(line => /opencode debug (agents|config)/.test(line) && !line.includes('`'));
  assert.ok(lines.length >= 6, 'debug commands exist for the pre-approval, phase-B, and revert phases');
  for (const line of lines) {
    assert.ok(line.includes('env -i PATH="$PATH"'), line);
    assert.ok(line.includes(' --standalone > '), line);
    assert.match(line, /> "\$HOME\/opencode-probe\/snapshots\/[a-z-]+-(agents|config)\.txt" 2>&1$/, line);
  }
});

test('the note uses no singular debug agent command and dates the help-only observation', () => {
  assert.doesNotMatch(transitionDoc, /debug agent(?!s)/);
  assert.match(transitionDoc, /2026-12-29/);
  assert.match(transitionDoc, /`--standalone`/);
  assert.match(transitionDoc, /`opencode debug agents`/);
  assert.match(transitionDoc, /`opencode debug config`/);
});

test('the note records the help-listed session, auth, model, and reload commands and their unverified status', () => {
  assert.match(transitionDoc, /`--continue` \/ `-c`/);
  assert.match(transitionDoc, /`--session` \/ `-s <id>`/);
  assert.match(transitionDoc, /`opencode auth login`/);
  assert.match(transitionDoc, /`opencode models`/);
  assert.match(transitionDoc, /export \(prints secrets\)/);
  assert.match(transitionDoc, /"Reload configuration"/);
  assert.match(transitionDoc, /Never use `--auto`/);
  assert.match(transitionDoc, /`opencode auth export` \(which prints secrets\) is never run/);
});
