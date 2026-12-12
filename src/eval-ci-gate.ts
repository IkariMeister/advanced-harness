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
  FORBIDDEN_FREE_TEXT_PATTERNS,
  loadRunRecord,
  validateRunRecord,
  type CoreMetricName,
  type EvalRunRecord,
} from './eval-run-record.ts';

export type GateStatus =
  | 'pass'
  | 'gate-error'
  | 'critical-regression'
  | 'regression'
  | 'infrastructure-failure'
  | 'inconclusive';

export const GATE_EXIT_CODES: Record<GateStatus, number> = {
  pass: 0,
  'gate-error': 1,
  'critical-regression': 2,
  regression: 3,
  'infrastructure-failure': 4,
  inconclusive: 5,
};

export interface RunnerSummaryDifference {
  repeat: number;
  path: string;
  first?: unknown;
  second?: unknown;
}

export interface RunnerSummaryScenario {
  scenarioId: string;
  scenarioVersion: string;
  bound: boolean;
  outcomes: ResultOutcome[];
  reason: string;
  repeatable: boolean;
  differences: RunnerSummaryDifference[];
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
  runnerExit?: number;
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
  allRepeatResults: Record<string, Record<number, EvalResult>>;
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

const SECRET_REDACTION_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g,
  /\bAuthorization:[^\r\n]+/gi,
  /\b(?:GITHUB_TOKEN|GH_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|[A-Z0-9_]*(?:API_KEY|SECRET(?:_[A-Z0-9_]+)?|TOKEN|PASSWORD))\s*[:=]\s*["']?[^\s"']+["']?/gi,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:api[_-]?key|secret|token|password)\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{8,}["']?/gi,
];

