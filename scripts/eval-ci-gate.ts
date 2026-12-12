import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluateCiGate,
  formatGateSummaryMarkdown,
  sanitizeFreeText,
  writeCiGateEvidenceBundle,
  type CiGateExecutionResult,
} from '../src/eval-ci-gate.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_BASELINE = resolve(REPO_ROOT, 'eval/baselines/eight-role-opencode-deterministic.json');
const DEFAULT_SCENARIOS = resolve(REPO_ROOT, 'eval/corpus');

const USAGE = `Usage: node scripts/eval-ci-gate.ts --run-dir <dir> --out <dir> [options]

Evaluates a deterministic runner output directory against the committed eight-role baseline,
writes a secret-free evidence bundle, and exits with a distinct status code:
  0  pass (neutral or improvement, repeatable, no infrastructure errors)
  1  CLI usage or unexpected error
  2  critical-regression
  3  regression (non-critical)
  4  infrastructure-failure (OpenCode error, infrastructure_error, 0 executed, CI invariant violation, or missing summary)
  5  inconclusive (non-repeatable or incompatible comparison)

Options:
  --run-dir <dir>          Runner output directory (<out>/<runId> or parent <out>) (required)
  --out <dir>              Evidence bundle output directory (required)
  --baseline <file>        Baseline run-record JSON (default: eval/baselines/eight-role-opencode-deterministic.json)
  --scenarios <dir>        Scenario corpus directory for severity lookup (default: eval/corpus)
  --commit <sha>           Repository commit SHA (default: GITHUB_SHA or git rev-parse HEAD)
  --harness-version <ver>  Harness version (default: package.json version)
  --dirty                  Mark repository as dirty (default: auto-detected via git status)
  --os <label>             Host OS description (default: RUNNER_OS or process.platform)
  --executed-by <label>    Runner identity (default: GitHub Actions CI)
  --ci-run-ref <ref>       CI run reference (default: GITHUB_RUN_ID when set)
  --runner-exit <n>        Exit code returned by eval:opencode (optional)
  --summary-out <file>     Append Markdown summary to file (default: GITHUB_STEP_SUMMARY when set)
  -h, --help               Show this help message`;

function detectCommit(): string {
  const envSha = process.env.GITHUB_SHA?.trim();
  if (envSha && /^[0-9a-f]{7,40}$/i.test(envSha)) {
    return envSha.toLowerCase();
  }
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (/^[0-9a-f]{7,40}$/i.test(out)) {
      return out.toLowerCase();
    }
  } catch {
    // Fall through to placeholder commit when git is unavailable.
  }
  return '0000000';
}

function detectDirty(): boolean {
  try {
    const out = execFileSync('git', ['status', '--porcelain'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

function detectHarnessVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as {
      version?: unknown;
    };
    if (typeof pkg.version === 'string' && pkg.version.trim().length > 0) {
      return pkg.version.trim();
    }
  } catch {
    // Ignore read error.
  }
  return '0.0.0-unknown';
}

function main(): void {
  const args = process.argv.slice(2);
  let runDir: string | undefined;
  let outDir: string | undefined;
  let baselinePath = DEFAULT_BASELINE;
  let scenariosDir = DEFAULT_SCENARIOS;
  let commit: string | undefined;
  let harnessVersion: string | undefined;
  let dirtyExplicit = false;
  let osLabel: string | undefined;
  let executedBy = 'GitHub Actions CI';
  let ciRunRef = process.env.GITHUB_RUN_ID?.trim() || undefined;
  let runnerExit: number | undefined;
  let summaryOut = process.env.GITHUB_STEP_SUMMARY?.trim() || undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(`${USAGE}\n`);
      return;
    }
    if (arg === '--dirty') {
      dirtyExplicit = true;
      continue;
    }
    const next = args[i + 1];
    if (!next || next.startsWith('--')) {
      console.error(`Error: Missing value for ${arg}`);
      console.error(USAGE);
      process.exitCode = 1;
      return;
    }
    i += 1;
    switch (arg) {
      case '--run-dir':
        runDir = next;
        break;
      case '--out':
        outDir = next;
        break;
      case '--baseline':
        baselinePath = resolve(next);
        break;
      case '--scenarios':
        scenariosDir = resolve(next);
        break;
      case '--commit':
        commit = next;
        break;
      case '--harness-version':
        harnessVersion = next;
        break;
      case '--os':
        osLabel = next;
        break;
      case '--executed-by':
        executedBy = next;
        break;
      case '--ci-run-ref':
        ciRunRef = next;
        break;
      case '--runner-exit': {
        if (!/^[0-9]+$/.test(next)) {
          console.error(`Error: --runner-exit must be a non-negative integer, got: ${next}`);
          process.exitCode = 1;
          return;
        }
        runnerExit = Number(next);
        break;
      }
      case '--summary-out':
        summaryOut = next;
        break;
      default:
        console.error(`Error: Unknown option: ${arg}`);
        console.error(USAGE);
        process.exitCode = 1;
        return;
    }
  }

  if (!runDir || !outDir) {
    console.error('Error: Both --run-dir <dir> and --out <dir> are required.');
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  let result: CiGateExecutionResult;
  try {
    result = evaluateCiGate({
      runDir,
      baselinePath,
      scenariosDir,
      metadata: {
        commit: commit ?? detectCommit(),
        harnessVersion: harnessVersion ?? detectHarnessVersion(),
        dirty: dirtyExplicit || detectDirty(),
        os:
          osLabel ??
          (process.env.RUNNER_OS ? `${process.env.RUNNER_OS} (${process.platform})` : process.platform),
        executedBy,
        ...(ciRunRef ? { ciRunRef } : {}),
      },
      ...(runnerExit !== undefined ? { runnerExit } : {}),
    });
  } catch (error) {
    const message = sanitizeFreeText(error instanceof Error ? error.message : String(error));
    result = {
      report: {
        schemaVersion: 1,
        status: 'infrastructure-failure',
        exitCode: 1,
        reason: `CI gate error: ${message}`,
        baselineRef: 'unknown',
        runId: null,
        executedScenarios: 0,
        totalScenarios: 0,
        repeatCount: 0,
        repeatable: false,
        criticalRegressions: [],
        regressions: [],
        infrastructureErrors: ['gate-error'],
        comparisonVerdict: null,
      },
      summary: null,
      candidateRecord: null,
      comparison: null,
      allRepeatResults: {},
    };
  }

  writeCiGateEvidenceBundle(outDir, result);
  const markdown = formatGateSummaryMarkdown(result);
  process.stdout.write(markdown);

  if (summaryOut) {
    appendFileSync(summaryOut, `${markdown}\n`, 'utf8');
  }

  process.exitCode = result.report.exitCode;
}

try {
  main();
} catch (error) {
  const message = sanitizeFreeText(error instanceof Error ? error.message : String(error));
  console.error(`Error: ${message}`);
  process.exitCode = 1;
}
