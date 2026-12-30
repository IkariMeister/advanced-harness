import { createInterface } from 'node:readline/promises';
import { runUpdateFlow } from '../src/update-cli-flow.ts';
import type { Ask } from '../src/native-installer.ts';
import { askHostSelection } from '../src/host-registry.ts';
import { resolveInstallModules, validateInstallModuleSelection } from '../src/install-modules.ts';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('Usage: npm run harness:update -- [--host <opencode|claude-code|antigravity|codex|cursor|all>] [--scope project|global] [--project <directory>] [--config <file>] [--context <in-project Markdown>] [--opencode <CLI path>] [--preset <minimal|standard|custom>] [--modules <list>] [--profile <solo|8-role>] [--check-remote] [--change-shared-locations]');
  console.log('Update never prompts for a profile: the recorded profile is kept. A differing --profile exits 2 with no writes (switching is not supported yet).');
  console.log('Safe harness update workflow. Discovers newer versions, previews prompt & permission updates, preserves customizations, and records recovery receipts.');
  console.log('Valid saved worktree and shared MEMORY.md locations are not asked about again; --change-shared-locations reopens those prompts.');
} else {
  const options: Record<string, string | boolean> = {};
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--check-remote') {
      options['--check-remote'] = true;
      continue;
    }
    if (flag === '--change-shared-locations') {
      options['--change-shared-locations'] = true;
      continue;
    }
    const value = args[index + 1];
    if (!flag || !['--scope', '--project', '--config', '--context', '--opencode', '--host', '--preset', '--modules', '--profile'].includes(flag) || !value || value.startsWith('--') || options[flag]) {
      throw new Error('Unknown, duplicate, or incomplete option. Run --help.');
    }
    options[flag] = value;
    index++;
  }
  if (options['--scope'] && !['project', 'global'].includes(String(options['--scope']))) {
    throw new Error('--scope must be project or global');
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Run this update command in an interactive terminal. No configuration was changed.');
  }
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const ask: Ask = async (question, suggested) => (await terminal.question(`${question}${suggested ? ` [${suggested}]` : ''}: `)).trim();
  try {
    const host = options['--host'] ? String(options['--host']) : await askHostSelection(ask, 'opencode', message => console.error(message));
    const hasExplicitModuleFlags = options['--preset'] !== undefined || options['--modules'] !== undefined;
    const deferCustomPrompt = options['--preset'] === 'custom' && !options['--modules'];
    const selectedModules = (!deferCustomPrompt && hasExplicitModuleFlags)
      ? resolveInstallModules({ preset: options['--preset'] ? String(options['--preset']) : undefined, modules: options['--modules'] ? String(options['--modules']) : undefined })
      : undefined;
    const moduleCheck = selectedModules ? validateInstallModuleSelection(selectedModules) : { ok: true, errors: [] as string[], warnings: [] as string[] };
    if (!moduleCheck.ok) {
      for (const err of moduleCheck.errors) console.error(err);
      process.exitCode = 2;
    } else {
      process.exitCode = await runUpdateFlow(
        {
          ...(options['--scope'] ? { scope: String(options['--scope']) } : {}),
          ...(options['--project'] ? { project: String(options['--project']) } : {}),
          ...(options['--config'] ? { config: String(options['--config']) } : {}),
          ...(options['--context'] ? { context: String(options['--context']) } : {}),
          ...(options['--opencode'] ? { opencode: String(options['--opencode']) } : {}),
          ...(options['--profile'] ? { profile: String(options['--profile']) } : {}),
          ...(deferCustomPrompt ? { preset: 'custom' } : selectedModules ? { preset: selectedModules.preset } : {}),
          ...(selectedModules?.preset === 'custom' ? { modules: selectedModules.modules.length > 0 ? selectedModules.modules.join(',') : 'none' } : {}),
          ...(options['--check-remote'] ? { checkRemote: true } : {}),
          ...(options['--change-shared-locations'] ? { changeSharedLocations: true } : {}),
          host
        },
        {
          ask,
          output: message => console.log(message),
          error: message => console.error(message)
        }
      );
    }
  } finally {
    terminal.close();
  }
}
