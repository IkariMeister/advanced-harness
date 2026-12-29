import {
  SKILL_RESOLUTION_STATUSES,
  type EvalResult,
  type ResultOutcome,
  type ScenarioSeverity,
  type SkillResolutionStatus,
} from './eval-contracts.ts';
import {
  type CoreMetricName,
  type EvalRunRecord,
  type ModelVerificationStatus,
  type RequirementCoverageMetric,
  type TokenUsageMetric,
  validateRunRecord,
} from './eval-run-record.ts';

export type ComparisonVerdict =
  | 'improvement'
  | 'regression'
  | 'critical-regression'
  | 'neutral'
  | 'inconclusive';

export type ScenarioComparisonStatus =
  | 'improved'
  | 'regressed'
  | 'unchanged'
  | 'incompatible'
  | 'missing-in-baseline'
  | 'missing-in-candidate';

export interface RunProvenanceSummary {
  recordId: string;
  recordKind: string;
  commit: string;
  harnessVersion: string;
  dirty: boolean;
  host: string;
  hostVersion: string;
  os: string;
  networkEnforcement: string;
  hermetic: boolean;
  configuration: {
    mode: string;
    roleSetup: string;
    modelConfig: unknown;
  };
  rubric: {
    id: string;
    version: string;
  };
  modelVerification: {
    status: ModelVerificationStatus;
    observedRoleModels: Record<string, string> | 'unknown';
  };
}

export interface MetricDelta {
  baseline: number | 'unknown' | 'not-observed';
  candidate: number | 'unknown' | 'not-observed';
  delta: number | 'unknown';
}

export type SkillResolutionDelta = Record<SkillResolutionStatus, MetricDelta>;

export interface CoverageDelta {
  baseline: { met: number; total: number; rate: number } | 'unknown' | 'not-observed';
  candidate: { met: number; total: number; rate: number } | 'unknown' | 'not-observed';
  deltaRate: number | 'unknown';
}

export interface TokenUsageDelta {
  baseline: { totalTokens: number } | 'unknown' | 'not-observed';
  candidate: { totalTokens: number } | 'unknown' | 'not-observed';
  deltaTokens: number | 'unknown';
}

export interface ScenarioComparison {
  scenarioId: string;
  baselineVersion: string | 'missing';
  candidateVersion: string | 'missing';
  severity: ScenarioSeverity;
  baselineOutcome: ResultOutcome | 'missing';
  candidateOutcome: ResultOutcome | 'missing';
  status: ScenarioComparisonStatus;
  criticalRegression: boolean;
  reason?: string;
  metrics: {
    handoffCount: MetricDelta;
    humanInterventions: MetricDelta;
    durationMs: MetricDelta;
    tokenCostUsd: MetricDelta;
    skillResolution: SkillResolutionDelta;
  };
}

export interface SeverityBreakdown {
  total: number;
  improved: number;
  regressed: number;
  unchanged: number;
  incompatible: number;
}

export interface EvalRunComparison {
  schemaVersion: 1;
  verdict: ComparisonVerdict;
  compatible: boolean;
  incompatibilityReasons: string[];
  unknownValues: string[];
  criticalRegressions: ScenarioComparison[];
  aggregateScore: {
    baselinePassRate: number | 'unknown';
    candidatePassRate: number | 'unknown';
    deltaPassRate: number | 'unknown';
    improved: boolean;
  };
  provenance: {
    baseline: RunProvenanceSummary;
    candidate: RunProvenanceSummary;
  };
  metrics: {
    coverage: CoverageDelta;
    handoffs: MetricDelta;
    interventions: MetricDelta;
    latencyMs: MetricDelta;
    tokenUsage: TokenUsageDelta;
    costUsd: MetricDelta;
    skillResolution: SkillResolutionDelta;
  };
  bySeverity: Record<ScenarioSeverity, SeverityBreakdown>;
  scenarios: ScenarioComparison[];
}

export interface CompareRunRecordsOptions {
  scenarioSeverities?: Record<string, ScenarioSeverity>;
}

function isDecisiveOutcome(outcome: ResultOutcome): boolean {
  return outcome === 'pass' || outcome === 'fail';
}

