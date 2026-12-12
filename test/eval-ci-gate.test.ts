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
import { FORBIDDEN_FREE_TEXT_PATTERNS, loadRunRecord } from '../src/eval-run-record.ts';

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
    infraDurationMs?: number;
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
              durationMs:
                resOutcome === 'infrastructure_error' ? (options?.infraDurationMs ?? 0) : 0,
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

    const childEnv = { ...process.env };
    delete childEnv.GITHUB_STEP_SUMMARY;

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
      { encoding: 'utf8', env: childEnv },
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
      { encoding: 'utf8', env: childEnv },
    );
    assert.equal(badRun.status, 1);
    assert.ok(existsSync(join(badOutDir, 'gate-report.json')));
    const badReport = JSON.parse(readFileSync(join(badOutDir, 'gate-report.json'), 'utf8')) as {
      status: string;
    };
    assert.equal(badReport.status, 'gate-error');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('sanitizeFreeText redacts every FORBIDDEN_FREE_TEXT_PATTERNS shape plus private keys and GITHUB_TOKEN', () => {
  const samples: Array<[string, string]> = [
    ['unix /opt path', 'failed in /opt/hostedtoolcache/node/24/bin'],
    ['unix /var path', 'read /var/folders/xx/tmp.txt'],
    ['unix /root path', 'read /root/.ssh/id_rsa'],
    ['tilde path', 'read ~/.config/opencode/opencode.json'],
    ['file uri', 'see file:///Users/alice/secret.txt'],
    ['windows path', 'see C:\\Users\\alice\\secret.txt'],
    ['GITHUB_TOKEN', 'GITHUB_TOKEN=ghs_1234567890123456789012345'],
    ['GH_TOKEN arbitrary', 'GH_TOKEN=custom_nonstandard_val'],
    ['ANTHROPIC_API_KEY arbitrary', 'ANTHROPIC_API_KEY=custom_key_val'],
    ['AWS_SECRET_ACCESS_KEY', 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'],
    ['Authorization Basic header', 'Authorization: Basic dXNlcjpwYXNz'],
    ['Authorization token header', 'Authorization: token my_secret_tok'],
    ['PEM private key block', '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----'],
    ['Truncated PEM private key', '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA_TRUNCATED_BODY'],
    ['Slack token', 'xoxb-1234567890-1234567890-abcdef'],
    ['Google API key', 'AIzaSyD-123456789012345678901234567890'],
  ];

  for (const [label, sample] of samples) {
    const cleaned = sanitizeFreeText(sample);
    for (const { label: forbiddenLabel, pattern } of FORBIDDEN_FREE_TEXT_PATTERNS) {
      assert.equal(
        pattern.test(cleaned),
        false,
        `${label} still matched forbidden pattern ${forbiddenLabel}: ${cleaned}`,
      );
    }
    assert.doesNotMatch(cleaned, /MIIEvQIBADAN/, `${label} leaked PEM body`);
    assert.doesNotMatch(cleaned, /MIIEpAIBAAKCAQEA/, `${label} leaked truncated PEM body`);
    assert.doesNotMatch(cleaned, /dXNlcjpwYXNz/, `${label} leaked Basic auth credential`);
    assert.doesNotMatch(cleaned, /my_secret_tok/, `${label} leaked token auth credential`);
    assert.doesNotMatch(cleaned, /custom_nonstandard_val/, `${label} leaked GH_TOKEN`);
    assert.doesNotMatch(cleaned, /custom_key_val/, `${label} leaked ANTHROPIC_API_KEY`);
    assert.doesNotMatch(cleaned, /wJalrXUtnFEMI/, `${label} leaked AWS_SECRET_ACCESS_KEY`);
    assert.doesNotMatch(cleaned, /GITHUB_TOKEN=/, `${label} leaked GITHUB_TOKEN`);
  }
});

test('eval-ci-gate checks critical regression before non-repeatability, keeps eval-diff.json valid JSON, and publishes results on total outage', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'eval-ci-gate-r2-fixes-'));
  try {
    // Critical scenario fails on repeat 2 with repeatable: false -> must exit 2, not 5.
    const r2CritDir = createRunnerFixtureFromBaseline(join(tempRoot, 'r2-crit'), {
      overrideRepeat2Outcomes: { 'EDD-DEV-004': 'fail' },
      overrideReasons: { 'EDD-DEV-004': 'Windows path C:\\Users\\dev\\file.txt and /opt/tool/bin' },
      repeatable: false,
    });
    const r2CritOut = join(tempRoot, 'r2-crit-out');
    const r2CritResult = evaluateCiGate({
      runDir: r2CritDir,
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: { ...DEFAULT_METADATA, os: 'Windows (C:\\Users\\dev\\runner)' },
    });
    assert.equal(r2CritResult.report.status, 'critical-regression');
    assert.equal(r2CritResult.report.exitCode, 2);
    writeCiGateEvidenceBundle(r2CritOut, r2CritResult);
    // eval-diff.json carries provenance.os; must remain valid JSON and redact the Windows path (F14)
    const diffRaw = readFileSync(join(r2CritOut, 'eval-diff.json'), 'utf8');
    assert.doesNotMatch(diffRaw, /C:\\\\Users\\\\dev/);
    assert.doesNotThrow(() => JSON.parse(diffRaw));

    // All-infrastructure_error run with non-zero duration triggers validation failure yet still publishes per-repeat results (F15, F17)
    const outageDir = createRunnerFixtureFromBaseline(join(tempRoot, 'outage'), {
      overrideOutcomes: {
        'EDD-DEV-003': 'infrastructure_error',
        'EDD-DEV-004': 'infrastructure_error',
        'EDD-DEV-008': 'infrastructure_error',
        'EDD-DEV-010': 'infrastructure_error',
      },
      infraDurationMs: 250,
    });
    const outageOut = join(tempRoot, 'outage-out');
    const outageResult = evaluateCiGate({
      runDir: outageDir,
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
    });
    assert.equal(outageResult.report.status, 'infrastructure-failure');
    assert.equal(outageResult.report.exitCode, 4);
    assert.equal(outageResult.candidateRecord, null);
    assert.deepEqual(outageResult.report.criticalRegressions, []);
    assert.deepEqual(outageResult.report.regressions, []);
    writeCiGateEvidenceBundle(outageOut, outageResult);
    assert.ok(existsSync(join(outageOut, 'results', 'EDD-DEV-004', 'repeat-1.json')));
    assert.ok(existsSync(join(outageOut, 'results', 'EDD-DEV-004', 'repeat-2.json')));

    // runnerExit != 0 and repeat < 2 invariants
    const cleanDir = createRunnerFixtureFromBaseline(join(tempRoot, 'runner-exit'));
    const runnerExitResult = evaluateCiGate({
      runDir: cleanDir,
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
      runnerExit: 1,
    });
    assert.equal(runnerExitResult.report.status, 'infrastructure-failure');
    assert.equal(runnerExitResult.report.exitCode, 4);

    const repeat1Dir = createRunnerFixtureFromBaseline(join(tempRoot, 'repeat-1'), { repeat: 1 });
    const repeat1Result = evaluateCiGate({
      runDir: repeat1Dir,
      baselinePath: BASELINE_PATH,
      scenariosDir: SCENARIOS_DIR,
      metadata: DEFAULT_METADATA,
    });
    assert.equal(repeat1Result.report.status, 'infrastructure-failure');
    assert.equal(repeat1Result.report.exitCode, 4);
    assert.match(repeat1Result.report.reason, /repeat=1/);

    // CLI propagates exit code 2 without polluting GITHUB_STEP_SUMMARY (F20)
    const childEnv = { ...process.env };
    delete childEnv.GITHUB_STEP_SUMMARY;
    const cliCritRun = spawnSync(
      process.execPath,
      [
        resolve(REPO_ROOT, 'scripts/eval-ci-gate.ts'),
        '--run-dir',
        r2CritDir,
        '--out',
        join(tempRoot, 'cli-crit-out'),
      ],
      { encoding: 'utf8', env: childEnv },
    );
    assert.equal(cliCritRun.status, 2);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
