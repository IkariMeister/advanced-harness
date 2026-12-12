import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  compareRunRecords,
  formatComparisonJson,
  formatComparisonSummary,
} from '../src/eval-compare.ts';
import type { EvalRunRecord } from '../src/eval-run-record.ts';

function loadBaseline(): EvalRunRecord {
  const raw = readFileSync(
    resolve(process.cwd(), 'eval/baselines/eight-role-opencode-deterministic.json'),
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
  outcome: 'pass' | 'fail',
): void {
  for (const result of record.results) {
    if (result.scenarioId !== scenarioId) continue;
    result.outcome = outcome;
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
  for (const summary of record.repeatability.scenarioSummaries) {
    if (summary.scenarioId !== scenarioId) continue;
    summary.outcomes = summary.outcomes.map(() => outcome);
  }
  record.repeatability.executedScenarios = record.repeatability.scenarioSummaries.filter((s) =>
    s.outcomes.some((o) => o !== 'skipped'),
  ).length;
}

test('compareRunRecords: reproducible improvement against eight-role baseline', () => {
  const baseline = loadBaseline();
  const candidate = cloneRecord(baseline);
  candidate.recordId = 'bh051-candidate-improvement-example';
  candidate.recordKind = 'candidate';
  candidate.baselineRef = baseline.recordId;
  candidate.repository.commit = '1111111111111111111111111111111111111111';

  // Improve a skipped/failing scenario to pass and reduce handoffCount
  const target = candidate.results[0];
  assert.ok(target, 'baseline should have at least one result');
  setOutcome(baseline, target.scenarioId, 'fail');
  setOutcome(candidate, target.scenarioId, 'pass');
  target.metrics.handoffCount = Math.max(0, target.metrics.handoffCount - 1);

  const comparison = compareRunRecords(baseline, candidate);
  assert.equal(comparison.verdict, 'improvement');
  assert.equal(comparison.compatible, true);
  assert.equal(comparison.criticalRegressions.length, 0);
  assert.equal(comparison.aggregateScore.improved, true);
  assert.equal(comparison.provenance.baseline.commit, baseline.repository.commit);
  assert.equal(comparison.provenance.candidate.commit, candidate.repository.commit);
  assert.notEqual(comparison.provenance.baseline.modelVerification.observedRoleModels, 'unknown');

  const json = JSON.parse(formatComparisonJson(comparison)) as typeof comparison;
  assert.equal(json.verdict, 'improvement');
  const summary = formatComparisonSummary(comparison);
  assert.match(summary, /# EDD Run Comparison: IMPROVEMENT/);
});

test('compareRunRecords: surfaces critical regression even when aggregate score improves', () => {
  const baseline = loadBaseline();
  const candidate = cloneRecord(baseline);
  candidate.recordId = 'bh051-candidate-critical-regression-example';
  candidate.recordKind = 'candidate';
  candidate.baselineRef = baseline.recordId;

  // Ensure at least 3 distinct scenarios exist; make 2 improve and 1 critical regress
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

test('compareRunRecords: inconclusive comparison on incompatible runs and unverified models', () => {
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

  const summary = formatComparisonSummary(comparison);
  assert.match(summary, /# EDD Run Comparison: INCONCLUSIVE/);
  assert.match(summary, /Incompatibility \/ Inconclusive Reasons/);
});