function isPassingOutcome(outcome: ResultOutcome): boolean {
  return outcome === 'pass';
}

function extractProvenance(record: EvalRunRecord): RunProvenanceSummary {
  const modelVerified =
    record.modelVerification.status === 'verified' ||
    record.modelVerification.status === 'loopback-fixture';

  return {
    recordId: record.recordId,
    recordKind: record.recordKind,
    commit: record.repository.commit,
    harnessVersion: record.repository.harnessVersion,
    dirty: record.repository.dirty,
    host: record.hostEnvironment.host,
    hostVersion: record.hostEnvironment.hostVersion,
    os: record.hostEnvironment.os,
    networkEnforcement: record.hostEnvironment.networkEnforcement,
    hermetic: record.hostEnvironment.hermetic,
    configuration: {
      mode: record.runManifest.mode,
      roleSetup: record.runManifest.roleSetup,
      modelConfig: record.runManifest.modelConfig,
    },
    rubric: {
      id: record.runManifest.rubricId,
      version: record.runManifest.rubricVersion,
    },
    modelVerification: {
      status: record.modelVerification.status,
      observedRoleModels:
        modelVerified && record.modelVerification.observedRoleModels
          ? record.modelVerification.observedRoleModels
          : 'unknown',
    },
  };
}

function isMetricObserved(record: EvalRunRecord, metric: CoreMetricName): boolean {
  return record.metricObservation.observed.includes(metric);
}

function getScenarioMetricValue(
  record: EvalRunRecord,
  metric: CoreMetricName,
  result: EvalResult,
  extractor: (r: EvalResult) => number | undefined,
): number | 'unknown' | 'not-observed' {
  if (!isMetricObserved(record, metric)) {
    return 'not-observed';
  }
  const val = extractor(result);
  return typeof val === 'number' && Number.isFinite(val) ? val : 'unknown';
}

function computeAggregateNumber(
  record: EvalRunRecord,
  metric: CoreMetricName,
  extractor: (r: EvalResult) => number | undefined,
  includedScenarioIds: Set<string>,
): number | 'unknown' | 'not-observed' {
  if (!isMetricObserved(record, metric)) {
    return 'not-observed';
  }
  // validateRunRecord guarantees unique scenarioId in results.
  const filtered = record.results.filter((r) => includedScenarioIds.has(r.scenarioId));
  if (filtered.length === 0) {
    return 'unknown';
  }
  let total = 0;
  for (const r of filtered) {
    const val = extractor(r);
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      return 'unknown';
    }
    total += val;
  }
  return total;
}

function buildMetricDelta(
  baseline: number | 'unknown' | 'not-observed',
  candidate: number | 'unknown' | 'not-observed',
): MetricDelta {
  if (typeof baseline === 'number' && typeof candidate === 'number') {
    return { baseline, candidate, delta: candidate - baseline };
  }
  return { baseline, candidate, delta: 'unknown' };
}

function getScenarioSkillResolutionValue(
  result: EvalResult,
  status: SkillResolutionStatus,
): number | 'not-observed' {
  return result.metrics.skillResolution !== undefined
    ? result.metrics.skillResolution.counts[status]
    : 'not-observed';
}

function buildScenarioSkillResolutionDelta(
  base: EvalResult | undefined,
  cand: EvalResult | undefined,
): SkillResolutionDelta {
  const out = {} as SkillResolutionDelta;
  for (const status of SKILL_RESOLUTION_STATUSES) {
    out[status] = buildMetricDelta(
      base !== undefined ? getScenarioSkillResolutionValue(base, status) : 'unknown',
      cand !== undefined ? getScenarioSkillResolutionValue(cand, status) : 'unknown',
    );
  }
  return out;
}

