import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  compareRunRecords,
  formatComparisonJson,
  formatComparisonSummary,
} from '../src/eval-compare.ts';
import type { EvalRunRecord } from '../src/eval-run-record.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadBaseline(): EvalRunRecord {
  const raw = readFileSync(
    resolve(REPO_ROOT, 'eval/baselines/eight-role-opencode-deterministic.json'),
    'utf8',
  );
  return JSON.parse(raw) as EvalRunRecord;
}

function cloneRecord(record: EvalRunRecord): EvalRunRecord {
  return JSON.parse(JSON.stringify(record)) as EvalRunRecord;
}

function setOutcome(
  record: EvalRunRecord,
  scenarioId: string,
  outcome: 'pass' | 'fail' | 'skipped',
): void {
  for (const result of record.results) {
    if (result.scenarioId !== scenarioId) continue;
    result.outcome = outcome;
    if (outcome === 'skipped') {
      result.observableStateChecks = [];
      result.evidence = [];
    } else {
      if (result.observableStateChecks.length === 0) {
        result.observableStateChecks = [
          {
            assertion: 'synthetic-check',
            passed: outcome === 'pass',
            observed: outcome,
          },
        ];
      }
      if (result.evidence.length === 0) {
        result.evidence = [
          {
            schemaVersion: 1,
            check: { name: 'synthetic-check', category: 'unit-tests' },
            execution: {
              command: 'npm test',
              exitStatus: outcome === 'pass' ? 0 : 1,
              durationMs: 10,
              basis: 're-run',
            },
            artifacts: [],
          },
        ];
      }
    }
  }
  for (const summary of record.repeatability.scenarioSummaries) {
    if (summary.scenarioId !== scenarioId) continue;
    summary.outcomes = summary.outcomes.map(() => outcome);
  }
  record.repeatability.executedScenarios = record.repeatability.scenarioSummaries.filter((s) =>
    s.outcomes.some((o) => o !== 'skipped'),
  ).length;
}