const PATH_REDACTION_PATTERNS: RegExp[] = [
  /file:\/\/[^\s"'`),;]+/gi,
  /(?:^|(?<=[\s"'`(=:\[]))\/(?:mnt|home|Users|tmp|root|var|private|opt)\/[^\s"'`),;]+/g,
  /(?:^|(?<=[\s"'`(=:\[]))~\/[^\s"'`),;]+/g,
  /(?:^|(?<=[\s"'`(=:\[]))(?:[A-Za-z]:(?:\\|\/)[^\s"'`),;]+|\\\\[^\\/\s]+\\[^\s"'`),;]+)/g,
];

/**
 * Redacts credential-like tokens and host-specific absolute paths from free text so
 * bundled evidence never leaks secrets or trips EvalRunRecord free-text hygiene checks.
 */
export function sanitizeFreeText(input: string): string {
  let out = input;
  for (const pattern of SECRET_REDACTION_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  for (const pattern of PATH_REDACTION_PATTERNS) {
    out = out.replace(pattern, '<path>');
  }
  for (const { pattern } of FORBIDDEN_FREE_TEXT_PATTERNS) {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
    out = out.replace(new RegExp(pattern.source, flags), '[REDACTED]');
  }
  return out;
}

export function sanitizeValue<T>(value: T): T {
  if (typeof value === 'string') {
    return sanitizeFreeText(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeValue(v);
    }
    return out as T;
  }
  return value;
}

function sanitizeSummaryForBundle(summary: RunnerSummary): RunnerSummary {
  const sanitized = sanitizeValue(summary);
  return {
    ...sanitized,
    scenarios: sanitized.scenarios.map((scenario) => ({
      ...scenario,
      differences: scenario.differences.map((diff) => ({
        repeat: diff.repeat,
        path: diff.path,
      })),
    })),
  };
}

function validateSummaryShape(raw: unknown): RunnerSummary {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('summary.json root must be an object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    throw new Error('summary.json schemaVersion must be 1');
  }
  if (typeof obj.runId !== 'string' || obj.runId.trim().length === 0) {
    throw new Error('summary.json runId must be a non-empty string');
  }
  if (typeof obj.createdAt !== 'string' || obj.createdAt.trim().length === 0) {
    throw new Error('summary.json createdAt must be a non-empty string');
  }
  if (obj.set !== 'development' && obj.set !== 'validation') {
    throw new Error('summary.json set must be "development" or "validation"');
  }
  if (typeof obj.repeat !== 'number' || !Number.isInteger(obj.repeat) || obj.repeat < 1) {
    throw new Error('summary.json repeat must be a positive integer');
  }
  if (obj.enforcement !== 'netns' && obj.enforcement !== 'none') {
    throw new Error('summary.json enforcement must be "netns" or "none"');
  }
  if (typeof obj.executed !== 'number' || !Number.isInteger(obj.executed) || obj.executed < 0) {
    throw new Error('summary.json executed must be a non-negative integer');
  }
  if (typeof obj.repeatable !== 'boolean') {
    throw new Error('summary.json repeatable must be a boolean');
  }
  if (obj.openCode === null || typeof obj.openCode !== 'object' || Array.isArray(obj.openCode)) {
    throw new Error('summary.json openCode must be an object');
  }
  const oc = obj.openCode as Record<string, unknown>;
  if (oc.status !== 'not-configured' && oc.status !== 'error' && oc.status !== 'ready') {
    throw new Error('summary.json openCode.status must be "not-configured", "error", or "ready"');
  }
  if (!Array.isArray(obj.scenarios)) {
    throw new Error('summary.json scenarios must be an array');
  }
  for (const s of obj.scenarios) {
    if (s === null || typeof s !== 'object' || Array.isArray(s)) {
      throw new Error('summary.json scenario entry must be an object');
    }
    const sc = s as Record<string, unknown>;
    if (
      typeof sc.scenarioId !== 'string' ||
      typeof sc.scenarioVersion !== 'string' ||
      typeof sc.bound !== 'boolean' ||
      !Array.isArray(sc.outcomes) ||
      typeof sc.reason !== 'string' ||
      typeof sc.repeatable !== 'boolean' ||
      !Array.isArray(sc.differences)
    ) {
      throw new Error(`summary.json scenario entry is malformed: ${String(sc.scenarioId ?? 'unknown')}`);
    }
  }
  return obj as unknown as RunnerSummary;
}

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
): { record: EvalRunRecord; allRepeatResults: Record<string, Record<number, EvalResult>> } {
  const results: EvalResult[] = [];
  const allRepeatResults: Record<string, Record<number, EvalResult>> = {};
  let firstManifest: EvalRunManifest | null = null;
  const scenarioSummaries: EvalRunRecord['repeatability']['scenarioSummaries'] = [];

  for (const scenario of summary.scenarios) {
    const repeat1Dir = join(runDir, scenario.scenarioId, '1');
    const manifestPath = join(repeat1Dir, 'run-manifest.json');
    const resultPath = join(repeat1Dir, 'result.json');
    if (!existsSync(manifestPath) || !existsSync(resultPath)) {
      throw new Error(
        `Missing repeat-1 manifest or result for scenario ${scenario.scenarioId}`,
      );
    }
    const manifest = sanitizeValue(
      JSON.parse(readFileSync(manifestPath, 'utf8')) as EvalRunManifest,
    );
    const repeat1Result = sanitizeValue(
      JSON.parse(readFileSync(resultPath, 'utf8')) as EvalResult,
    );
    if (firstManifest === null) {
      firstManifest = manifest;
    }
    results.push(repeat1Result);

    const repeatDurationsMs: number[] = [];
    const perRepeat: Record<number, EvalResult> = {};
    for (let r = 1; r <= summary.repeat; r += 1) {
      const rResultPath = join(runDir, scenario.scenarioId, String(r), 'result.json');
      if (!existsSync(rResultPath)) {
        throw new Error(
          `Missing repeat-${r} result for scenario ${scenario.scenarioId}`,
        );
      }
      const rResult = sanitizeValue(
        JSON.parse(readFileSync(rResultPath, 'utf8')) as EvalResult,
      );
      perRepeat[r] = rResult;
      repeatDurationsMs.push(typeof rResult.durationMs === 'number' ? rResult.durationMs : 0);
    }
    allRepeatResults[scenario.scenarioId] = perRepeat;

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
      : summary.openCode.status === 'not-configured'
        ? 'not-configured'
        : 'error';

  const hermetic = summary.enforcement === 'netns';
  const hasMeasuredOutcome = results.some((r) => r.outcome === 'pass' || r.outcome === 'fail');

  const hostNotes =
    hasMeasuredOutcome && summary.openCode.status === 'ready'
      ? 'Deterministic CI evaluation run against the loopback model fixture with no model credentials.'
      : summary.openCode.status === 'not-configured'
        ? 'OpenCode was not configured; no scenarios executed.'
        : summary.openCode.status === 'error'
          ? `OpenCode availability check failed: ${sanitizeFreeText(summary.openCode.reason)}`
          : 'No scenarios produced a pass or fail outcome.';

  const manifestRoleModels =
    combinedManifest.modelConfig &&
    typeof combinedManifest.modelConfig === 'object' &&
    'roleModels' in combinedManifest.modelConfig &&
    combinedManifest.modelConfig.roleModels &&
    typeof combinedManifest.modelConfig.roleModels === 'object'
      ? (combinedManifest.modelConfig.roleModels as Record<string, string>)
      : undefined;

  const modelVerification: EvalRunRecord['modelVerification'] =
    hasMeasuredOutcome && summary.openCode.status === 'ready'
      ? {
          status: 'loopback-fixture',
          evidence:
            'OpenCode ran against the local 127.0.0.1 loopback model fixture (provider harness-loopback). Requests are attributed by bare model ID only; no live model inference, entitlement, or token cost was executed.',
          ...(manifestRoleModels ? { observedRoleModels: { ...manifestRoleModels } } : {}),
        }
      : {
          status: 'loopback-fixture',
          evidence:
            summary.openCode.status === 'not-configured'
              ? 'OpenCode was not configured; no loopback fixture requests were executed.'
              : summary.openCode.status === 'error'
                ? `OpenCode did not run (${sanitizeFreeText(summary.openCode.reason)}).`
                : 'No scenarios produced a pass or fail outcome; loopback fixture execution not verified.',
        };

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
      executedBy: sanitizeFreeText(metadata.executedBy),
      executionKind: 'ci-automated',
      ...(metadata.ciRunRef ? { ciRunRef: sanitizeFreeText(metadata.ciRunRef) } : {}),
    },
    hostEnvironment: {
      host: combinedManifest.host,
      hostVersion,
      os: sanitizeFreeText(metadata.os),
      networkEnforcement: summary.enforcement,
      hermetic,
      notes: hostNotes,
    },
    modelVerification,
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

  return { record: validateRunRecord(record), allRepeatResults };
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
        reason: sanitizeFreeText(
          `Infrastructure failure: evaluation runner summary not found at ${summaryPath}`,
        ),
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
      allRepeatResults: {},
    };
  }

  let summary: RunnerSummary;
  try {
    const parsed = JSON.parse(readFileSync(summaryPath, 'utf8')) as unknown;
    summary = validateSummaryShape(parsed);
  } catch (error) {
    const message = sanitizeFreeText(error instanceof Error ? error.message : String(error));
    return {
      report: {
        schemaVersion: 1,
        status: 'infrastructure-failure',
        exitCode: GATE_EXIT_CODES['infrastructure-failure'],
        reason: `Infrastructure failure: invalid or malformed runner summary (${message})`,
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
      allRepeatResults: {},
    };
  }

  let candidateRecord: EvalRunRecord | null = null;
  let comparison: EvalRunComparison | null = null;
  let allRepeatResults: Record<string, Record<number, EvalResult>> = {};
  let assemblyError: string | null = null;

  // Collect sanitized per-repeat results independently so total outages still publish evidence.
  for (const scenario of summary.scenarios) {
    const perRepeat: Record<number, EvalResult> = {};
    for (let r = 1; r <= summary.repeat; r += 1) {
      const rResultPath = join(resolvedRunDir, scenario.scenarioId, String(r), 'result.json');
      if (existsSync(rResultPath)) {
        try {
          perRepeat[r] = sanitizeValue(
            JSON.parse(readFileSync(rResultPath, 'utf8')) as EvalResult,
          );
        } catch {
          // Ignore malformed individual repeat file here; assembly will surface the error.
        }
      }
    }
    if (Object.keys(perRepeat).length > 0) {
      allRepeatResults[scenario.scenarioId] = perRepeat;
    }
  }

  try {
    const assembled = assembleCandidateRunRecord(resolvedRunDir, summary, baseline, options.metadata);
    candidateRecord = assembled.record;
    allRepeatResults = assembled.allRepeatResults;
    comparison = compareRunRecords(baseline, candidateRecord, { scenarioSeverities });
  } catch (error) {
    assemblyError = sanitizeFreeText(error instanceof Error ? error.message : String(error));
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
      allRepeatResults,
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
        reason: `Infrastructure failure: OpenCode binary check failed (${sanitizeFreeText(summary.openCode.reason)})`,
        baselineRef: baseline.recordId,
        runId: summary.runId,
        executedScenarios: summary.executed,
        totalScenarios: summary.scenarios.length,
        repeatCount: summary.repeat,
        repeatable: summary.repeatable,
        criticalRegressions: [],
        regressions: [],
        infrastructureErrors: infraErrorScenarios.length > 0 ? infraErrorScenarios : ['opencode-error'],
        comparisonVerdict: comparison?.verdict ?? null,
      },
      summary,
      candidateRecord,
      comparison,
      allRepeatResults,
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
        criticalRegressions: [],
        regressions: [],
        infrastructureErrors: infraErrorScenarios,
        comparisonVerdict: comparison?.verdict ?? null,
      },
      summary,
      candidateRecord,
      comparison,
      allRepeatResults,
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
        criticalRegressions: [],
        regressions: [],
        infrastructureErrors: ['zero-executed'],
        comparisonVerdict: comparison?.verdict ?? null,
      },
      summary,
      candidateRecord,
      comparison,
      allRepeatResults,
    };
  }

  // Enforce CI invariants: development set, netns isolation, and repeat >= 2.
  const ciInvariantViolations: string[] = [];
  if (summary.set !== 'development') {
    ciInvariantViolations.push(`set=${summary.set} (expected development)`);
  }
  if (summary.enforcement !== 'netns') {
    ciInvariantViolations.push(`enforcement=${summary.enforcement} (expected netns)`);
  }
  if (summary.repeat < 2) {
    ciInvariantViolations.push(`repeat=${summary.repeat} (expected >= 2)`);
  }
  if (ciInvariantViolations.length > 0) {
    return {
      report: {
        schemaVersion: 1,
        status: 'infrastructure-failure',
        exitCode: GATE_EXIT_CODES['infrastructure-failure'],
        reason: `Infrastructure failure: CI gate invariants not met (${ciInvariantViolations.join('; ')})`,
        baselineRef: baseline.recordId,
        runId: summary.runId,
        executedScenarios: summary.executed,
        totalScenarios: summary.scenarios.length,
        repeatCount: summary.repeat,
        repeatable: summary.repeatable,
        criticalRegressions: [],
        regressions: [],
        infrastructureErrors: ['ci-invariant-violation'],
        comparisonVerdict: comparison?.verdict ?? null,
      },
      summary,
      candidateRecord,
      comparison,
      allRepeatResults,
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
      allRepeatResults,
    };
  }

  // Check regressions (including across all repeats) before non-repeatability inconclusive so a
  // critical regression or second-repeat failure is never downgraded to exit 5.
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
      allRepeatResults,
    };
  }

  const nonPassingBound = summary.scenarios
    .filter((s) => s.bound && s.outcomes.some((o) => o !== 'pass'))
    .map((s) => s.scenarioId);
  const failedCriticalBound = nonPassingBound.filter((id) => scenarioSeverities[id] === 'critical');
  if (failedCriticalBound.length > 0) {
    return {
      report: {
        schemaVersion: 1,
        status: 'critical-regression',
        exitCode: GATE_EXIT_CODES['critical-regression'],
        reason: `Critical regression: bound scenario(s) did not pass across all repeats (${failedCriticalBound.join(', ')})`,
        baselineRef: baseline.recordId,
        runId: summary.runId,
        executedScenarios: summary.executed,
        totalScenarios: summary.scenarios.length,
        repeatCount: summary.repeat,
        repeatable: summary.repeatable,
        criticalRegressions: failedCriticalBound,
        regressions: nonPassingBound,
        infrastructureErrors: [],
        comparisonVerdict: comparison.verdict,
      },
      summary,
      candidateRecord,
      comparison,
      allRepeatResults,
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
        criticalRegressions: [],
        regressions,
        infrastructureErrors: [],
        comparisonVerdict: comparison.verdict,
      },
      summary,
      candidateRecord,
      comparison,
      allRepeatResults,
    };
  }

  if (nonPassingBound.length > 0) {
    return {
      report: {
        schemaVersion: 1,
        status: 'regression',
        exitCode: GATE_EXIT_CODES.regression,
        reason: `Regression: bound scenario(s) did not pass across all repeats (${nonPassingBound.join(', ')})`,
        baselineRef: baseline.recordId,
        runId: summary.runId,
        executedScenarios: summary.executed,
        totalScenarios: summary.scenarios.length,
        repeatCount: summary.repeat,
        repeatable: summary.repeatable,
        criticalRegressions: [],
        regressions: nonPassingBound,
        infrastructureErrors: [],
        comparisonVerdict: comparison.verdict,
      },
      summary,
      candidateRecord,
      comparison,
      allRepeatResults,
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
        criticalRegressions: [],
        regressions: [],
        infrastructureErrors: [],
        comparisonVerdict: comparison.verdict,
      },
      summary,
      candidateRecord,
      comparison,
      allRepeatResults,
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
        reason: `Inconclusive comparison: ${sanitizeFreeText(details)}`,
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
      allRepeatResults,
    };
  }

  if (options.runnerExit !== undefined && options.runnerExit !== 0) {
    return {
      report: {
        schemaVersion: 1,
        status: 'infrastructure-failure',
        exitCode: GATE_EXIT_CODES['infrastructure-failure'],
        reason: `Infrastructure failure: evaluation runner exited with non-zero status ${options.runnerExit}`,
        baselineRef: baseline.recordId,
        runId: summary.runId,
        executedScenarios: summary.executed,
        totalScenarios: summary.scenarios.length,
        repeatCount: summary.repeat,
        repeatable: summary.repeatable,
        criticalRegressions: [],
        regressions: [],
        infrastructureErrors: [`runner-exit-${options.runnerExit}`],
        comparisonVerdict: comparison.verdict,
      },
      summary,
      candidateRecord,
      comparison,
      allRepeatResults,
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
    allRepeatResults,
  };
}

export function formatGateSummaryMarkdown(result: CiGateExecutionResult): string {
  const { report, comparison } = result;
  const lines: string[] = [
    '# Deterministic Evaluation CI Gate',
    '',
    `- **Gate status:** \`${report.status}\` (exit code \`${report.exitCode}\`)`,
    `- **Reason:** ${sanitizeFreeText(report.reason)}`,
    `- **Baseline:** \`${sanitizeFreeText(report.baselineRef)}\``,
    `- **Run ID:** ${report.runId ? `\`${sanitizeFreeText(report.runId)}\`` : 'none'}`,
    `- **Executed scenarios:** ${report.executedScenarios} / ${report.totalScenarios} (repeat ${report.repeatCount}, repeatable: ${report.repeatable ? 'yes' : 'no'})`,
  ];

  if (report.criticalRegressions.length > 0) {
    lines.push(
      `- **Critical regressions:** ${report.criticalRegressions.map((id) => `\`${sanitizeFreeText(id)}\``).join(', ')}`,
    );
  }
  if (report.infrastructureErrors.length > 0) {
    lines.push(
      `- **Infrastructure errors:** ${report.infrastructureErrors.map((id) => `\`${sanitizeFreeText(id)}\``).join(', ')}`,
    );
  }

  if (comparison !== null) {
    lines.push('', '---', '', sanitizeFreeText(formatComparisonSummary(comparison)));
  }

  return `${lines.join('\n')}\n`;
}

export function writeCiGateEvidenceBundle(outDir: string, result: CiGateExecutionResult): void {
  const resolvedOut = resolve(outDir);
  mkdirSync(resolvedOut, { recursive: true });

  const sanitizedReport = sanitizeValue(result.report);
  writeFileSync(
    join(resolvedOut, 'gate-report.json'),
    `${JSON.stringify(sanitizedReport, null, 2)}\n`,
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
      `${JSON.stringify(sanitizeSummaryForBundle(result.summary), null, 2)}\n`,
      'utf8',
    );
  }

  if (result.candidateRecord !== null) {
    const sanitizedRecord = sanitizeValue(result.candidateRecord);
    writeFileSync(
      join(resolvedOut, 'candidate-run-record.json'),
      `${JSON.stringify(sanitizedRecord, null, 2)}\n`,
      'utf8',
    );
    writeFileSync(
      join(resolvedOut, 'run-manifest.json'),
      `${JSON.stringify(sanitizedRecord.runManifest, null, 2)}\n`,
      'utf8',
    );
  }

  if (Object.keys(result.allRepeatResults).length > 0) {
    const resultsDir = join(resolvedOut, 'results');
    mkdirSync(resultsDir, { recursive: true });
    for (const [scenarioId, repeats] of Object.entries(result.allRepeatResults)) {
      const scenarioDir = join(resultsDir, scenarioId);
      mkdirSync(scenarioDir, { recursive: true });
      for (const [repeatNum, repeatResult] of Object.entries(repeats)) {
        writeFileSync(
          join(scenarioDir, `repeat-${repeatNum}.json`),
          `${JSON.stringify(sanitizeValue(repeatResult), null, 2)}\n`,
          'utf8',
        );
      }
    }
  }

  if (result.comparison !== null) {
    writeFileSync(
      join(resolvedOut, 'eval-diff.json'),
      formatComparisonJson(sanitizeValue(result.comparison)),
      'utf8',
    );
  }
}
