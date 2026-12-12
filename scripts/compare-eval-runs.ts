import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  compareRunRecords,
  formatComparisonJson,
  formatComparisonSummary,
} from '../src/eval-compare.ts';
import type { ScenarioSeverity } from '../src/eval-contracts.ts';
import { loadRunRecord } from '../src/eval-run-record.ts';

function loadCorpusSeverities(scenariosDir: string): Record<string, ScenarioSeverity> {
  const severities: Record<string, ScenarioSeverity> = {};
  if (!existsSync(scenariosDir)) {
    return severities;
  }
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
  return severities;
}

function main(): void {
  const args = process.argv.slice(2);
  let format: 'json' | 'summary' | 'both' = 'both';
  const positional: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--format') {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('Missing value for --format (expected json, summary, or both)');
      }
      if (next === 'json' || next === 'summary' || next === 'both') {
        format = next;
      } else {
        throw new Error(`Unsupported --format value: ${next}`);
      }
      i += 1;
    } else {
      const arg = args[i];
      if (arg !== undefined) {
        positional.push(arg);
      }
    }
  }

  const baselineArg = positional[0];
  const candidateArg = positional[1];
  if (!baselineArg || !candidateArg) {
    console.error(
      'Usage: node scripts/compare-eval-runs.ts <baseline.json> <candidate.json> [--format json|summary|both]',
    );
    process.exitCode = 1;
    return;
  }

  const baseline = loadRunRecord(resolve(baselineArg));
  const candidate = loadRunRecord(resolve(candidateArg));
  const scenarioSeverities = loadCorpusSeverities(resolve(process.cwd(), 'eval/scenarios'));
  const comparison = compareRunRecords(baseline, candidate, { scenarioSeverities });

  if (format === 'json') {
    process.stdout.write(formatComparisonJson(comparison));
  } else if (format === 'summary') {
    process.stdout.write(formatComparisonSummary(comparison));
  } else {
    process.stdout.write(formatComparisonSummary(comparison));
    process.stdout.write('\n---\n\n');
    process.stdout.write(formatComparisonJson(comparison));
  }
}

main();