function computeAggregateSkillResolutionSide(
  record: EvalRunRecord,
  executedComparableIds: Set<string>,
  comparableCount: number,
): Record<SkillResolutionStatus, number | 'unknown' | 'not-observed'> {
  const uniform = (val: 'unknown' | 'not-observed') =>
    Object.fromEntries(SKILL_RESOLUTION_STATUSES.map((s) => [s, val])) as Record<
      SkillResolutionStatus,
      'unknown' | 'not-observed'
    >;

  const filtered = record.results.filter((r) => executedComparableIds.has(r.scenarioId));
  if (filtered.length === 0) {
    if (
      comparableCount === 0 &&
      record.results.some((r) => r.metrics.skillResolution !== undefined)
    ) {
      return uniform('unknown');
    }
    return uniform('not-observed');
  }

  const totals: Record<SkillResolutionStatus, number> = {
    loaded: 0,
    fallback: 0,
    unavailable: 0,
    'not-applicable': 0,
  };
  for (const r of filtered) {
    const sr = r.metrics.skillResolution;
    if (sr === undefined) {
      return uniform('not-observed');
    }
    for (const status of SKILL_RESOLUTION_STATUSES) {
      totals[status] += sr.counts[status];
    }
  }
  return totals;
}

function extractCoverage(metric: RequirementCoverageMetric): CoverageDelta['baseline'] {
  if (metric.status !== 'measured') {
    return metric.status;
  }
  return { met: metric.met, total: metric.total, rate: metric.met / metric.total };
}

function extractTokenUsage(metric: TokenUsageMetric): TokenUsageDelta['baseline'] {
  if (metric.status !== 'measured') {
    return metric.status;
  }
  return { totalTokens: metric.inputTokens + metric.outputTokens };
}

// validateRunRecord guarantees unique scenarioId entries in results.
function indexResultsByScenario(results: EvalResult[]): Map<string, EvalResult> {
  const map = new Map<string, EvalResult>();
  for (const r of results) {
    map.set(r.scenarioId, r);
  }
  return map;
}

