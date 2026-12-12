import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  compareRunRecords,
  formatComparisonJson,
  formatComparisonSummary,
} from '../src/eval-compare.ts';
import type { EvalRunRecord } from '../src/eval-run-record.ts';

function main(): void {
  const args = process.argv.slice(2);
  let format: 'json' | 'summary' | 'both' = 'both';
  const positional: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--format' && args[i + 1]) {
      const next = args[i + 1];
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

  const baseline = JSON.parse(readFileSync(resolve(baselineArg), 'utf8')) as EvalRunRecord;
  const candidate = JSON.parse(readFileSync(resolve(candidateArg), 'utf8')) as EvalRunRecord;
  const comparison = compareRunRecords(baseline, candidate);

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
