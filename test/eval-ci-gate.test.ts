import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  evaluateCiGate,
  GATE_EXIT_CODES,
  sanitizeFreeText,
  writeCiGateEvidenceBundle,
  type CandidateMetadata,
  type RunnerSummary,
} from '../src/eval-ci-gate.ts';
import type { EvalResult, ResultOutcome } from '../src/eval-contracts.ts';
import { loadRunRecord } from '../src/eval-run-record.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_PATH = resolve(REPO_ROOT, 'eval/baselines/eight-role-opencode-deterministic.json');
const SCENARIOS_DIR = resolve(REPO_ROOT, 'eval/corpus');

const DEFAULT_METADATA: CandidateMetadata = {
  commit: '1234567890abcdef1234567890abcdef12345678',
  harnessVersion: '0.5.0-dev',
  dirty: false,
  os: 'Ubuntu 24.04 (test)',
  executedBy: 'unit-test',
  ciRunRef: 'ci-run-42',
};

function createRunnerFixtureFromBaseline(
  tempRoot: string,
  options?: {
    overrideOutcomes?: Record<string, ResultOutcome>;
    overrideRepeat2Outcomes?: Record<string, ResultOutcome>;
    overrideReasons?: Record<string, string>;
    overrideVersions?: Record<string, string>;
    allSkipped?: boolean;
    openCode?: RunnerSummary['openCode'];
    enforcement?: 'netns' | 'none';
    repeat?: number;
    repeatable?: boolean;
    executed?: number;
    omitRepeat2For?: string;
    includeDifferenceValues?: boolean;
  },
): string {
  const baseline = loadRunRecord(BASELINE_PATH);
  const runId = 'run-20261212180000-abcdef';
  const runDir = join(tempRoot, runId);
  mkdirSync(runDir, { recursive: true });
  const repeatCount = options?.repeat ?? 2;

  const scenarios: RunnerSummary['scenarios'] = [];
  let executed = 0;

  for (const baseResult of baseline.results) {
    const override = options?.allSkipped
      ? 'skipped'
      : options?.overrideOutcomes?.[baseResult.scenarioId];
    const outcome: ResultOutcome = override ?? baseResult.outcome;
    const repeat2Outcome: ResultOutcome =
      options?.overrideRepeat2Outcomes?.[baseResult.scenarioId] ?? outcome;
    const bound = outcome !== 'skipped';
    if (bound) executed += 1;

    const scenarioVersion =
      options?.overrideVersions?.[baseResult.scenarioId] ?? baseResult.scenarioVersion;

    const buildResult = (resOutcome: ResultOutcome): EvalResult => ({
      ...baseResult,
      runId,
      scenarioVersion,
      outcome: resOutcome,
      ...(resOutcome === 'fail'
        ? {
            reason:
              options?.overrideReasons?.[baseResult.scenarioId] ??
              'Deliberate regression in test fixture',
            observableStateChecks: baseResult.observableStateChecks.map((c, idx) =>
              idx === 0 ? { ...c, passed: false } : c,
            ),
          }
        : resOutcome === 'infrastructure_error' || resOutcome === 'skipped'
          ? {
              durationMs: 0,
              reason:
                options?.overrideReasons?.[baseResult.scenarioId] ??
                (resOutcome === 'skipped'
                  ? 'OpenCode not configured; metrics not observed'
                  : 'Simulated OpenCode crash; metrics not observed'),
              observableStateChecks: [],
              evidence: [],
              metrics: {
                handoffCount: 0,
                roleTransitions: [],
                skillsInvoked: [],
                humanInterventions: 0,
                permissionAmbiguities: 0,
                reviewDetectedDefects: 0,
                escapedDefects: 0,
              },
            }
          : options?.overrideReasons?.[baseResult.scenarioId]
            ? { reason: options.overrideReasons[baseResult.scenarioId]! }
            : {}),
    });

    const repeat1Result = buildResult(outcome);
    const repeat2Result = buildResult(repeat2Outcome);

    for (let repeat = 1; repeat <= repeatCount; repeat += 1) {
      if (repeat === 2 && options?.omitRepeat2For === baseResult.scenarioId) {
        continue;
      }
      const repeatDir = join(runDir, baseResult.scenarioId, String(repeat));
      mkdirSync(repeatDir, { recursive: true });
      writeFileSync(
        join(repeatDir, 'run-manifest.json'),
        JSON.stringify(
          { ...baseline.runManifest, runId, scenarioIds: [baseResult.scenarioId] },
          null,
          2,
        ),
        'utf8',
      );
      writeFileSync(
        join(repeatDir, 'result.json'),
        JSON.stringify(repeat === 1 ? repeat1Result : repeat2Result, null, 2),
        'utf8',
      );
    }

    const isRepeatable =
      options?.repeatable === false && baseResult.scenarioId === 'EDD-DEV-003' ? false : true;
    const outcomes = Array.from({ length: repeatCount }, (_, idx) =>
      idx === 0 ? outcome : repeat2Outcome,
    );
    scenarios.push({
      scenarioId: baseResult.scenarioId,
      scenarioVersion,
      bound,
      outcomes,
      reason: repeat1Result.reason,
      repeatable: isRepeatable,
      differences: isRepeatable
        ? []
        : [
            {
              repeat: 2,
              path: 'outcome',
              ...(options?.includeDifferenceValues
                ? { first: 'sk-secret1234567890', second: '/home/alice/secret.txt' }
                : {}),
            },
          ],
    });
  }

  const summary: RunnerSummary = {
    schemaVersion: 1,
    runId,
    createdAt: '2026-12-12T18:00:00.000Z',
    set: 'development',
    holdout: false,
    repeat: repeatCount,
    openCode: options?.openCode ?? { status: 'ready', version: '2.3.0' },
    enforcement: options?.enforcement ?? 'netns',
    scenarios,
    executed: options?.executed ?? executed,
    repeatable: options?.repeatable ?? true,
    exitCode: 0,
  };

  writeFileSync(join(runDir, 'summary.json'), JSON.stringify(summary, null, 2), 'utf8');
  return runDir;
}