test('compareRunRecords: improvement against unmodified eight-role baseline', () => {
  const baseline = loadBaseline();
  const candidate = cloneRecord(baseline);
  candidate.recordId = 'bh051-candidate-improvement-example';
  candidate.recordKind = 'candidate';
  candidate.baselineRef = baseline.recordId;
  candidate.repository.commit = '1111111111111111111111111111111111111111';

  // Find a passing scenario and a failing/skipped scenario? Keep baseline unmodified:
  // reduce handoffCount on a passing scenario, or if a failing scenario exists, improve it.
  // Since committed baseline has 4 passing and 10 skipped, we can't improve skipped->pass without
  // triggering non-decisive transition; instead test improvement using a labeled modified baseline
  // AND test neutral+metric improvement against unmodified baseline.
  const passing = baseline.results.find((r) => r.outcome === 'pass');
  assert.ok(passing, 'committed baseline should have at least one passing scenario');
  for (const r of candidate.results) {
    if (r.scenarioId === passing.scenarioId) {
      r.metrics.handoffCount = Math.max(0, r.metrics.handoffCount - 1);
    }
  }
  const neutralComp = compareRunRecords(baseline, candidate);
  assert.equal(neutralComp.verdict, 'neutral');
  assert.equal(neutralComp.compatible, true);

  // Labeled modified baseline with a failing scenario that candidate fixes
  const modifiedBaseline = cloneRecord(baseline);
  modifiedBaseline.recordId = 'bh051-modified-baseline-with-fail';
  setOutcome(modifiedBaseline, passing.scenarioId, 'fail');
  setOutcome(candidate, passing.scenarioId, 'pass');

  const comparison = compareRunRecords(modifiedBaseline, candidate);
  assert.equal(comparison.verdict, 'improvement');
  assert.equal(comparison.compatible, true);
  assert.equal(comparison.criticalRegressions.length, 0);
  assert.equal(comparison.aggregateScore.improved, true);

  const json = JSON.parse(formatComparisonJson(comparison)) as typeof comparison;
  assert.equal(json.verdict, 'improvement');
  const summary = formatComparisonSummary(comparison);
  assert.match(summary, /# EDD Run Comparison: IMPROVEMENT/);
  assert.match(summary, /\*\*Coverage:\*\*/);
  assert.match(summary, /\*\*Token usage:\*\*/);
});

test('compareRunRecords: surfaces critical regression even when aggregate score improves', () => {
  const baseline = loadBaseline();
  const candidate = cloneRecord(baseline);
  candidate.recordId = 'bh051-candidate-critical-regression-example';
  candidate.recordKind = 'candidate';
  candidate.baselineRef = baseline.recordId;

  const uniqueIds = Array.from(new Set(baseline.results.map((r) => r.scenarioId)));
  assert.ok(uniqueIds.length >= 3, 'baseline should have at least 3 distinct scenarios');

  const critId = uniqueIds[0]!;
  const imp1Id = uniqueIds[1]!;
  const imp2Id = uniqueIds[2]!;
  setOutcome(baseline, critId, 'pass');
  setOutcome(baseline, imp1Id, 'fail');
  setOutcome(baseline, imp2Id, 'fail');
  setOutcome(candidate, critId, 'fail');
  setOutcome(candidate, imp1Id, 'pass');
  setOutcome(candidate, imp2Id, 'pass');

  const comparison = compareRunRecords(baseline, candidate, {
    scenarioSeverities: {
      [critId]: 'critical',
      [imp1Id]: 'medium',
      [imp2Id]: 'medium',
    },
  });

  assert.equal(comparison.aggregateScore.improved, true);
  assert.equal(comparison.verdict, 'critical-regression');
  assert.equal(comparison.criticalRegressions.length, 1);
  assert.equal(comparison.criticalRegressions[0]?.scenarioId, critId);

  const summary = formatComparisonSummary(comparison);
  assert.match(summary, /CRITICAL REGRESSIONS/);
  assert.match(summary, /Critical regressions detected even though aggregate pass rate improved/);
});

test('compareRunRecords: inconclusive on host/mode mismatch and unverified models', () => {
  const baseline = loadBaseline();
  const candidate = cloneRecord(baseline);
  candidate.recordId = 'bh051-candidate-inconclusive-example';
  candidate.recordKind = 'candidate';
  candidate.baselineRef = baseline.recordId;
  candidate.hostEnvironment.host = 'claude-code';
  candidate.runManifest.host = 'claude-code';
  candidate.runManifest.mode = 'live';
  candidate.modelVerification.status = 'unverified';
  delete candidate.modelVerification.observedRoleModels;

  const comparison = compareRunRecords(baseline, candidate);
  assert.equal(comparison.compatible, false);
  assert.equal(comparison.verdict, 'inconclusive');
  assert.ok(comparison.incompatibilityReasons.some((r) => r.includes('Host mismatch')));
  assert.equal(comparison.provenance.candidate.modelVerification.observedRoleModels, 'unknown');
  assert.ok(comparison.unknownValues.some((u) => u.includes('candidate.modelVerification')));
  assert.ok(comparison.unknownValues.some((u) => u.includes('not-observed')));
});

test('compareRunRecords: fail->skipped and pass->skipped are incompatible/inconclusive, never improvement', () => {
  const baseline = loadBaseline();
  const candidate = cloneRecord(baseline);
  candidate.recordId = 'bh051-candidate-nondecisive';
  candidate.recordKind = 'candidate';
  candidate.baselineRef = baseline.recordId;

  const uniqueIds = Array.from(new Set(baseline.results.map((r) => r.scenarioId)));
  const s1 = uniqueIds[0]!;
  const s2 = uniqueIds[1]!;
  setOutcome(baseline, s1, 'fail');
  setOutcome(candidate, s1, 'skipped');
  setOutcome(baseline, s2, 'pass');
  setOutcome(candidate, s2, 'skipped');

  const comparison = compareRunRecords(baseline, candidate);
  assert.equal(comparison.compatible, false);
  assert.equal(comparison.verdict, 'inconclusive');
  assert.ok(comparison.incompatibilityReasons.some((r) => r.includes('Non-decisive outcome transition')));
});

test('compareRunRecords: missing critical passed scenario in candidate surfaces criticalRegression', () => {
  const baseline = loadBaseline();
  const candidate = cloneRecord(baseline);
  candidate.recordId = 'bh051-candidate-missing-critical';
  candidate.recordKind = 'candidate';
  candidate.baselineRef = baseline.recordId;

  const passing = baseline.results.find((r) => r.outcome === 'pass');
  assert.ok(passing);
  candidate.results = candidate.results.filter((r) => r.scenarioId !== passing.scenarioId);
  candidate.runManifest.scenarioIds = candidate.runManifest.scenarioIds.filter(
    (id) => id !== passing.scenarioId,
  );
  candidate.repeatability.scenarioSummaries = candidate.repeatability.scenarioSummaries.filter(
    (s) => s.scenarioId !== passing.scenarioId,
  );
  candidate.repeatability.totalScenarios = candidate.repeatability.scenarioSummaries.length;
  candidate.repeatability.executedScenarios = candidate.repeatability.scenarioSummaries.filter((s) =>
    s.outcomes.some((o) => o !== 'skipped'),
  ).length;

  const comparison = compareRunRecords(baseline, candidate, {
    scenarioSeverities: { [passing.scenarioId]: 'critical' },
  });
  assert.equal(comparison.compatible, false);
  assert.equal(comparison.verdict, 'inconclusive');
  assert.equal(comparison.criticalRegressions.length, 1);
  assert.equal(comparison.criticalRegressions[0]?.scenarioId, passing.scenarioId);
});

test('compareRunRecords: version mismatch marks scenario incompatible', () => {
  const baseline = loadBaseline();
  const candidate = cloneRecord(baseline);
  candidate.recordId = 'bh051-candidate-version-mismatch';
  candidate.recordKind = 'candidate';
  candidate.baselineRef = baseline.recordId;

  const targetId = baseline.results[0]!.scenarioId;
  for (const r of candidate.results) {
    if (r.scenarioId === targetId) r.scenarioVersion = '9.9.9';
  }
  for (const s of candidate.repeatability.scenarioSummaries) {
    if (s.scenarioId === targetId) s.scenarioVersion = '9.9.9';
  }

  const comparison = compareRunRecords(baseline, candidate);
  assert.equal(comparison.compatible, false);
  assert.equal(comparison.verdict, 'inconclusive');
  assert.ok(comparison.incompatibilityReasons.some((r) => r.includes('Scenario version mismatch')));
});

test('CLI scripts/compare-eval-runs.ts: --format modes, usage, and error paths', () => {
  const baselinePath = resolve(REPO_ROOT, 'eval/baselines/eight-role-opencode-deterministic.json');
  const scriptPath = resolve(REPO_ROOT, 'scripts/compare-eval-runs.ts');

  const jsonOut = execFileSync(
    process.execPath,
    [scriptPath, baselinePath, baselinePath, '--format', 'json'],
    { encoding: 'utf8' },
  );
  const parsed = JSON.parse(jsonOut) as { verdict: string };
  assert.equal(parsed.verdict, 'neutral');

  const summaryOut = execFileSync(
    process.execPath,
    [scriptPath, baselinePath, baselinePath, '--format', 'summary'],
    { encoding: 'utf8' },
  );
  assert.match(summaryOut, /# EDD Run Comparison: NEUTRAL/);

  assert.throws(() => {
    execFileSync(process.execPath, [scriptPath, baselinePath, baselinePath, '--format'], {
      stdio: 'pipe',
    });
  });

  assert.throws(() => {
    execFileSync(process.execPath, [scriptPath], { stdio: 'pipe' });
  });
});
