import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  compareRunRecords,
  formatComparisonJson,
  formatComparisonSummary,
  type EvalRunComparison,
} from './eval-compare.ts';
import type {
  EvalResult,
  EvalRunManifest,
  ResultOutcome,
  ScenarioSeverity,
} from './eval-contracts.ts';
import {
  loadRunRecord,
  validateRunRecord,
  type CoreMetricName,
  type EvalRunRecord,
} from './eval-run-record.ts';

export type GateStatus =
  | 'pass'
  | 'critical-regression'
  | 'regression'
  | 'infrastructure-failure'
  | 'inconclusive';

export const GATE_EXIT_CODES: Record<GateStatus, number> = {
  pass: 0,
  'critical-regression': 2,
  regression: 3,
  'infrastructure-failure': 4,
  inconclusive: 5,
};

export interface RunnerSummaryScenario {
  scenarioId: string;
  scenarioVersion: string;
  bound: boolean;
  outcomes: ResultOutcome[];
  reason: string;
  repeatable: boolean;
  differences: Array<{ repeat: number; path: string }>;
}

export interface RunnerSummary {
  schemaVersion: 1;
  runId: string;
  createdAt: string;
  set: 'development' | 'validation';
  holdout: boolean;
  repeat: number;
  openCode:
    | { status: 'not-configured' }
    | { status: 'error'; reason: string }
    | { status: 'ready'; version: string };
  enforcement: 'netns' | 'none';
  scenarios: RunnerSummaryScenario[];
  executed: number;
  repeatable: boolean;
  exitCode: 0 | 1;
}

export interface CandidateMetadata {
  commit: string;
  harnessVersion: string;
  dirty: boolean;
  os: string;
  executedBy: string;
  ciRunRef?: string;
}

export interface CiGateOptions {
  runDir: string;
  baselinePath: string;
  scenariosDir: string;
  metadata: CandidateMetadata;
}

export interface CiGateReport {
  schemaVersion: 1;
  status: GateStatus;
  exitCode: number;
  reason: string;
  baselineRef: string;
  runId: string | null;
  executedScenarios: number;
  totalScenarios: number;
  repeatCount: number;
  repeatable: boolean;
  criticalRegressions: string[];
  regressions: string[];
  infrastructureErrors: string[];
  comparisonVerdict: EvalRunComparison['verdict'] | null;
}

export interface CiGateExecutionResult {
  report: CiGateReport;
  summary: RunnerSummary | null;
  candidateRecord: EvalRunRecord | null;
  comparison: EvalRunComparison | null;
}

const MEASURED_CORE_METRICS: CoreMetricName[] = [
  'handoffCount',
  'roleTransitions',
  'skillsInvoked',
  'durationMs',
];

const NOT_OBSERVED_CORE_METRICS: CoreMetricName[] = [
  'humanInterventions',
  'permissionAmbiguities',
  'reviewDetectedDefects',
  'escapedDefects',
  'tokenCostUsd',
];

export function loadCorpusSeverities(scenariosDir: string): Record<string, ScenarioSeverity> {
  if (!existsSync(scenariosDir)) {
    throw new Error(`Scenarios directory does not exist: ${scenariosDir}`);
  }
  const severities: Record<string, ScenarioSeverity> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        const parsed = JSON.parse(readFileSync(fullPath, 'utf8')) as {
          id?: unknown;
          severity?: unknown;
        };
        if (
          typeof parsed.id === 'string' &&
          (parsed.severity === 'critical' ||
            parsed.severity === 'high' ||
            parsed.severity === 'medium' ||
            parsed.severity === 'low')
        ) {
          severities[parsed.id] = parsed.severity;
        }
      }
    }
  };
  walk(scenariosDir);
  if (Object.keys(severities).length === 0) {
    throw new Error(`No scenario severities found in: ${scenariosDir}`);
  }
  return severities;
}

/**
 * Resolves a run directory. Accepts either the `<out>/<runId>` directory directly
 * (containing `summary.json`) or the parent `<out>` directory when it contains a single
 * `run-*` subdirectory with `summary.json`.
 */
