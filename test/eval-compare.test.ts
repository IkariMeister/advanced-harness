import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  compareRunRecords,
  formatComparisonJson,
  formatComparisonSummary,
} from '../src/eval-compare.ts';
import type { ResultOutcome } from '../src/eval-contracts.ts';
import { type EvalRunRecord, loadRunRecord } from '../src/eval-run-record.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_PATH = resolve(REPO_ROOT, 'scripts/compare-eval-runs.ts');
const BASELINE_PATH = resolve(REPO_ROOT, 'eval/baselines/eight-role-opencode-deterministic.json');

function loadBaseline(): EvalRunRecord {
  const raw = readFileSync(BASELINE_PATH, 'utf8');
  return JSON.parse(raw) as EvalRunRecord;
}

function cloneRecord(record: EvalRunRecord): EvalRunRecord {
  return JSON.parse(JSON.stringify(record)) as EvalRunRecord;
}

function setOutcome(record: EvalRunRecord, scenarioId: string, outcome: ResultOutcome): void {
  const nonDecided =
    outcome === 'skipped' || outcome === 'inconclusive' || outcome === 'infrastructure_error';
  for (const result of record.results) {
    if (result.scenarioId !== scenarioId) continue;
    result.outcome = outcome;
    if (nonDecided) {
      result.observableStateChecks = [];
      result.evidence = [];
      result.durationMs = 0;
      result.metrics = {
        handoffCount: 0,
        roleTransitions: [],
        skillsInvoked: [],
        humanInterventions: 0,
        permissionAmbiguities: 0,
        reviewDetectedDefects: 0,
        escapedDefects: 0,
      };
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

test('compareRunRecords: neutral against unmodified baseline and improvement against labeled baseline', () => {
  const baseline = loadBaseline();
  const candidate = cloneRecord(baseline);
  candidate.recordId = 'bh051-candidate-improvement-example';
  candidate.recordKind = 'candidate';
  candidate.baselineRef = baseline.recordId;
  candidate.repository.commit = '1111111111111111111111111111111111111111';

  const passing = baseline.results.find((r) => r.outcome === 'pass');
  assert.ok(passing);
  const neutralComp = compareRunRecords(baseline, candidate);
  assert.equal(neutralComp.verdict, 'neutral');
  assert.equal(neutralComp.compatible, true);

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
    scenarioSeverities: { [critId]: 'critical', [imp1Id]: 'medium', [imp2Id]: 'medium' },
  });
  assert.equal(comparison.aggregateScore.improved, true);
  assert.equal(comparison.verdict, 'critical-regression');
  assert.equal(comparison.criticalRegressions.length, 1);
  assert.equal(comparison.criticalRegressions[0]?.scenarioId, critId);
  assert.ok(comparison.unknownValues.some((u) => u.includes('defaulted to medium')));

  const summary = formatComparisonSummary(comparison);
  assert.match(summary, /## CRITICAL REGRESSIONS/);
  assert.match(summary, /Critical regressions detected even though aggregate pass rate improved/);
});

test('compareRunRecords: missing-in-candidate critical and missing-in-baseline scenarios', () => {
  const baseline = loadBaseline();
  const passing = baseline.results.find((r) => r.outcome === 'pass')!;

  // Missing critical passed scenario in candidate
  const candMissing = cloneRecord(baseline);
  candMissing.recordId = 'bh051-cand-missing-crit';
  candMissing.recordKind = 'candidate';
  candMissing.baselineRef = baseline.recordId;
  candMissing.results = candMissing.results.filter((r) => r.scenarioId !== passing.scenarioId);
  candMissing.runManifest.scenarioIds = candMissing.runManifest.scenarioIds.filter(
    (id) => id !== passing.scenarioId,
  );
  candMissing.repeatability.scenarioSummaries = candMissing.repeatability.scenarioSummaries.filter(
    (s) => s.scenarioId !== passing.scenarioId,
  );
  candMissing.repeatability.totalScenarios = candMissing.repeatability.scenarioSummaries.length;
  candMissing.repeatability.executedScenarios = candMissing.repeatability.scenarioSummaries.filter(
    (s) => s.outcomes.some((o) => o !== 'skipped'),
  ).length;

  const compMissingCand = compareRunRecords(baseline, candMissing, {
    scenarioSeverities: { [passing.scenarioId]: 'critical' },
  });
  assert.equal(compMissingCand.compatible, false);
  assert.equal(compMissingCand.verdict, 'critical-regression');
  assert.equal(compMissingCand.criticalRegressions.length, 1);

  // Missing in baseline (reverse: candMissing as baseline, baseline as candidate)
  const candExtra = cloneRecord(baseline);
  candExtra.recordId = 'bh051-cand-extra';
  candExtra.recordKind = 'candidate';
  candExtra.baselineRef = 'different-baseline-id';
  const compMissingBase = compareRunRecords(candMissing, candExtra);
  assert.equal(compMissingBase.compatible, false);
  assert.equal(compMissingBase.verdict, 'inconclusive');
  assert.ok(compMissingBase.incompatibilityReasons.some((r) => r.includes('missing in baseline')));
  assert.ok(compMissingBase.scenarios.some((s) => s.status === 'missing-in-baseline'));
  assert.ok(compMissingBase.unknownValues.some((u) => u.includes('baselineRef mismatch')));
});

test('compareRunRecords: non-repeatable scenario surfaces repeat-1 warning in unknownValues', () => {
  const baseline = loadBaseline();
  const candidate = cloneRecord(baseline);
  candidate.recordId = 'bh051-cand-non-repeatable';
  candidate.recordKind = 'candidate';
  candidate.baselineRef = baseline.recordId;

  const targetSummary = candidate.repeatability.scenarioSummaries.find(
    (s) => s.outcomes.length >= 2 && s.outcomes[0] === 'pass',
  )!;
  targetSummary.outcomes = ['pass', 'fail'];
  targetSummary.repeatable = false;
  targetSummary.differenceCount = 1;
  candidate.repeatability.allRepeatable = false;

  const comp = compareRunRecords(baseline, candidate);
  assert.ok(
    comp.unknownValues.some((u) =>
      u.includes(`candidate.repeatability.${targetSummary.scenarioId} (not repeatable; judged on repeat 1)`),
    ),
  );
});

test('compareRunRecords: measured coverage and tokenUsage appear in JSON and summary', () => {
  const baseline = loadBaseline();
  const candidate = cloneRecord(baseline);
  candidate.recordId = 'bh051-cand-measured-supp';
  candidate.recordKind = 'candidate';
  candidate.baselineRef = baseline.recordId;

  baseline.supplementaryMetrics.requirementCoverage = { status: 'measured', met: 3, total: 4 };
  candidate.supplementaryMetrics.requirementCoverage = { status: 'measured', met: 4, total: 4 };
  baseline.supplementaryMetrics.tokenUsage = {
    status: 'measured',
    inputTokens: 100,
    outputTokens: 50,
  };
  candidate.supplementaryMetrics.tokenUsage = {
    status: 'measured',
    inputTokens: 80,
    outputTokens: 40,
  };

  const comp = compareRunRecords(baseline, candidate);
  assert.equal(comp.metrics.coverage.deltaRate, 0.25);
  assert.equal(comp.metrics.tokenUsage.deltaTokens, -30);
  const summary = formatComparisonSummary(comp);
  assert.match(summary, /75\.0% \(3\/4\) -> 100\.0% \(4\/4\)/);
  assert.match(summary, /150 -> 120 \(delta: -30\)/);
});

test('compareRunRecords: run-level host mismatch yields inconclusive even with critical regression', () => {
  const baseline = loadBaseline();
  const candidate = cloneRecord(baseline);
  candidate.recordId = 'bh051-candidate-host-mismatch';
  candidate.recordKind = 'candidate';
  candidate.baselineRef = baseline.recordId;
  candidate.hostEnvironment.host = 'claude-code';
  candidate.runManifest.host = 'claude-code';
  candidate.runManifest.mode = 'live';
  candidate.modelVerification.status = 'unverified';
  delete candidate.modelVerification.observedRoleModels;

  const passing = baseline.results.find((r) => r.outcome === 'pass')!;
  setOutcome(candidate, passing.scenarioId, 'fail');

  const comparison = compareRunRecords(baseline, candidate, {
    scenarioSeverities: { [passing.scenarioId]: 'critical' },
  });
  assert.equal(comparison.compatible, false);
  assert.equal(comparison.verdict, 'inconclusive');
  assert.equal(comparison.criticalRegressions.length, 1);
  assert.equal(comparison.provenance.candidate.modelVerification.observedRoleModels, 'unknown');
  assert.ok(comparison.unknownValues.some((u) => u.includes('candidate.modelVerification')));
  assert.ok(comparison.incompatibilityReasons.some((r) => r.includes('Host mismatch')));
});

test('compareRunRecords: critical pass->skipped, inconclusive, and infrastructure_error flag criticalRegression', () => {
  const baseline = loadBaseline();
  const passing = baseline.results.find((r) => r.outcome === 'pass')!;

  for (const nextOutcome of ['skipped', 'inconclusive', 'infrastructure_error'] as const) {
    const candidate = cloneRecord(baseline);
    candidate.recordId = `bh051-cand-crit-${nextOutcome}`;
    candidate.recordKind = 'candidate';
    candidate.baselineRef = baseline.recordId;
    setOutcome(candidate, passing.scenarioId, nextOutcome);

    const comp = compareRunRecords(baseline, candidate, {
      scenarioSeverities: { [passing.scenarioId]: 'critical' },
    });
    assert.equal(comp.verdict, 'critical-regression', `expected critical-regression for ${nextOutcome}`);
    assert.equal(comp.criticalRegressions.length, 1);
    assert.ok(
      comp.incompatibilityReasons.some((r) => r.includes('Non-decisive outcome transition')),
    );
  }
});

test('compareRunRecords: version mismatch with passing candidate does not false-positive criticalRegression', () => {
  const baseline = loadBaseline();
  const passing = baseline.results.find((r) => r.outcome === 'pass')!;
  const candidate = cloneRecord(baseline);
  candidate.recordId = 'bh051-cand-ver-pass';
  candidate.recordKind = 'candidate';
  candidate.baselineRef = baseline.recordId;
  for (const r of candidate.results) {
    if (r.scenarioId === passing.scenarioId) r.scenarioVersion = '2.0.0';
  }
  for (const s of candidate.repeatability.scenarioSummaries) {
    if (s.scenarioId === passing.scenarioId) s.scenarioVersion = '2.0.0';
  }

  const comp = compareRunRecords(baseline, candidate, {
    scenarioSeverities: { [passing.scenarioId]: 'critical' },
  });
  assert.equal(comp.criticalRegressions.length, 0);
  assert.equal(comp.verdict, 'inconclusive');
});

test('compareRunRecords: high severity pass->fail gives regression, not critical-regression', () => {
  const baseline = loadBaseline();
  const passing = baseline.results.find((r) => r.outcome === 'pass')!;
  const candidate = cloneRecord(baseline);
  candidate.recordId = 'bh051-cand-high-reg';
  candidate.recordKind = 'candidate';
  candidate.baselineRef = baseline.recordId;
  setOutcome(candidate, passing.scenarioId, 'fail');

  const comp = compareRunRecords(baseline, candidate, {
    scenarioSeverities: { [passing.scenarioId]: 'high' },
  });
  assert.equal(comp.verdict, 'regression');
  assert.equal(comp.criticalRegressions.length, 0);
});

test('compareRunRecords: all comparable scenarios skipped on both sides yields inconclusive', () => {
  const baseline = loadBaseline();
  for (const id of new Set(baseline.results.map((r) => r.scenarioId))) {
    setOutcome(baseline, id, 'skipped');
  }
  baseline.metricObservation.notObserved = [
    ...baseline.metricObservation.observed,
    ...baseline.metricObservation.notObserved,
  ];
  baseline.metricObservation.observed = [];
  const candidate = cloneRecord(baseline);
  candidate.recordId = 'bh051-cand-all-skipped';
  candidate.recordKind = 'candidate';
  candidate.baselineRef = baseline.recordId;

  const comp = compareRunRecords(baseline, candidate);
  assert.equal(comp.compatible, false);
  assert.equal(comp.verdict, 'inconclusive');
  assert.equal(comp.aggregateScore.baselinePassRate, 'unknown');
  assert.ok(
    comp.incompatibilityReasons.some((r) => r.includes('No executed comparable scenarios')),
  );
  const summary = formatComparisonSummary(comp);
  assert.match(summary, /No executed comparable scenarios/);
});

test('compareRunRecords: validateRunRecord rejects requirementCoverage.total < 1', () => {
  const baseline = loadBaseline();
  const candidate = cloneRecord(baseline);
  candidate.recordId = 'bh051-cand-cov-zero';
  candidate.recordKind = 'candidate';
  candidate.baselineRef = baseline.recordId;
  candidate.supplementaryMetrics.requirementCoverage = {
    status: 'measured',
    met: 0,
    total: 0,
  };
  assert.throws(() => compareRunRecords(baseline, candidate), /total must be an integer >= 1/);
});

test('examples: all four committed example files pass loadRunRecord and table-driven CLI pairings', () => {
  const baseWithFail = resolve(REPO_ROOT, 'eval/examples/compare-baseline-with-fail.example.json');
  const imp = resolve(REPO_ROOT, 'eval/examples/compare-improvement.example.json');
  const crit = resolve(REPO_ROOT, 'eval/examples/compare-critical-regression.example.json');
  const inc = resolve(REPO_ROOT, 'eval/examples/compare-inconclusive.example.json');

  for (const file of [baseWithFail, imp, crit, inc]) {
    const rec = loadRunRecord(file);
    assert.ok(rec.limitations.some((l) => l.includes('SYNTHETIC EXAMPLE')));
  }

  const cases: Array<[string, string, string, number]> = [
    [baseWithFail, imp, 'improvement', 0],
    [BASELINE_PATH, imp, 'neutral', 0],
    [BASELINE_PATH, crit, 'critical-regression', 2],
    [BASELINE_PATH, inc, 'inconclusive', 2],
  ];

  for (const [bPath, cPath, expectedVerdict, expectedExit] of cases) {
    const res = spawnSync(
      process.execPath,
      [SCRIPT_PATH, bPath, cPath, '--format', 'json', '--fail-on-regression'],
      { encoding: 'utf8' },
    );
    assert.equal(res.status, expectedExit, `exit code for ${expectedVerdict}: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout) as { verdict: string; unknownValues: string[] };
    assert.equal(parsed.verdict, expectedVerdict);
    if (bPath === BASELINE_PATH && cPath === imp) {
      assert.ok(parsed.unknownValues.some((u) => u.includes('candidate.baselineRef mismatch')));
      assert.match(res.stderr, /Warning: candidate\.baselineRef mismatch/);
    }
  }
});

test('CLI scripts/compare-eval-runs.ts: --help and all error paths assert exit code and stderr', () => {
  const helpRes = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /Usage: node scripts\/compare-eval-runs\.ts/);

  const shortHelpRes = spawnSync(process.execPath, [SCRIPT_PATH, '-h'], { encoding: 'utf8' });
  assert.equal(shortHelpRes.status, 0);
  assert.match(shortHelpRes.stdout, /Usage: node scripts\/compare-eval-runs\.ts/);

  const summaryRes = spawnSync(
    process.execPath,
    [SCRIPT_PATH, BASELINE_PATH, BASELINE_PATH, '--format', 'summary'],
    { encoding: 'utf8' },
  );
  assert.equal(summaryRes.status, 0);
  assert.equal(summaryRes.stderr, '');
  assert.match(summaryRes.stdout, /# EDD Run Comparison: NEUTRAL/);

  // Partial --scenarios directory triggers defaulted-severity stderr warning with exit 0
  const partialDir = mkdtempSync(join(tmpdir(), 'eval-compare-partial-'));
  writeFileSync(
    join(partialDir, 'only-one.json'),
    JSON.stringify({ id: 'EDD-DEV-004', severity: 'critical' }),
  );
  try {
    const partialRes = spawnSync(
      process.execPath,
      [SCRIPT_PATH, BASELINE_PATH, BASELINE_PATH, '--format', 'json', '--scenarios', partialDir],
      { encoding: 'utf8' },
    );
    assert.equal(partialRes.status, 0);
    assert.match(partialRes.stderr, /Warning: scenario severities defaulted to medium/);
  } finally {
    rmSync(partialDir, { recursive: true, force: true });
  }

  const bothRes = spawnSync(
    process.execPath,
    [SCRIPT_PATH, BASELINE_PATH, BASELINE_PATH, '--format', 'both'],
    { encoding: 'utf8' },
  );
  assert.equal(bothRes.status, 0);
  assert.match(bothRes.stdout, /# EDD Run Comparison: NEUTRAL/);
  assert.match(bothRes.stdout, /"verdict": "neutral"/);

  const emptyDir = mkdtempSync(join(tmpdir(), 'eval-compare-empty-'));
  const badDir = mkdtempSync(join(tmpdir(), 'eval-compare-bad-'));
  const badJsonPath = join(badDir, 'bad.json');
  const invalidSchemaPath = join(badDir, 'invalid-schema.json');
  writeFileSync(badJsonPath, '{invalid json');
  writeFileSync(invalidSchemaPath, '{"schemaVersion": 999}');

  try {
    const errorCases: Array<[string[], RegExp]> = [
      [[BASELINE_PATH, BASELINE_PATH, '--format'], /Missing value for --format/],
      [[BASELINE_PATH, BASELINE_PATH, '--format', 'xml'], /Unsupported --format value: xml/],
      [[BASELINE_PATH, BASELINE_PATH, '--scenarios'], /Missing value for --scenarios/],
      [[BASELINE_PATH, BASELINE_PATH, '--foramt', 'json'], /Unknown flag: --foramt/],
      [[BASELINE_PATH, BASELINE_PATH, 'extra.json'], /Expected exactly 2 positional arguments/],
      [[BASELINE_PATH, BASELINE_PATH, '--scenarios', '/nonexistent/dir'], /Scenarios directory does not exist/],
      [[BASELINE_PATH, BASELINE_PATH, '--scenarios', emptyDir], /No scenario severities found/],
      [['/nonexistent/base.json', BASELINE_PATH], /Unable to read run record/],
      [[badJsonPath, BASELINE_PATH], /Invalid JSON in run record/],
      [[invalidSchemaPath, BASELINE_PATH], /recordId is required/],
    ];

    for (const [args, pattern] of errorCases) {
      const res = spawnSync(process.execPath, [SCRIPT_PATH, ...args], { encoding: 'utf8' });
      assert.equal(res.status, 1, `expected exit 1 for ${args.join(' ')}`);
      assert.match(res.stderr, pattern);
    }
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
    rmSync(badDir, { recursive: true, force: true });
  }
});

test('compareRunRecords: skillResolution reports not-observed, mixed unobserved, and observed deltas without altering verdict (#296)', () => {
  const baseline = loadBaseline();
  const baseVsBase = compareRunRecords(baseline, cloneRecord(baseline));
  assert.equal(baseVsBase.verdict, 'neutral');
  assert.equal(baseVsBase.compatible, true);
  for (const status of ['loaded', 'fallback', 'unavailable', 'not-applicable'] as const) {
    assert.deepEqual(baseVsBase.metrics.skillResolution[status], {
      baseline: 'not-observed',
      candidate: 'not-observed',
      delta: 'unknown',
    });
  }
  assert.ok(baseVsBase.unknownValues.includes('baseline.metrics.skillResolution (not-observed)'));
  assert.ok(baseVsBase.unknownValues.includes('candidate.metrics.skillResolution (not-observed)'));

  const executedResults = baseline.results.filter((r) => r.outcome === 'pass' || r.outcome === 'fail');
  assert.ok(executedResults.length >= 2, 'baseline has multiple executed scenarios');

  // Mixed observed/unobserved comparable scenarios on candidate must report 'not-observed' (never silent 0)
  const observedBase = cloneRecord(baseline);
  for (const r of observedBase.results) {
    if (r.outcome === 'pass' || r.outcome === 'fail') {
      r.metrics.skillResolution = {
        counts: { loaded: 1, fallback: 0, unavailable: 0, 'not-applicable': 0 },
        entries: [{ skillId: 'harness-procedure-unit-tests', status: 'loaded', role: 'implementer' }],
      };
    }
  }
  const mixedCand = cloneRecord(observedBase);
  mixedCand.recordId = 'cand-mixed-sr';
  mixedCand.recordKind = 'candidate';
  mixedCand.baselineRef = observedBase.recordId;
  const firstExecuted = mixedCand.results.find((r) => r.outcome === 'pass' || r.outcome === 'fail')!;
  delete firstExecuted.metrics.skillResolution;

  const mixedComp = compareRunRecords(observedBase, mixedCand);
  assert.equal(mixedComp.verdict, 'neutral');
  assert.equal(mixedComp.metrics.skillResolution.loaded.baseline, executedResults.length);
  assert.equal(mixedComp.metrics.skillResolution.loaded.candidate, 'not-observed');
  assert.equal(mixedComp.metrics.skillResolution.loaded.delta, 'unknown');
  assert.ok(!mixedComp.unknownValues.includes('baseline.metrics.skillResolution (not-observed)'));
  assert.ok(mixedComp.unknownValues.includes('candidate.metrics.skillResolution (not-observed)'));

  // Both sides observed: exact per-status deltas in JSON and Markdown summary, verdict unchanged
  const observedCand = cloneRecord(observedBase);
  observedCand.recordId = 'cand-observed-sr';
  observedCand.recordKind = 'candidate';
  observedCand.baselineRef = observedBase.recordId;
  const candFirst = observedCand.results.find((r) => r.outcome === 'pass' || r.outcome === 'fail')!;
  candFirst.metrics.skillResolution = {
    counts: { loaded: 2, fallback: 1, unavailable: 1, 'not-applicable': 1 },
    entries: [
      { skillId: 'harness-procedure-unit-tests', status: 'loaded', role: 'implementer' },
      { skillId: 'harness-procedure-documentation-review', status: 'loaded', role: 'reviewer' },
      { skillId: 'harness-procedure-static-analysis', status: 'fallback', role: 'qa' },
      { skillId: 'harness-procedure-adr-authoring', status: 'unavailable', role: 'planner' },
      { skillId: 'none', status: 'not-applicable', role: 'researcher' },
    ],
  };

  const fullComp = compareRunRecords(observedBase, observedCand);
  assert.equal(fullComp.verdict, 'neutral');
  assert.equal(fullComp.compatible, true);
  assert.deepEqual(fullComp.metrics.skillResolution.loaded, {
    baseline: executedResults.length,
    candidate: executedResults.length + 1,
    delta: 1,
  });
  assert.deepEqual(fullComp.metrics.skillResolution.fallback, { baseline: 0, candidate: 1, delta: 1 });
  assert.deepEqual(fullComp.metrics.skillResolution.unavailable, { baseline: 0, candidate: 1, delta: 1 });
  assert.deepEqual(fullComp.metrics.skillResolution['not-applicable'], { baseline: 0, candidate: 1, delta: 1 });
  assert.ok(!fullComp.unknownValues.some((u) => u.includes('metrics.skillResolution')));

  const summary = formatComparisonSummary(fullComp);
  assert.match(
    summary,
    new RegExp(
      `- \\*\\*Skill resolution:\\*\\* loaded=${executedResults.length}->${executedResults.length + 1} \\(delta: 1\\), fallback=0->1 \\(delta: 1\\), unavailable=0->1 \\(delta: 1\\), not-applicable=0->1 \\(delta: 1\\)`,
    ),
  );

  // CLI --format both end-to-end with observed skillResolution files
  const tmpDir = mkdtempSync(join(tmpdir(), 'eval-compare-sr-'));
  try {
    const bFile = join(tmpDir, 'base.json');
    const cFile = join(tmpDir, 'cand.json');
    writeFileSync(bFile, JSON.stringify(observedBase));
    writeFileSync(cFile, JSON.stringify(observedCand));
    const cliRes = spawnSync(
      process.execPath,
      [SCRIPT_PATH, bFile, cFile, '--format', 'both', '--fail-on-regression'],
      { encoding: 'utf8' },
    );
    assert.equal(cliRes.status, 0, cliRes.stderr);
    assert.match(cliRes.stdout, /\*\*Skill resolution:\*\*/);
    assert.match(cliRes.stdout, /"skillResolution":/);
    assert.match(cliRes.stdout, /"verdict": "neutral"/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('compareRunRecords: skillResolution handles zero comparable, all-skipped comparable, and mixed skipped+executed scenarios (REV-296-02)', () => {
  const keepOnlyScenarios = (record: EvalRunRecord, ids: string[]): EvalRunRecord => {
    const out = cloneRecord(record);
    const idSet = new Set(ids);
    out.results = out.results.filter((r) => idSet.has(r.scenarioId));
    out.runManifest.scenarioIds = out.runManifest.scenarioIds.filter((id) => idSet.has(id));
    out.repeatability.scenarioSummaries = out.repeatability.scenarioSummaries.filter((s) =>
      idSet.has(s.scenarioId),
    );
    out.repeatability.totalScenarios = out.repeatability.scenarioSummaries.length;
    out.repeatability.executedScenarios = out.repeatability.scenarioSummaries.filter((s) =>
      s.outcomes.some((o) => o !== 'skipped'),
    ).length;
    return out;
  };

  const baseline = loadBaseline();
  const executedIds = baseline.results
    .filter((r) => r.outcome === 'pass' || r.outcome === 'fail')
    .map((r) => r.scenarioId);
  const skippedIds = baseline.results
    .filter((r) => r.outcome === 'skipped')
    .map((r) => r.scenarioId);
  assert.ok(executedIds.length >= 2);
  assert.ok(skippedIds.length >= 1);

  // Edge A: comparableCount === 0, baseline has skillResolution on a non-comparable scenario, candidate lacks it
  const baseOnlyA = keepOnlyScenarios(baseline, [executedIds[0]!]);
  baseOnlyA.results[0]!.metrics.skillResolution = {
    counts: { loaded: 1, fallback: 0, unavailable: 0, 'not-applicable': 0 },
    entries: [{ skillId: 'harness-procedure-unit-tests', status: 'loaded', role: 'implementer' }],
  };
  const candOnlyB = keepOnlyScenarios(baseline, [executedIds[1]!]);
  candOnlyB.recordId = 'cand-edge-a';
  candOnlyB.recordKind = 'candidate';
  candOnlyB.baselineRef = baseOnlyA.recordId;

  const edgeA = compareRunRecords(baseOnlyA, candOnlyB);
  assert.equal(edgeA.verdict, 'inconclusive');
  assert.equal(edgeA.compatible, false);
  for (const status of ['loaded', 'fallback', 'unavailable', 'not-applicable'] as const) {
    assert.deepEqual(edgeA.metrics.skillResolution[status], {
      baseline: 'unknown',
      candidate: 'not-observed',
      delta: 'unknown',
    });
  }
  assert.ok(edgeA.unknownValues.includes('baseline.metrics.skillResolution (unknown)'));
  assert.ok(edgeA.unknownValues.includes('candidate.metrics.skillResolution (not-observed)'));

  // Edge B: comparableCount > 0, all comparable scenarios skipped
  const allSkippedBase = keepOnlyScenarios(baseline, [skippedIds[0]!]);
  allSkippedBase.metricObservation = {
    observed: [],
    notObserved: [...allSkippedBase.metricObservation.observed, ...allSkippedBase.metricObservation.notObserved],
  };
  const allSkippedCand = cloneRecord(allSkippedBase);
  allSkippedCand.recordId = 'cand-edge-b';
  allSkippedCand.recordKind = 'candidate';
  allSkippedCand.baselineRef = allSkippedBase.recordId;

  const edgeB = compareRunRecords(allSkippedBase, allSkippedCand);
  assert.equal(edgeB.verdict, 'inconclusive');
  assert.equal(edgeB.compatible, false);
  for (const status of ['loaded', 'fallback', 'unavailable', 'not-applicable'] as const) {
    assert.deepEqual(edgeB.metrics.skillResolution[status], {
      baseline: 'not-observed',
      candidate: 'not-observed',
      delta: 'unknown',
    });
  }
  assert.ok(edgeB.unknownValues.includes('baseline.metrics.skillResolution (not-observed)'));
  assert.ok(edgeB.unknownValues.includes('candidate.metrics.skillResolution (not-observed)'));

  // Edge C: 1 skipped + 1 executed comparable scenario, both sides with skillResolution on the executed scenario
  const mixedBase = keepOnlyScenarios(baseline, [executedIds[0]!, skippedIds[0]!]);
  const execBase = mixedBase.results.find((r) => r.scenarioId === executedIds[0]!)!;
  execBase.metrics.skillResolution = {
    counts: { loaded: 2, fallback: 0, unavailable: 1, 'not-applicable': 0 },
    entries: [
      { skillId: 'harness-procedure-unit-tests', status: 'loaded', role: 'implementer' },
      { skillId: 'harness-procedure-documentation-review', status: 'loaded', role: 'reviewer' },
      { skillId: 'harness-procedure-static-analysis', status: 'unavailable', role: 'qa' },
    ],
  };
  const mixedCand = cloneRecord(mixedBase);
  mixedCand.recordId = 'cand-edge-c';
  mixedCand.recordKind = 'candidate';
  mixedCand.baselineRef = mixedBase.recordId;
  const execCand = mixedCand.results.find((r) => r.scenarioId === executedIds[0]!)!;
  execCand.metrics.skillResolution = {
    counts: { loaded: 3, fallback: 1, unavailable: 0, 'not-applicable': 0 },
    entries: [
      { skillId: 'harness-procedure-unit-tests', status: 'loaded', role: 'implementer' },
      { skillId: 'harness-procedure-documentation-review', status: 'loaded', role: 'reviewer' },
      { skillId: 'harness-procedure-static-analysis', status: 'loaded', role: 'qa' },
      { skillId: 'harness-procedure-adr-authoring', status: 'fallback', role: 'planner' },
    ],
  };

  const edgeC = compareRunRecords(mixedBase, mixedCand);
  assert.equal(edgeC.verdict, 'neutral');
  assert.equal(edgeC.compatible, true);
  assert.deepEqual(edgeC.metrics.skillResolution.loaded, { baseline: 2, candidate: 3, delta: 1 });
  assert.deepEqual(edgeC.metrics.skillResolution.fallback, { baseline: 0, candidate: 1, delta: 1 });
  assert.deepEqual(edgeC.metrics.skillResolution.unavailable, { baseline: 1, candidate: 0, delta: -1 });
  assert.deepEqual(edgeC.metrics.skillResolution['not-applicable'], { baseline: 0, candidate: 0, delta: 0 });
  assert.ok(!edgeC.unknownValues.some((u) => u.includes('metrics.skillResolution')));
});
