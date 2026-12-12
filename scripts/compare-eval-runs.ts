import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compareRunRecords,
  formatComparisonJson,
  formatComparisonSummary,
} from '../src/eval-compare.ts';
import type { ScenarioSeverity } from '../src/eval-contracts.ts';
import { loadRunRecord } from '../src/eval-run-record.ts';

const DEFAULT_CORPUS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../eval/corpus');

const USAGE =
  'Usage: node scripts/compare-eval-runs.ts <baseline.json> <candidate.json> [--format json|summary|both] [--scenarios <dir>] [--fail-on-regression] [--help]\n' +
  'Defaults: --scenarios resolves to eval/corpus (reads only id and severity from validation scenarios to classify critical regressions; comparison results must not be used to tune against them).\n' +
  'Exit codes: 0 = success (or improvement/neutral with --fail-on-regression), 1 = usage/validation error, 2 = regression/critical-regression/inconclusive (with --fail-on-regression)';

function loadCorpusSeverities(scenariosDir: string): Record<string, ScenarioSeverity> {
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

function main(): void {
  const args = process.argv.slice(2);
  let format: 'json' | 'summary' | 'both' = 'both';
  let scenariosDir = DEFAULT_CORPUS_DIR;
  let failOnRegression = false;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(`${USAGE}\n`);
      return;
    } else if (arg === '--format') {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        console.error('Error: Missing value for --format (expected json, summary, or both)');
        console.error(USAGE);
        process.exitCode = 1;
        return;
      }
      if (next === 'json' || next === 'summary' || next === 'both') {
        format = next;
      } else {
        console.error(`Error: Unsupported --format value: ${next}`);
        console.error(USAGE);
        process.exitCode = 1;
        return;
      }
      i += 1;
    } else if (arg === '--scenarios') {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        console.error('Error: Missing value for --scenarios <dir>');
        console.error(USAGE);
        process.exitCode = 1;
        return;
      }
      scenariosDir = resolve(next);
      i += 1;
    } else if (arg === '--fail-on-regression') {
      failOnRegression = true;
    } else if (arg.startsWith('--')) {
      console.error(`Error: Unknown flag: ${arg}`);
      console.error(USAGE);
      process.exitCode = 1;
      return;
    } else {
      positional.push(arg);
    }
  }

  if (positional.length !== 2) {
    console.error(
      `Error: Expected exactly 2 positional arguments (<baseline.json> <candidate.json>), got ${positional.length}`,
    );
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  const baselineArg = positional[0]!;
  const candidateArg = positional[1]!;

  const baseline = loadRunRecord(resolve(baselineArg));
  const candidate = loadRunRecord(resolve(candidateArg));
  const scenarioSeverities = loadCorpusSeverities(scenariosDir);
  const comparison = compareRunRecords(baseline, candidate, { scenarioSeverities });

  const defaultedSeverities = comparison.unknownValues.filter((u) =>
    u.includes('defaulted to medium'),
  );
  if (defaultedSeverities.length > 0) {
    console.error(`Warning: scenario severities defaulted to medium: ${defaultedSeverities.join(', ')}`);
  }
  const baselineRefMismatch = comparison.unknownValues.find((u) =>
    u.startsWith('candidate.baselineRef mismatch'),
  );
  if (baselineRefMismatch) {
    console.error(`Warning: ${baselineRefMismatch}`);
  }

  if (format === 'json') {
    process.stdout.write(formatComparisonJson(comparison));
  } else if (format === 'summary') {
    process.stdout.write(formatComparisonSummary(comparison));
  } else {
    process.stdout.write(formatComparisonSummary(comparison));
    process.stdout.write('\n---\n\n');
    process.stdout.write(formatComparisonJson(comparison));
  }

  if (
    failOnRegression &&
    (comparison.verdict === 'regression' ||
      comparison.verdict === 'critical-regression' ||
      comparison.verdict === 'inconclusive')
  ) {
    process.exitCode = 2;
  }
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Error: ${message}`);
  console.error(USAGE);
  process.exitCode = 1;
}