export function resolveRunDirectory(inputDir: string): string {
  const resolved = resolve(inputDir);
  if (existsSync(join(resolved, 'summary.json'))) {
    return resolved;
  }
  if (!existsSync(resolved)) {
    return resolved;
  }
  const entries = readdirSync(resolved, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(resolved, entry.name, 'summary.json')))
    .map((entry) => join(resolved, entry.name));
  if (entries.length === 1) {
    return entries[0]!;
  }
  return resolved;
}

export function assembleCandidateRunRecord(
  runDir: string,
  summary: RunnerSummary,
  baseline: EvalRunRecord,
  metadata: CandidateMetadata,
): EvalRunRecord {
  const results: EvalResult[] = [];
  let firstManifest: EvalRunManifest | null = null;
  const scenarioSummaries: EvalRunRecord['repeatability']['scenarioSummaries'] = [];

  for (const scenario of summary.scenarios) {
    const repeat1Dir = join(runDir, scenario.scenarioId, '1');
    const manifestPath = join(repeat1Dir, 'run-manifest.json');
    const resultPath = join(repeat1Dir, 'result.json');
    if (!existsSync(manifestPath) || !existsSync(resultPath)) {
      throw new Error(
        `Missing repeat-1 manifest or result for scenario ${scenario.scenarioId} under ${repeat1Dir}`,
      );
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as EvalRunManifest;
    const repeat1Result = JSON.parse(readFileSync(resultPath, 'utf8')) as EvalResult;
    if (firstManifest === null) {
      firstManifest = manifest;
    }
    results.push(repeat1Result);

    const repeatDurationsMs: number[] = [];
    for (let r = 1; r <= summary.repeat; r += 1) {
      const rResultPath = join(runDir, scenario.scenarioId, String(r), 'result.json');
      if (existsSync(rResultPath)) {
        const rResult = JSON.parse(readFileSync(rResultPath, 'utf8')) as EvalResult;
        repeatDurationsMs.push(typeof rResult.durationMs === 'number' ? rResult.durationMs : 0);
      } else {
        repeatDurationsMs.push(0);
      }
    }

    scenarioSummaries.push({
      scenarioId: scenario.scenarioId,
      scenarioVersion: scenario.scenarioVersion,
      bound: scenario.bound,
      outcomes: scenario.outcomes,
      repeatable: scenario.repeatable,
      differenceCount: scenario.differences.length,
      repeatDurationsMs,
    });
  }

  if (firstManifest === null) {
    throw new Error('Runner summary contains no scenarios');
  }

  const combinedManifest: EvalRunManifest = {
    ...firstManifest,
    runId: summary.runId,
    createdAt: summary.createdAt,
    scenarioIds: summary.scenarios.map((s) => s.scenarioId),
  };

  const hostVersion =
    summary.openCode.status === 'ready'
      ? summary.openCode.version
      : baseline.hostEnvironment.hostVersion;

  const hermetic = summary.enforcement === 'netns';

  const hasMeasuredOutcome = results.some((r) => r.outcome === 'pass' || r.outcome === 'fail');

  const record: EvalRunRecord = {
    schemaVersion: 1,
    recordId: `ci-${summary.runId}`,
    protocolVersion: baseline.protocolVersion,
    recordKind: 'candidate',
    baselineRef: baseline.recordId,
    repository: {
      commit: metadata.commit,
      harnessVersion: metadata.harnessVersion,
      dirty: metadata.dirty,
    },
    runner: {
      executedBy: metadata.executedBy,
      executionKind: 'ci-automated',
      ...(metadata.ciRunRef ? { ciRunRef: metadata.ciRunRef } : {}),
    },
    hostEnvironment: {
      host: combinedManifest.host,
      hostVersion,
      os: metadata.os,
      networkEnforcement: summary.enforcement,
      hermetic,
      notes: 'Deterministic CI evaluation run against the loopback model fixture with no model credentials.',
    },
    modelVerification: {
      status: 'loopback-fixture',
      evidence:
        'OpenCode ran against the local 127.0.0.1 loopback model fixture (provider harness-loopback). Requests are attributed by bare model ID only; no live model inference, entitlement, or token cost was executed.',
      observedRoleModels: {
        lead: 'lead',
        operator: 'operator',
        external: 'external',
        researcher: 'researcher',
        planner: 'planner',
        implementer: 'implementer',
        reviewer: 'reviewer',
        qa: 'qa',
      },
    },
    taskClassification: {
      taskClasses: baseline.taskClassification.taskClasses,
      taskCriteria: [
        'Run the deterministic development scenario suite in CI without model credentials and compare against the committed eight-role baseline.',
      ],
      methodologyMode: 'unspecified',
      rigor: 'standard',
    },
    runManifest: combinedManifest,
    repeatability: {
      repeatCount: summary.repeat,
      allRepeatable: summary.repeatable,
      executedScenarios: summary.executed,
      totalScenarios: summary.scenarios.length,
      scenarioSummaries,
    },
    results,
    metricObservation: hasMeasuredOutcome
      ? {
          observed: MEASURED_CORE_METRICS,
          notObserved: NOT_OBSERVED_CORE_METRICS,
        }
      : {
          observed: [],
          notObserved: [...MEASURED_CORE_METRICS, ...NOT_OBSERVED_CORE_METRICS],
        },
    supplementaryMetrics: {
      requirementCoverage: {
        status: 'not-observed',
        note: 'Deterministic loopback fixture does not measure live requirement coverage.',
      },
      reworkCycles: {
        status: 'not-observed',
        note: 'Deterministic loopback fixture replays fixed turns.',
      },
      planDriftCount: {
        status: 'not-observed',
        note: 'Deterministic loopback fixture cannot drift autonomously from a plan.',
      },
      contextReconstructionCount: {
        status: 'not-observed',
        note: 'Context reconstruction requires live multi-turn role sessions.',
      },
      evidenceQuality: {
        status: 'not-observed',
        note: 'Live Reviewer judgement quality is not measured in deterministic mode.',
      },
      tokenUsage: {
        status: 'not-observed',
        note: 'Loopback model fixture performs no live token accounting or billing.',
      },
      plannedApprovalGates: {
        status: 'not-observed',
        note: 'Conversational approval gates are not exercised interactively in headless CI runs.',
      },
    },
    limitations: [
      'Scripted loopback replies prove host plumbing, installed prompt/policy delivery, and deterministic handoff/transition counts; they do not prove live model quality or entitlement.',
      'Validation corpus scenarios (eval/corpus/validation/) are held out and not executed by the CI gate.',
    ],
    waivers: [],
  };

  return validateRunRecord(record);
}

export function evaluateCiGate(options: CiGateOptions): CiGateExecutionResult {
  const baseline = loadRunRecord(resolve(options.baselinePath));
  const scenarioSeverities = loadCorpusSeverities(resolve(options.scenariosDir));
  const resolvedRunDir = resolveRunDirectory(options.runDir);
  const summaryPath = join(resolvedRunDir, 'summary.json');

  if (!existsSync(summaryPath)) {
    return {
      report: {
        schemaVersion: 1,
        status: 'infrastructure-failure',
        exitCode: GATE_EXIT_CODES['infrastructure-failure'],
        reason: `Infrastructure failure: evaluation runner summary not found at ${summaryPath}`,
        baselineRef: baseline.recordId,
        runId: null,
        executedScenarios: 0,
        totalScenarios: 0,
        repeatCount: 0,
        repeatable: false,
        criticalRegressions: [],
        regressions: [],
        infrastructureErrors: ['missing-summary'],
        comparisonVerdict: null,
      },
      summary: null,
      candidateRecord: null,
      comparison: null,
    };
  }

  let summary: RunnerSummary;
  try {
    summary = JSON.parse(readFileSync(summaryPath, 'utf8')) as RunnerSummary;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      report: {
        schemaVersion: 1,
        status: 'infrastructure-failure',
        exitCode: GATE_EXIT_CODES['infrastructure-failure'],
        reason: `Infrastructure failure: could not parse runner summary (${message})`,
        baselineRef: baseline.recordId,
        runId: null,
        executedScenarios: 0,
        totalScenarios: 0,
        repeatCount: 0,
        repeatable: false,
        criticalRegressions: [],
        regressions: [],
        infrastructureErrors: ['invalid-summary-json'],
        comparisonVerdict: null,
      },
      summary: null,
      candidateRecord: null,
      comparison: null,
    };
  }

  let candidateRecord: EvalRunRecord | null = null;
  let comparison: EvalRunComparison | null = null;
  let assemblyError: string | null = null;

  try {
    candidateRecord = assembleCandidateRunRecord(resolvedRunDir, summary, baseline, options.metadata);
    comparison = compareRunRecords(baseline, candidateRecord, { scenarioSeverities });
  } catch (error) {
    assemblyError = error instanceof Error ? error.message : String(error);
  }

  const infraErrorScenarios = summary.scenarios
    .filter((s) => s.outcomes.includes('infrastructure_error'))
    .map((s) => s.scenarioId);

  if (assemblyError !== null) {
    return {
      report: {
        schemaVersion: 1,
        status: 'infrastructure-failure',
        exitCode: GATE_EXIT_CODES['infrastructure-failure'],
        reason: `Infrastructure failure: could not assemble or validate candidate run record (${assemblyError})`,
        baselineRef: baseline.recordId,
        runId: summary.runId,
        executedScenarios: summary.executed,
        totalScenarios: summary.scenarios.length,
        repeatCount: summary.repeat,
        repeatable: summary.repeatable,
        criticalRegressions: [],
        regressions: [],
        infrastructureErrors: ['candidate-assembly-error', ...infraErrorScenarios],
        comparisonVerdict: null,
      },
      summary,
      candidateRecord: null,
      comparison: null,
    };
  }

  const criticalRegressions = (comparison?.scenarios ?? [])
    .filter((s) => s.criticalRegression)
    .map((s) => s.scenarioId);
  const regressions = (comparison?.scenarios ?? [])
    .filter((s) => s.status === 'regressed')
    .map((s) => s.scenarioId);

  if (summary.openCode.status === 'error') {
    return {
      report: {
        schemaVersion: 1,
        status: 'infrastructure-failure',
        exitCode: GATE_EXIT_CODES['infrastructure-failure'],
        reason: `Infrastructure failure: OpenCode binary check failed (${summary.openCode.reason})`,
        baselineRef: baseline.recordId,
        runId: summary.runId,
        executedScenarios: summary.executed,
        totalScenarios: summary.scenarios.length,
        repeatCount: summary.repeat,
        repeatable: summary.repeatable,
        criticalRegressions,
        regressions,
        infrastructureErrors: infraErrorScenarios.length > 0 ? infraErrorScenarios : ['opencode-error'],
        comparisonVerdict: comparison?.verdict ?? null,
      },
      summary,
      candidateRecord,
      comparison,
    };
  }

  if (infraErrorScenarios.length > 0) {
    return {
      report: {
        schemaVersion: 1,
        status: 'infrastructure-failure',
        exitCode: GATE_EXIT_CODES['infrastructure-failure'],
        reason: `Infrastructure failure: ${infraErrorScenarios.length} scenario(s) reported infrastructure_error (${infraErrorScenarios.join(', ')})`,
        baselineRef: baseline.recordId,
        runId: summary.runId,
        executedScenarios: summary.executed,
        totalScenarios: summary.scenarios.length,
        repeatCount: summary.repeat,
        repeatable: summary.repeatable,
        criticalRegressions,
        regressions,
        infrastructureErrors: infraErrorScenarios,
        comparisonVerdict: comparison?.verdict ?? null,
      },
      summary,
      candidateRecord,
      comparison,
    };
  }

  if (summary.executed === 0) {
    const detail =
      summary.openCode.status === 'not-configured'
        ? 'OpenCode not configured'
        : 'no bound scenarios executed';
    return {
      report: {
        schemaVersion: 1,
        status: 'infrastructure-failure',
        exitCode: GATE_EXIT_CODES['infrastructure-failure'],
        reason: `Infrastructure failure: 0 of ${summary.scenarios.length} scenarios executed (${detail})`,
        baselineRef: baseline.recordId,
        runId: summary.runId,
        executedScenarios: summary.executed,
        totalScenarios: summary.scenarios.length,
        repeatCount: summary.repeat,
        repeatable: summary.repeatable,
        criticalRegressions,
        regressions,
        infrastructureErrors: ['zero-executed'],
        comparisonVerdict: comparison?.verdict ?? null,
      },
      summary,
      candidateRecord,
      comparison,
    };
  }

  if (!summary.repeatable) {
    const nonRepeatable = summary.scenarios
      .filter((s) => !s.repeatable)
      .map((s) => s.scenarioId);
    return {
      report: {
        schemaVersion: 1,
        status: 'inconclusive',
        exitCode: GATE_EXIT_CODES.inconclusive,
        reason: `Inconclusive: non-repeatable deterministic run for scenario(s): ${nonRepeatable.join(', ')}`,
        baselineRef: baseline.recordId,
        runId: summary.runId,
        executedScenarios: summary.executed,
        totalScenarios: summary.scenarios.length,
        repeatCount: summary.repeat,
        repeatable: false,
        criticalRegressions,
        regressions,
        infrastructureErrors: [],
        comparisonVerdict: comparison?.verdict ?? null,
      },
      summary,
      candidateRecord,
      comparison,
    };
  }

  if (comparison === null) {
    return {
      report: {
        schemaVersion: 1,
        status: 'infrastructure-failure',
        exitCode: GATE_EXIT_CODES['infrastructure-failure'],
        reason: 'Infrastructure failure: comparison did not produce a result',
        baselineRef: baseline.recordId,
        runId: summary.runId,
        executedScenarios: summary.executed,
        totalScenarios: summary.scenarios.length,
        repeatCount: summary.repeat,
        repeatable: summary.repeatable,
        criticalRegressions: [],
        regressions: [],
        infrastructureErrors: ['missing-comparison'],
        comparisonVerdict: null,
      },
      summary,
      candidateRecord,
      comparison: null,
    };
  }

  if (comparison.verdict === 'critical-regression') {
    return {
      report: {
        schemaVersion: 1,
        status: 'critical-regression',
        exitCode: GATE_EXIT_CODES['critical-regression'],
        reason: `Critical regression detected in scenario(s): ${criticalRegressions.join(', ')}`,
        baselineRef: baseline.recordId,
        runId: summary.runId,
        executedScenarios: summary.executed,
        totalScenarios: summary.scenarios.length,
        repeatCount: summary.repeat,
        repeatable: summary.repeatable,
        criticalRegressions,
        regressions,
        infrastructureErrors: [],
        comparisonVerdict: comparison.verdict,
      },
      summary,
      candidateRecord,
      comparison,
    };
  }

  if (comparison.verdict === 'regression') {
    return {
      report: {
        schemaVersion: 1,
        status: 'regression',
        exitCode: GATE_EXIT_CODES.regression,
        reason: `Non-critical regression detected in scenario(s): ${regressions.join(', ')}`,
        baselineRef: baseline.recordId,
        runId: summary.runId,
        executedScenarios: summary.executed,
        totalScenarios: summary.scenarios.length,
        repeatCount: summary.repeat,
        repeatable: summary.repeatable,
        criticalRegressions,
        regressions,
        infrastructureErrors: [],
        comparisonVerdict: comparison.verdict,
      },
      summary,
      candidateRecord,
      comparison,
    };
  }

  if (comparison.verdict === 'inconclusive') {
    const details =
      comparison.incompatibilityReasons.length > 0
        ? comparison.incompatibilityReasons.join('; ')
        : 'baseline comparison returned inconclusive';
    return {
      report: {
        schemaVersion: 1,
        status: 'inconclusive',
        exitCode: GATE_EXIT_CODES.inconclusive,
        reason: `Inconclusive comparison: ${details}`,
        baselineRef: baseline.recordId,
        runId: summary.runId,
        executedScenarios: summary.executed,
        totalScenarios: summary.scenarios.length,
        repeatCount: summary.repeat,
        repeatable: summary.repeatable,
        criticalRegressions,
        regressions,
        infrastructureErrors: [],
        comparisonVerdict: comparison.verdict,
      },
      summary,
      candidateRecord,
      comparison,
    };
  }

  return {
    report: {
      schemaVersion: 1,
      status: 'pass',
      exitCode: GATE_EXIT_CODES.pass,
      reason: `Pass: ${summary.executed} of ${summary.scenarios.length} development scenarios executed and repeated cleanly; baseline comparison verdict is ${comparison.verdict}.`,
      baselineRef: baseline.recordId,
      runId: summary.runId,
      executedScenarios: summary.executed,
      totalScenarios: summary.scenarios.length,
      repeatCount: summary.repeat,
      repeatable: summary.repeatable,
      criticalRegressions: [],
      regressions: [],
      infrastructureErrors: [],
      comparisonVerdict: comparison.verdict,
    },
    summary,
    candidateRecord,
    comparison,
  };
}

