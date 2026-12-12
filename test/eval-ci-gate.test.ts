import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  evaluateCiGate,
  GATE_EXIT_CODES,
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
    allSkipped?: boolean;
    openCode?: RunnerSummary['openCode'];
    repeatable?: boolean;
    executed?: number;
  },
): string {
  const baseline = loadRunRecord(BASELINE_PATH);
  const runId = 'run-20261212180000-abcdef';
  const runDir = join(tempRoot, runId);
  mkdirSync(runDir, { recursive: true });

  const scenarios: RunnerSummary['scenarios'] = [];
  let executed = 0;

  for (const baseResult of baseline.results) {
    const override = options?.allSkipped
      ? 'skipped'
      : options?.overrideOutcomes?.[baseResult.scenarioId];
    const outcome: ResultOutcome = override ?? baseResult.outcome;
    const bound = outcome !== 'skipped';
    if (bound) executed += 1;

    const result: EvalResult = {
      ...baseResult,
      runId,
      outcome,
      ...(outcome === 'fail'
        ? {
            reason: 'Deliberate critical regression in test fixture',
            observableStateChecks: baseResult.observableStateChecks.map((c, idx) =>
              idx === 0 ? { ...c, passed: false } : c,
            ),
          }
        : outcome === 'infrastructure_error' || outcome === 'skipped'
          ? {
              durationMs: 0,
              reason:
                outcome === 'skipped'
                  ? 'OpenCode not configured; metrics not observed'
                  : 'Simulated OpenCode crash; metrics not observed',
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
          : {}),
    };

    for (const repeat of [1, 2]) {
      const repeatDir = join(runDir, baseResult.scenarioId, String(repeat));
      mkdirSync(repeatDir, { recursive: true });
      writeFileSync(
        join(repeatDir, 'run-manifest.json'),
        JSON.stringify({ ...baseline.runManifest, runId, scenarioIds: [baseResult.scenarioId] }, null, 2),
        'utf8',
      );
      writeFileSync(join(repeatDir, 'result.json'), JSON.stringify(result, null, 2), 'utf8');
    }

    const isRepeatable =
      options?.repeatable === false && baseResult.scenarioId === 'EDD-DEV-003' ? false : true;
    scenarios.push({
      scenarioId: baseResult.scenarioId,
      scenarioVersion: baseResult.scenarioVersion,
      bound,
      outcomes: [outcome, outcome],
      reason: result.reason,
      repeatable: isRepeatable,
      differences: isRepeatable ? [] : [{ repeat: 2, path: 'outcome' }],
    });
  }

  const summary: RunnerSummary = {
    schemaVersion: 1,
    runId,
    createdAt: '2026-12-12T18:00:00.000Z',
    set: 'development',
    holdout: false,
    repeat: 2,
    openCode: options?.openCode ?? { status: 'ready', version: '2.3.0' },
    enforcement: 'netns',
    scenarios,
    executed: options?.executed ?? executed,
    repeatable: options?.repeatable ?? true,
    exitCode: 0,
  };

  writeFileSync(join(runDir, 'summary.json'), JSON.stringify(summary, null, 2), 'utf8');
  return runDir;
}

test('eval-ci-gate passes on a clean baseline-matching run and writes full evidence bundle', () => {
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
    assert.ok(existsSync(join(outDir, 'results', 'EDD-DEV-003.json')));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('eval-ci-gate detects critical regression with distinct exit code 2 and reason', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'eval-ci-gate-crit-'));
  try {
    const runDir = createRunnerFixtureFromBaseline(tempRoot, {
      overrideOutcomes: { 'EDD-DEV-004': 'fail' },
    });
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
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('eval-ci-gate reports infrastructure-failure (exit 4) on missing summary, OpenCode error, infrastructure_error, or 0 executed', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'eval-ci-gate-infra-'));
  try {
    const missingResult = evaluateCiGate({
      runDir: join(tempRoot, 'does-not-exist'),
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
    });
    assert.equal(missingResult.report.status, 'infrastructure-failure');
    assert.equal(missingResult.report.exitCode, GATE_EXIT_CODES['infrastructure-failure']);
    assert.match(missingResult.report.reason, /summary not found/i);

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
    assert.match(openCodeErrResult.report.reason, /OpenCode binary check failed/);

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

test('eval-ci-gate reports inconclusive (exit 5) on non-repeatable run', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'eval-ci-gate-inconc-'));
  try {
    const runDir = createRunnerFixtureFromBaseline(tempRoot, { repeatable: false });
    const result = evaluateCiGate({
      runDir,
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
    });

    assert.equal(result.report.status, 'inconclusive');
    assert.equal(result.report.exitCode, GATE_EXIT_CODES.inconclusive);
    assert.match(result.report.reason, /non-repeatable.*EDD-DEV-003/i);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('scripts/eval-ci-gate.ts CLI resolves parent run-dir and writes step summary', () => {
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
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