export function compareRunRecords(
  baselineInput: EvalRunRecord,
  candidateInput: EvalRunRecord,
  options: CompareRunRecordsOptions = {},
): EvalRunComparison {
  const baseline = validateRunRecord(baselineInput, 'baseline');
  const candidate = validateRunRecord(candidateInput, 'candidate');

  const baselineProv = extractProvenance(baseline);
  const candidateProv = extractProvenance(candidate);

  const runLevelIncompatibilityReasons: string[] = [];
  if (baseline.protocolVersion !== candidate.protocolVersion) {
    runLevelIncompatibilityReasons.push(
      `Protocol version mismatch: baseline=${baseline.protocolVersion}, candidate=${candidate.protocolVersion}`,
    );
  }
  if (baseline.hostEnvironment.host !== candidate.hostEnvironment.host) {
    runLevelIncompatibilityReasons.push(
      `Host mismatch: baseline=${baseline.hostEnvironment.host}, candidate=${candidate.hostEnvironment.host}`,
    );
  }
  if (baseline.runManifest.mode !== candidate.runManifest.mode) {
    runLevelIncompatibilityReasons.push(
      `Mode mismatch: baseline=${baseline.runManifest.mode}, candidate=${candidate.runManifest.mode}`,
    );
  }
  if (
    baselineProv.rubric.id !== candidateProv.rubric.id ||
    baselineProv.rubric.version !== candidateProv.rubric.version
  ) {
    runLevelIncompatibilityReasons.push(
      `Rubric mismatch: baseline=${baselineProv.rubric.id}@${baselineProv.rubric.version}, candidate=${candidateProv.rubric.id}@${candidateProv.rubric.version}`,
    );
  }
  const incompatibilityReasons: string[] = [...runLevelIncompatibilityReasons];

  const unknownValues: string[] = [];
  // Non-blocking warning: baselineRef mismatch is surfaced without altering verdict or exit code.
  if (candidate.baselineRef && candidate.baselineRef !== baseline.recordId) {
    unknownValues.push(
      `candidate.baselineRef mismatch (${candidate.baselineRef} !== ${baseline.recordId})`,
    );
  }
  for (const s of baseline.repeatability.scenarioSummaries) {
    if (!s.repeatable) {
      unknownValues.push(`baseline.repeatability.${s.scenarioId} (not repeatable; judged on repeat 1)`);
    }
  }
  for (const s of candidate.repeatability.scenarioSummaries) {
    if (!s.repeatable) {
      unknownValues.push(`candidate.repeatability.${s.scenarioId} (not repeatable; judged on repeat 1)`);
    }
  }
  if (baselineProv.modelVerification.observedRoleModels === 'unknown') {
    unknownValues.push(`baseline.modelVerification (${baseline.modelVerification.status})`);
  }
  if (candidateProv.modelVerification.observedRoleModels === 'unknown') {
    unknownValues.push(`candidate.modelVerification (${candidate.modelVerification.status})`);
  }
  for (const m of baseline.metricObservation.notObserved) {
    unknownValues.push(`baseline.metrics.${m} (not-observed)`);
  }
  for (const m of candidate.metricObservation.notObserved) {
    unknownValues.push(`candidate.metrics.${m} (not-observed)`);
  }

  const severities = options.scenarioSeverities ?? {};
  const baselineByScenario = indexResultsByScenario(baseline.results);
  const candidateByScenario = indexResultsByScenario(candidate.results);
  const allScenarioIds = Array.from(
    new Set([...baselineByScenario.keys(), ...candidateByScenario.keys()]),
  ).sort();

  const bySeverity: Record<ScenarioSeverity, SeverityBreakdown> = {
    critical: { total: 0, improved: 0, regressed: 0, unchanged: 0, incompatible: 0 },
    high: { total: 0, improved: 0, regressed: 0, unchanged: 0, incompatible: 0 },
    medium: { total: 0, improved: 0, regressed: 0, unchanged: 0, incompatible: 0 },
    low: { total: 0, improved: 0, regressed: 0, unchanged: 0, incompatible: 0 },
  };

  const scenarios: ScenarioComparison[] = [];
  const criticalRegressions: ScenarioComparison[] = [];

  for (const scenarioId of allScenarioIds) {
    const knownSeverity = severities[scenarioId];
    const severity: ScenarioSeverity = knownSeverity ?? 'medium';
    if (knownSeverity === undefined) {
      unknownValues.push(`scenario.${scenarioId}.severity (defaulted to medium)`);
    }
    const base = baselineByScenario.get(scenarioId);
    const cand = candidateByScenario.get(scenarioId);

    if (!base) {
      const c = cand!;
      const entry: ScenarioComparison = {
        scenarioId,
        baselineVersion: 'missing',
        candidateVersion: c.scenarioVersion,
        severity,
        baselineOutcome: 'missing',
        candidateOutcome: c.outcome,
        status: 'missing-in-baseline',
        criticalRegression: false,
        reason: 'Scenario present in candidate but missing in baseline',
        metrics: {
          handoffCount: buildMetricDelta(
            'unknown',
            getScenarioMetricValue(candidate, 'handoffCount', c, (r) => r.metrics.handoffCount),
          ),
          humanInterventions: buildMetricDelta(
            'unknown',
            getScenarioMetricValue(candidate, 'humanInterventions', c, (r) => r.metrics.humanInterventions),
          ),
          durationMs: buildMetricDelta(
            'unknown',
            getScenarioMetricValue(candidate, 'durationMs', c, (r) => r.durationMs),
          ),
          tokenCostUsd: buildMetricDelta(
            'unknown',
            getScenarioMetricValue(candidate, 'tokenCostUsd', c, (r) => r.metrics.tokenCostUsd),
          ),
          skillResolution: buildScenarioSkillResolutionDelta(undefined, c),
        },
      };
      scenarios.push(entry);
      bySeverity[severity].total += 1;
      bySeverity[severity].incompatible += 1;
      incompatibilityReasons.push(`${scenarioId}: missing in baseline`);
      continue;
    }

    if (!cand) {
      const criticalRegression = severity === 'critical' && base.outcome === 'pass';
      const entry: ScenarioComparison = {
        scenarioId,
        baselineVersion: base.scenarioVersion,
        candidateVersion: 'missing',
        severity,
        baselineOutcome: base.outcome,
        candidateOutcome: 'missing',
        status: 'missing-in-candidate',
        criticalRegression,
        reason: 'Scenario present in baseline but missing in candidate',
        metrics: {
          handoffCount: buildMetricDelta(
            getScenarioMetricValue(baseline, 'handoffCount', base, (r) => r.metrics.handoffCount),
            'unknown',
          ),
          humanInterventions: buildMetricDelta(
            getScenarioMetricValue(baseline, 'humanInterventions', base, (r) => r.metrics.humanInterventions),
            'unknown',
          ),
          durationMs: buildMetricDelta(
            getScenarioMetricValue(baseline, 'durationMs', base, (r) => r.durationMs),
            'unknown',
          ),
          tokenCostUsd: buildMetricDelta(
            getScenarioMetricValue(baseline, 'tokenCostUsd', base, (r) => r.metrics.tokenCostUsd),
            'unknown',
          ),
          skillResolution: buildScenarioSkillResolutionDelta(base, undefined),
        },
      };
      scenarios.push(entry);
      bySeverity[severity].total += 1;
      bySeverity[severity].incompatible += 1;
      incompatibilityReasons.push(`${scenarioId}: missing in candidate`);
      if (criticalRegression) {
        criticalRegressions.push(entry);
      }
      continue;
    }

    let status: ScenarioComparisonStatus = 'unchanged';
    let reason: string | undefined;
    let criticalRegression = false;

    if (base.scenarioVersion !== cand.scenarioVersion) {
      status = 'incompatible';
      reason = `Scenario version mismatch: baseline=${base.scenarioVersion}, candidate=${cand.scenarioVersion}`;
      incompatibilityReasons.push(`${scenarioId}: ${reason}`);
      if (severity === 'critical' && base.outcome === 'pass' && cand.outcome !== 'pass') {
        criticalRegression = true;
      }
    } else if (base.outcome === cand.outcome) {
      status = 'unchanged';
    } else if (!isDecisiveOutcome(base.outcome) || !isDecisiveOutcome(cand.outcome)) {
      status = 'incompatible';
      reason = `Non-decisive outcome transition: ${base.outcome} -> ${cand.outcome}`;
      incompatibilityReasons.push(`${scenarioId}: ${reason}`);
      if (severity === 'critical' && base.outcome === 'pass') {
        criticalRegression = true;
      }
    } else if (cand.outcome === 'pass' && base.outcome === 'fail') {
      status = 'improved';
    } else if (base.outcome === 'pass' && cand.outcome === 'fail') {
      status = 'regressed';
      if (severity === 'critical') {
        criticalRegression = true;
      }
    }

    const entry: ScenarioComparison = {
      scenarioId,
      baselineVersion: base.scenarioVersion,
      candidateVersion: cand.scenarioVersion,
      severity,
      baselineOutcome: base.outcome,
      candidateOutcome: cand.outcome,
      status,
      criticalRegression,
      ...(reason ? { reason } : {}),
      metrics: {
        handoffCount: buildMetricDelta(
          getScenarioMetricValue(baseline, 'handoffCount', base, (r) => r.metrics.handoffCount),
          getScenarioMetricValue(candidate, 'handoffCount', cand, (r) => r.metrics.handoffCount),
        ),
        humanInterventions: buildMetricDelta(
          getScenarioMetricValue(baseline, 'humanInterventions', base, (r) => r.metrics.humanInterventions),
          getScenarioMetricValue(candidate, 'humanInterventions', cand, (r) => r.metrics.humanInterventions),
        ),
        durationMs: buildMetricDelta(
          getScenarioMetricValue(baseline, 'durationMs', base, (r) => r.durationMs),
          getScenarioMetricValue(candidate, 'durationMs', cand, (r) => r.durationMs),
        ),
        tokenCostUsd: buildMetricDelta(
          getScenarioMetricValue(baseline, 'tokenCostUsd', base, (r) => r.metrics.tokenCostUsd),
          getScenarioMetricValue(candidate, 'tokenCostUsd', cand, (r) => r.metrics.tokenCostUsd),
        ),
        skillResolution: buildScenarioSkillResolutionDelta(base, cand),
      },
    };

    scenarios.push(entry);
    bySeverity[severity].total += 1;
    if (status === 'improved') bySeverity[severity].improved += 1;
    else if (status === 'regressed') bySeverity[severity].regressed += 1;
    else if (status === 'unchanged') bySeverity[severity].unchanged += 1;
    else bySeverity[severity].incompatible += 1;

    if (criticalRegression) {
      criticalRegressions.push(entry);
    }
  }

  const comparable = scenarios.filter(
    (s) => s.status === 'improved' || s.status === 'regressed' || s.status === 'unchanged',
  );
  // Exclude scenarios skipped on both sides from pass-rate denominators.
  const executedComparable = comparable.filter(
    (s) => !(s.baselineOutcome === 'skipped' && s.candidateOutcome === 'skipped'),
  );
  const comparableIds = new Set(comparable.map((s) => s.scenarioId));

  const baselinePassRate =
    executedComparable.length > 0
      ? executedComparable.filter((s) => s.baselineOutcome === 'pass').length /
        executedComparable.length
      : 'unknown';
  const candidatePassRate =
    executedComparable.length > 0
      ? executedComparable.filter((s) => s.candidateOutcome === 'pass').length /
        executedComparable.length
      : 'unknown';
  const deltaPassRate =
    typeof baselinePassRate === 'number' && typeof candidatePassRate === 'number'
      ? candidatePassRate - baselinePassRate
      : 'unknown';

  const baseCov = extractCoverage(baseline.supplementaryMetrics.requirementCoverage);
  const candCov = extractCoverage(candidate.supplementaryMetrics.requirementCoverage);
  const coverage: CoverageDelta = {
    baseline: baseCov,
    candidate: candCov,
    deltaRate:
      typeof baseCov === 'object' && typeof candCov === 'object'
        ? candCov.rate - baseCov.rate
        : 'unknown',
  };

  const baseTok = extractTokenUsage(baseline.supplementaryMetrics.tokenUsage);
  const candTok = extractTokenUsage(candidate.supplementaryMetrics.tokenUsage);
  const tokenUsage: TokenUsageDelta = {
    baseline: baseTok,
    candidate: candTok,
    deltaTokens:
      typeof baseTok === 'object' && typeof candTok === 'object'
        ? candTok.totalTokens - baseTok.totalTokens
        : 'unknown',
  };

  const handoffs = buildMetricDelta(
    computeAggregateNumber(baseline, 'handoffCount', (r) => r.metrics.handoffCount, comparableIds),
    computeAggregateNumber(candidate, 'handoffCount', (r) => r.metrics.handoffCount, comparableIds),
  );
  const interventions = buildMetricDelta(
    computeAggregateNumber(
      baseline,
      'humanInterventions',
      (r) => r.metrics.humanInterventions,
      comparableIds,
    ),
    computeAggregateNumber(
      candidate,
      'humanInterventions',
      (r) => r.metrics.humanInterventions,
      comparableIds,
    ),
  );
  const latencyMs = buildMetricDelta(
    computeAggregateNumber(baseline, 'durationMs', (r) => r.durationMs, comparableIds),
    computeAggregateNumber(candidate, 'durationMs', (r) => r.durationMs, comparableIds),
  );
  const costUsd = buildMetricDelta(
    computeAggregateNumber(baseline, 'tokenCostUsd', (r) => r.metrics.tokenCostUsd, comparableIds),
    computeAggregateNumber(candidate, 'tokenCostUsd', (r) => r.metrics.tokenCostUsd, comparableIds),
  );
  const executedComparableIds = new Set(executedComparable.map((s) => s.scenarioId));
  const baseSkillResolution = computeAggregateSkillResolutionSide(
    baseline,
    executedComparableIds,
    comparable.length,
  );
  const candSkillResolution = computeAggregateSkillResolutionSide(
    candidate,
    executedComparableIds,
    comparable.length,
  );
  if (baseSkillResolution.loaded === 'not-observed' || baseSkillResolution.loaded === 'unknown') {
    unknownValues.push(`baseline.metrics.skillResolution (${baseSkillResolution.loaded})`);
  }
  if (candSkillResolution.loaded === 'not-observed' || candSkillResolution.loaded === 'unknown') {
    unknownValues.push(`candidate.metrics.skillResolution (${candSkillResolution.loaded})`);
  }
  const skillResolution = {} as SkillResolutionDelta;
  for (const status of SKILL_RESOLUTION_STATUSES) {
    skillResolution[status] = buildMetricDelta(
      baseSkillResolution[status],
      candSkillResolution[status],
    );
  }

  if (comparable.length > 0 && executedComparable.length === 0) {
    incompatibilityReasons.push('No executed comparable scenarios (all skipped)');
  }
  const compatible = incompatibilityReasons.length === 0 && comparable.length > 0;
  // Verdict precedence:
  // 1. Run-level incompatibility (protocol/host/mode/rubric) -> inconclusive (even if criticalRegressions is non-empty, since runs are not comparable)
  // 2. Any critical regression -> critical-regression (takes precedence over scenario-level incompatibility)
  // 3. Scenario-level incompatibility, no comparable scenarios, or no executed comparable scenarios -> inconclusive
  // 4. Non-critical regression -> regression
  // 5. Improvement -> improvement
  // 6. Otherwise -> neutral
  let verdict: ComparisonVerdict;
  if (runLevelIncompatibilityReasons.length > 0) {
    verdict = 'inconclusive';
  } else if (criticalRegressions.length > 0) {
    verdict = 'critical-regression';
  } else if (!compatible || executedComparable.length === 0) {
    verdict = 'inconclusive';
  } else if (scenarios.some((s) => s.status === 'regressed')) {
    verdict = 'regression';
  } else if (
    scenarios.some((s) => s.status === 'improved') ||
    (typeof deltaPassRate === 'number' && deltaPassRate > 0)
  ) {
    verdict = 'improvement';
  } else {
    verdict = 'neutral';
  }

  return {
    schemaVersion: 1,
    verdict,
    compatible,
    incompatibilityReasons,
    unknownValues,
    criticalRegressions,
    aggregateScore: {
      baselinePassRate,
      candidatePassRate,
      deltaPassRate,
      improved: typeof deltaPassRate === 'number' && deltaPassRate > 0,
    },
    provenance: {
      baseline: baselineProv,
      candidate: candidateProv,
    },
    metrics: {
      coverage,
      handoffs,
      interventions,
      latencyMs,
      tokenUsage,
      costUsd,
      skillResolution,
    },
    bySeverity,
    scenarios,
  };
}