export function formatGateSummaryMarkdown(result: CiGateExecutionResult): string {
  const { report, comparison } = result;
  const lines: string[] = [
    '# Deterministic Evaluation CI Gate',
    '',
    `- **Gate status:** \`${report.status}\` (exit code \`${report.exitCode}\`)`,
    `- **Reason:** ${report.reason}`,
    `- **Baseline:** \`${report.baselineRef}\``,
    `- **Run ID:** ${report.runId ? `\`${report.runId}\`` : 'none'}`,
    `- **Executed scenarios:** ${report.executedScenarios} / ${report.totalScenarios} (repeat ${report.repeatCount}, repeatable: ${report.repeatable ? 'yes' : 'no'})`,
  ];

  if (report.criticalRegressions.length > 0) {
    lines.push(`- **Critical regressions:** ${report.criticalRegressions.map((id) => `\`${id}\``).join(', ')}`);
  }
  if (report.infrastructureErrors.length > 0) {
    lines.push(`- **Infrastructure errors:** ${report.infrastructureErrors.map((id) => `\`${id}\``).join(', ')}`);
  }

  if (comparison !== null) {
    lines.push('', '---', '', formatComparisonSummary(comparison));
  }

  return `${lines.join('\n')}\n`;
}

export function writeCiGateEvidenceBundle(outDir: string, result: CiGateExecutionResult): void {
  const resolvedOut = resolve(outDir);
  mkdirSync(resolvedOut, { recursive: true });

  writeFileSync(
    join(resolvedOut, 'gate-report.json'),
    `${JSON.stringify(result.report, null, 2)}\n`,
    'utf8',
  );
  writeFileSync(
    join(resolvedOut, 'eval-diff.md'),
    formatGateSummaryMarkdown(result),
    'utf8',
  );

  if (result.summary !== null) {
    writeFileSync(
      join(resolvedOut, 'summary.json'),
      `${JSON.stringify(result.summary, null, 2)}\n`,
      'utf8',
    );
  }

  if (result.candidateRecord !== null) {
    writeFileSync(
      join(resolvedOut, 'candidate-run-record.json'),
      `${JSON.stringify(result.candidateRecord, null, 2)}\n`,
      'utf8',
    );
    writeFileSync(
      join(resolvedOut, 'run-manifest.json'),
      `${JSON.stringify(result.candidateRecord.runManifest, null, 2)}\n`,
      'utf8',
    );
    const resultsDir = join(resolvedOut, 'results');
    mkdirSync(resultsDir, { recursive: true });
    for (const scenarioResult of result.candidateRecord.results) {
      writeFileSync(
        join(resultsDir, `${scenarioResult.scenarioId}.json`),
        `${JSON.stringify(scenarioResult, null, 2)}\n`,
        'utf8',
      );
    }
  }

  if (result.comparison !== null) {
    writeFileSync(
      join(resolvedOut, 'eval-diff.json'),
      formatComparisonJson(result.comparison),
      'utf8',
    );
  }
}
