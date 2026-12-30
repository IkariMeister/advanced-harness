import { createInterface } from 'node:readline/promises';
import { runInstallerFlow } from '../src/installer-flow.ts';
import type { Ask } from '../src/native-installer.ts';
import { askHostSelection } from '../src/host-registry.ts';
import { askModuleSelection, resolveInstallModules, validateInstallModuleSelection } from '../src/install-modules.ts';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('Usage: npm run harness:install -- [--host <opencode|claude-code|antigravity|codex|cursor|all>] [--scope project|global] [--project <directory>] [--config <file>] [--context <in-project Markdown>] [--opencode <CLI path>] [--preset <minimal|standard|custom>] [--modules <list>] [--profile <solo|8-role>]');
  console.log('Profiles (#281): 8-role (default, 8 agents) or solo (Claude Code project scope only, 1 session agent, 0 child roles). 5-role is not available on any host (needs #128, #129, #228).');
  console.log('Interactive native-agent installer. Preserves unrelated JSON/JSONC settings; writes only after confirmation.');
} else {
  const options: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (!flag || !['--scope', '--project', '--config', '--context', '--opencode', '--host', '--preset', '--modules', '--profile'].includes(flag) || !value || value.startsWith('--') || options[flag]) throw new Error('Unknown, duplicate, or incomplete option. Run --help.');
    options[flag] = value;
  }
  if (options['--scope'] && !['project', 'global'].includes(options['--scope'])) throw new Error('--scope must be project or global');
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Run this installer in an interactive terminal. No configuration was changed.');
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const ask: Ask = async (question, suggested) => (await terminal.question(`${question}${suggested ? ` [${suggested}]` : ''}: `)).trim();
  try {
    const host = options['--host'] ? options['--host'] : await askHostSelection(ask, 'opencode', message => console.error(message));
    const selectedModules = (options['--preset'] === 'custom' && !options['--modules'])
      ? await askModuleSelection(ask, undefined, message => console.error(message))
      : resolveInstallModules({ preset: options['--preset'], modules: options['--modules'] });
    const moduleCheck = validateInstallModuleSelection(selectedModules);
    if (!moduleCheck.ok) {
      for (const err of moduleCheck.errors) console.error(err);
      process.exitCode = 2;
    } else {
      process.exitCode = await runInstallerFlow({ ...(options['--scope'] ? { scope: options['--scope'] } : {}), ...(options['--project'] ? { project: options['--project'] } : {}), ...(options['--config'] ? { config: options['--config'] } : {}), ...(options['--context'] ? { context: options['--context'] } : {}), ...(options['--opencode'] ? { opencode: options['--opencode'] } : {}), ...(options['--profile'] ? { profile: options['--profile'] } : {}), preset: selectedModules.preset, ...(selectedModules.preset === 'custom' ? { modules: selectedModules.modules.length > 0 ? selectedModules.modules.join(',') : 'none' } : {}), host }, { ask, output: message => console.log(message), error: message => console.error(message) });
    }
  } finally { terminal.close(); }
}