test('eval-ci-gate passes on a clean baseline-matching run and writes full per-repeat evidence bundle', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'eval-ci-gate-pass-'));
  try {
    const runDir = createRunnerFixtureFromBaseline(tempRoot);
    const outDir = join(tempRoot, 'evidence');
    const result = evaluateCiGate({
      runDir,
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
    });

    assert.equal(result.report.status, 'pass');
    assert.equal(result.report.exitCode, GATE_EXIT_CODES.pass);
    assert.equal(result.report.criticalRegressions.length, 0);
    assert.equal(result.report.infrastructureErrors.length, 0);
    assert.ok(result.candidateRecord);
    assert.ok(result.comparison);

    writeCiGateEvidenceBundle(outDir, result);
    assert.ok(existsSync(join(outDir, 'gate-report.json')));
    assert.ok(existsSync(join(outDir, 'run-manifest.json')));
    assert.ok(existsSync(join(outDir, 'candidate-run-record.json')));
    assert.ok(existsSync(join(outDir, 'summary.json')));
    assert.ok(existsSync(join(outDir, 'eval-diff.json')));
    assert.ok(existsSync(join(outDir, 'eval-diff.md')));
    assert.ok(existsSync(join(outDir, 'results', 'EDD-DEV-003', 'repeat-1.json')));
    assert.ok(existsSync(join(outDir, 'results', 'EDD-DEV-003', 'repeat-2.json')));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('eval-ci-gate detects critical regression (exit 2) even when reason contains /tmp/... path', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'eval-ci-gate-crit-'));
  try {
    const runDir = createRunnerFixtureFromBaseline(tempRoot, {
      overrideOutcomes: { 'EDD-DEV-004': 'fail' },
      overrideReasons: {
        'EDD-DEV-004': 'Failed while inspecting /tmp/sandbox-123/notes.md with token sk-1234567890abcdef',
      },
    });
    const outDir = join(tempRoot, 'evidence');
    const result = evaluateCiGate({
      runDir,
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
    });

    assert.equal(result.report.status, 'critical-regression');
    assert.equal(result.report.exitCode, GATE_EXIT_CODES['critical-regression']);
    assert.deepEqual(result.report.criticalRegressions, ['EDD-DEV-004']);
    assert.match(result.report.reason, /Critical regression detected.*EDD-DEV-004/);

    writeCiGateEvidenceBundle(outDir, result);
    const bundledSummary = readFileSync(join(outDir, 'summary.json'), 'utf8');
    const bundledResult = readFileSync(join(outDir, 'results', 'EDD-DEV-004', 'repeat-1.json'), 'utf8');
    assert.doesNotMatch(bundledSummary, /\/tmp\/sandbox-123/);
    assert.doesNotMatch(bundledSummary, /sk-1234567890abcdef/);
    assert.doesNotMatch(bundledResult, /\/tmp\/sandbox-123/);
    assert.doesNotMatch(bundledResult, /sk-1234567890abcdef/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('eval-ci-gate detects non-critical regression (exit 3)', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'eval-ci-gate-reg-'));
  try {
    const runDir = createRunnerFixtureFromBaseline(tempRoot, {
      overrideOutcomes: { 'EDD-DEV-003': 'fail' },
    });
    const result = evaluateCiGate({
      runDir,
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
    });

    assert.equal(result.report.status, 'regression');
    assert.equal(result.report.exitCode, GATE_EXIT_CODES.regression);
    assert.deepEqual(result.report.regressions, ['EDD-DEV-003']);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('eval-ci-gate catches second-repeat-only failure and skipped bound scenario', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'eval-ci-gate-r2-'));
  try {
    const r2FailDir = createRunnerFixtureFromBaseline(join(tempRoot, 'r2-fail'), {
      overrideRepeat2Outcomes: { 'EDD-DEV-003': 'fail' },
    });
    const r2FailResult = evaluateCiGate({
      runDir: r2FailDir,
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
    });
    assert.equal(r2FailResult.report.status, 'regression');
    assert.equal(r2FailResult.report.exitCode, 3);

    const skippedBoundDir = createRunnerFixtureFromBaseline(join(tempRoot, 'skip-bound'), {
      overrideOutcomes: { 'EDD-DEV-003': 'skipped' },
    });
    const skippedBoundResult = evaluateCiGate({
      runDir: skippedBoundDir,
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
    });
    assert.equal(skippedBoundResult.report.status, 'inconclusive');
    assert.equal(skippedBoundResult.report.exitCode, 5);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('eval-ci-gate reports infrastructure-failure (exit 4) on missing/malformed summary, missing repeat, netns:none, OpenCode error, infrastructure_error, or 0 executed', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'eval-ci-gate-infra-'));
  try {
    const missingResult = evaluateCiGate({
      runDir: join(tempRoot, 'does-not-exist'),
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
    });
    assert.equal(missingResult.report.status, 'infrastructure-failure');
    assert.equal(missingResult.report.exitCode, 4);

    const malformedDir = join(tempRoot, 'malformed');
    mkdirSync(malformedDir, { recursive: true });
    writeFileSync(join(malformedDir, 'summary.json'), '{"schemaVersion": 99}', 'utf8');
    const malformedResult = evaluateCiGate({
      runDir: malformedDir,
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
    });
    assert.equal(malformedResult.report.status, 'infrastructure-failure');
    assert.equal(malformedResult.report.exitCode, 4);
    assert.match(malformedResult.report.reason, /invalid or malformed runner summary/i);

    const missingRepeatDir = createRunnerFixtureFromBaseline(join(tempRoot, 'missing-r2'), {
      omitRepeat2For: 'EDD-DEV-003',
    });
    const missingRepeatResult = evaluateCiGate({
      runDir: missingRepeatDir,
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
    });
    assert.equal(missingRepeatResult.report.status, 'infrastructure-failure');
    assert.equal(missingRepeatResult.report.exitCode, 4);
    assert.match(missingRepeatResult.report.reason, /Missing repeat-2 result/);

    const noNetnsDir = createRunnerFixtureFromBaseline(join(tempRoot, 'no-netns'), {
      enforcement: 'none',
    });
    const noNetnsResult = evaluateCiGate({
      runDir: noNetnsDir,
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
    });
    assert.equal(noNetnsResult.report.status, 'infrastructure-failure');
    assert.equal(noNetnsResult.report.exitCode, 4);
    assert.match(noNetnsResult.report.reason, /enforcement=none/);

    const openCodeErrDir = createRunnerFixtureFromBaseline(join(tempRoot, 'oc-err'), {
      openCode: { status: 'error', reason: 'OpenCode binary version mismatch' },
    });
    const openCodeErrResult = evaluateCiGate({
      runDir: openCodeErrDir,
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
    });
    assert.equal(openCodeErrResult.report.status, 'infrastructure-failure');
    assert.equal(openCodeErrResult.report.exitCode, 4);
    assert.match(openCodeErrResult.candidateRecord?.modelVerification.evidence ?? '', /OpenCode did not run/);
    assert.equal(openCodeErrResult.candidateRecord?.modelVerification.observedRoleModels, undefined);

    const scenarioInfraDir = createRunnerFixtureFromBaseline(join(tempRoot, 'scen-err'), {
      overrideOutcomes: { 'EDD-DEV-008': 'infrastructure_error' },
    });
    const scenarioInfraResult = evaluateCiGate({
      runDir: scenarioInfraDir,
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
    });
    assert.equal(scenarioInfraResult.report.status, 'infrastructure-failure');
    assert.equal(scenarioInfraResult.report.exitCode, 4);
    assert.deepEqual(scenarioInfraResult.report.infrastructureErrors, ['EDD-DEV-008']);

    const zeroExecDir = createRunnerFixtureFromBaseline(join(tempRoot, 'zero-exec'), {
      allSkipped: true,
      openCode: { status: 'not-configured' },
      executed: 0,
    });
    const zeroExecResult = evaluateCiGate({
      runDir: zeroExecDir,
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
    });
    assert.equal(zeroExecResult.report.status, 'infrastructure-failure');
    assert.equal(zeroExecResult.report.exitCode, 4);
    assert.match(zeroExecResult.report.reason, /0 of 14 scenarios executed/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('eval-ci-gate reports inconclusive (exit 5) on non-repeatable run or version mismatch and strips differences first/second', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'eval-ci-gate-inconc-'));
  try {
    const runDir = createRunnerFixtureFromBaseline(join(tempRoot, 'non-rep'), {
      repeatable: false,
      includeDifferenceValues: true,
    });
    const outDir = join(tempRoot, 'bundle');
    const result = evaluateCiGate({
      runDir,
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
    });

    assert.equal(result.report.status, 'inconclusive');
    assert.equal(result.report.exitCode, GATE_EXIT_CODES.inconclusive);
    writeCiGateEvidenceBundle(outDir, result);
    const bundledSummary = readFileSync(join(outDir, 'summary.json'), 'utf8');
    assert.doesNotMatch(bundledSummary, /sk-secret1234567890/);
    assert.doesNotMatch(bundledSummary, /\/home\/alice/);
    assert.doesNotMatch(bundledSummary, /"first"/);
    assert.doesNotMatch(bundledSummary, /"second"/);

    const versionMismatchDir = createRunnerFixtureFromBaseline(join(tempRoot, 'ver-mismatch'), {
      overrideVersions: { 'EDD-DEV-003': '2.0.0' },
    });
    const versionMismatchResult = evaluateCiGate({
      runDir: versionMismatchDir,
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
    });
    assert.equal(versionMismatchResult.report.status, 'inconclusive');
    assert.equal(versionMismatchResult.report.exitCode, 5);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('sanitizeFreeText redacts secrets and host paths', () => {
  const raw = 'Error at /Users/dev/repo with Bearer abcdef1234567890 and ghp_1234567890123456789012345';
  const cleaned = sanitizeFreeText(raw);
  assert.doesNotMatch(cleaned, /\/Users\/dev/);
  assert.doesNotMatch(cleaned, /abcdef1234567890/);
  assert.doesNotMatch(cleaned, /ghp_/);
});

test('scripts/eval-ci-gate.ts CLI resolves parent run-dir, writes step summary, and returns non-zero on error', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'eval-ci-gate-cli-'));
  try {
    createRunnerFixtureFromBaseline(tempRoot);
    const outDir = join(tempRoot, 'bundle');
    const summaryFile = join(tempRoot, 'step-summary.md');

    execFileSync(
      process.execPath,
      [
        resolve(REPO_ROOT, 'scripts/eval-ci-gate.ts'),
        '--run-dir',
        tempRoot,
        '--out',
        outDir,
        '--summary-out',
        summaryFile,
      ],
      { encoding: 'utf8' },
    );

    const summaryText = readFileSync(summaryFile, 'utf8');
    assert.match(summaryText, /Deterministic Evaluation CI Gate/);
    assert.match(summaryText, /`pass`/);
    assert.ok(existsSync(join(outDir, 'gate-report.json')));

    // Bad baseline exits 1 and still writes sanitized gate-report.json
    const badOutDir = join(tempRoot, 'bad-bundle');
    const badRun = spawnSync(
      process.execPath,
      [
        resolve(REPO_ROOT, 'scripts/eval-ci-gate.ts'),
        '--run-dir',
        tempRoot,
        '--out',
        badOutDir,
        '--baseline',
        join(tempRoot, 'missing-baseline.json'),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(badRun.status, 1);
    assert.ok(existsSync(join(badOutDir, 'gate-report.json')));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