export function formatComparisonJson(comparison: EvalRunComparison): string {
  return `${JSON.stringify(comparison, null, 2)}\n`;
}

export function formatComparisonSummary(comparison: EvalRunComparison): string {
  const lines: string[] = [];
  lines.push(`# EDD Run Comparison: ${comparison.verdict.toUpperCase()}`);
  lines.push('');

  if (comparison.criticalRegressions.length > 0) {
    lines.push('## CRITICAL REGRESSIONS');
    if (comparison.aggregateScore.improved) {
      lines.push(
        '> [!WARNING] Critical regressions detected even though aggregate pass rate improved.',
      );
    }
    for (const cr of comparison.criticalRegressions) {
      lines.push(
        `- **${cr.scenarioId}** (${cr.severity}): ${cr.baselineOutcome} -> ${cr.candidateOutcome}`,
      );
    }
    lines.push('');
  }

  if (!comparison.compatible) {
    lines.push('## Incompatibility / Inconclusive Reasons');
    for (const reason of comparison.incompatibilityReasons) {
      lines.push(`- ${reason}`);
    }
    if (comparison.incompatibilityReasons.length === 0) {
      lines.push('- No comparable scenarios found between baseline and candidate.');
    }
    lines.push('');
  }

  lines.push('## Provenance');
  lines.push(
    `- **Baseline:** \`${comparison.provenance.baseline.recordId}\` (commit \`${comparison.provenance.baseline.commit}\`, host \`${comparison.provenance.baseline.host}@${comparison.provenance.baseline.hostVersion}\`, mode \`${comparison.provenance.baseline.configuration.mode}\`, rubric \`${comparison.provenance.baseline.rubric.id}@${comparison.provenance.baseline.rubric.version}\`, modelVerification \`${comparison.provenance.baseline.modelVerification.status}\`)`,
  );
  lines.push(
    `- **Candidate:** \`${comparison.provenance.candidate.recordId}\` (commit \`${comparison.provenance.candidate.commit}\`, host \`${comparison.provenance.candidate.host}@${comparison.provenance.candidate.hostVersion}\`, mode \`${comparison.provenance.candidate.configuration.mode}\`, rubric \`${comparison.provenance.candidate.rubric.id}@${comparison.provenance.candidate.rubric.version}\`, modelVerification \`${comparison.provenance.candidate.modelVerification.status}\`)`,
  );
  if (comparison.unknownValues.length > 0) {
    lines.push(`- **Unknown values:** ${comparison.unknownValues.join(', ')}`);
  }
  lines.push('');

  lines.push('## Aggregate & Metrics');
  const basePass =
    typeof comparison.aggregateScore.baselinePassRate === 'number'
      ? `${(comparison.aggregateScore.baselinePassRate * 100).toFixed(1)}%`
      : comparison.aggregateScore.baselinePassRate;
  const candPass =
    typeof comparison.aggregateScore.candidatePassRate === 'number'
      ? `${(comparison.aggregateScore.candidatePassRate * 100).toFixed(1)}%`
      : comparison.aggregateScore.candidatePassRate;
  lines.push(`- **Pass rate:** ${basePass} -> ${candPass}`);
  lines.push(
    `- **Handoffs:** ${comparison.metrics.handoffs.baseline} -> ${comparison.metrics.handoffs.candidate} (delta: ${comparison.metrics.handoffs.delta})`,
  );
  lines.push(
    `- **Interventions:** ${comparison.metrics.interventions.baseline} -> ${comparison.metrics.interventions.candidate} (delta: ${comparison.metrics.interventions.delta})`,
  );
  lines.push(
    `- **Latency (ms):** ${comparison.metrics.latencyMs.baseline} -> ${comparison.metrics.latencyMs.candidate} (delta: ${comparison.metrics.latencyMs.delta})`,
  );
  lines.push(
    `- **Cost (USD):** ${comparison.metrics.costUsd.baseline} -> ${comparison.metrics.costUsd.candidate} (delta: ${comparison.metrics.costUsd.delta})`,
  );
  const baseCov =
    typeof comparison.metrics.coverage.baseline === 'object'
      ? `${(comparison.metrics.coverage.baseline.rate * 100).toFixed(1)}% (${comparison.metrics.coverage.baseline.met}/${comparison.metrics.coverage.baseline.total})`
      : comparison.metrics.coverage.baseline;
  const candCov =
    typeof comparison.metrics.coverage.candidate === 'object'
      ? `${(comparison.metrics.coverage.candidate.rate * 100).toFixed(1)}% (${comparison.metrics.coverage.candidate.met}/${comparison.metrics.coverage.candidate.total})`
      : comparison.metrics.coverage.candidate;
  lines.push(
    `- **Coverage:** ${baseCov} -> ${candCov} (delta: ${comparison.metrics.coverage.deltaRate})`,
  );
  const baseTok =
    typeof comparison.metrics.tokenUsage.baseline === 'object'
      ? `${comparison.metrics.tokenUsage.baseline.totalTokens}`
      : comparison.metrics.tokenUsage.baseline;
  const candTok =
    typeof comparison.metrics.tokenUsage.candidate === 'object'
      ? `${comparison.metrics.tokenUsage.candidate.totalTokens}`
      : comparison.metrics.tokenUsage.candidate;
  lines.push(
    `- **Token usage:** ${baseTok} -> ${candTok} (delta: ${comparison.metrics.tokenUsage.deltaTokens})`,
  );
  const srParts = SKILL_RESOLUTION_STATUSES.map((status) => {
    const entry = comparison.metrics.skillResolution[status];
    return `${status}=${entry.baseline}->${entry.candidate} (delta: ${entry.delta})`;
  });
  lines.push(`- **Skill resolution:** ${srParts.join(', ')}`);
  lines.push('');

  lines.push('## By Severity');
  for (const sev of ['critical', 'high', 'medium', 'low'] as const) {
    const b = comparison.bySeverity[sev];
    if (b.total > 0) {
      lines.push(
        `- **${sev}:** total=${b.total}, improved=${b.improved}, regressed=${b.regressed}, unchanged=${b.unchanged}, incompatible=${b.incompatible}`,
      );
    }
  }
  lines.push('');

  lines.push('## Scenarios');
  for (const s of comparison.scenarios) {
    lines.push(
      `- \`${s.scenarioId}\` [${s.severity}]: ${s.baselineOutcome} -> ${s.candidateOutcome} (${s.status})${s.reason ? ` — ${s.reason}` : ''}`,
    );
  }

  return `${lines.join('\n')}\n`;
}
