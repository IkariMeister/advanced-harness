import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { chooseConfiguration, discoverConfigurations, loadNativeDefinitions, parseConfiguration, projectConfiguration } from './native-installer.ts';
import { deployPrompts, planPromptDeployment, type PromptDeployDependencies, type PromptDeploymentPlan } from './prompt-deployment.ts';
import type { NativeDefinition } from './native-installer.ts';
import { PREFLIGHT_RUNTIME_MANIFEST_PATH } from './preflight-runtime.ts';
import { preflightRuntimeStatus, resolveOpenCodePreflightCommand } from './preflight-runtime-install.ts';
import { discoverReceiptChain, isLineageReceipt } from './receipt-lineage.ts';
import { isPreviousNpmPreflightRule } from './role-definitions.ts';

export interface PromptDeploymentFlowOptions { scope?: string; project?: string; config?: string }
export interface PromptDeploymentFlowDependencies {
  ask(question: string, defaultValue?: string): Promise<string>;
  output(message: string): void;
  error?(message: string): void;
  cwd?: string;
  home?: string;
  xdgConfigHome?: string;
  environment?: NodeJS.ProcessEnv;
  definitionsDirectory?: string;
  loadDefinitions?: (directory: string, preflightCommand?: string) => Record<string, NativeDefinition>;
  deploy?: typeof deployPrompts;
  deployDependencies?: PromptDeployDependencies;
}

export async function runPromptDeploymentFlow(options: PromptDeploymentFlowOptions, deps: PromptDeploymentFlowDependencies): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const home = deps.home ?? homedir();
  const env = deps.environment ?? process.env;
  const ask = deps.ask;
  const reportError = deps.error ?? deps.output;
  let scope = options.scope;
  while (!scope || !['project', 'global'].includes(scope)) scope = (await ask('Deploy scope: project or global', 'project')) || 'project';
  const expand = (path: string) => path.replace(/^(?:~|\$HOME)(?=[/\\]|$)/, home);
  const project = scope === 'project' ? resolve(cwd, expand(options.project ?? ((await ask('Project directory', cwd)) || cwd))) : undefined;
  const globalDirectory = resolve(join(deps.xdgConfigHome ?? env.XDG_CONFIG_HOME ?? join(home, '.config'), 'opencode'));
  const sources = discoverConfigurations(project, globalDirectory);
  const target = options.config ? resolve(cwd, expand(options.config)) : project ? projectConfiguration(project, sources) : chooseConfiguration(globalDirectory);
  if (!existsSync(target)) throw new Error(`Target configuration not found: ${target}`);
  const definitionsDirectory = deps.definitionsDirectory ?? 'agents';
  const backupParent = env.ADVANCED_HARNESS_RECOVERY_DIR ?? join(home, 'Projects', 'advanced-harness-backups');
  // ADR-014 (#265): deploy-prompts never mutates permissions or deploys the runtime; if the runtime is absent/unmatched
  // or Operator permissions have not migrated to the installed command, stop and redirect to npm run harness:update.
  const { folder, command: preflightCommand } = resolveOpenCodePreflightCommand({ home, scope: scope as 'project' | 'global', ...(project ? { project } : {}) });
  const original = readFileSync(target, 'utf8');
  const existingConfig = parseConfiguration(original, target);
  const runtimePresent = existsSync(join(folder, PREFLIGHT_RUNTIME_MANIFEST_PATH)) && existsSync(join(folder, 'scripts', 'preflight.ts'));
  let runtimeMatchesReceipt = runtimePresent;
  if (runtimePresent) {
    const head = discoverReceiptChain(backupParent, target, 'opencode').head;
    const managed = head && isLineageReceipt(head.receipt) ? head.receipt.managedFiles : undefined;
    if (managed?.some(entry => entry.kind === 'preflight-runtime')) {
      runtimeMatchesReceipt = preflightRuntimeStatus(folder, managed) === 'present';
    }
  }
  const opPermissions = (existingConfig.agents as Record<string, Record<string, unknown> | undefined> | undefined)?.operator?.permissions;
  const hasOldNpmRules = Array.isArray(opPermissions) && opPermissions.some(rule =>
    rule && typeof rule === 'object' && typeof (rule as Record<string, unknown>).action === 'string'
    && typeof (rule as Record<string, unknown>).resource === 'string' && typeof (rule as Record<string, unknown>).effect === 'string'
    && isPreviousNpmPreflightRule(rule as { action: string; resource: string; effect: string })
  );
  const hasInstalledAllowRule = Array.isArray(opPermissions) && opPermissions.some(rule =>
    rule && typeof rule === 'object'
    && (rule as Record<string, unknown>).action === 'shell'
    && (rule as Record<string, unknown>).resource === `${preflightCommand} *`
    && (rule as Record<string, unknown>).effect === 'allow'
  );
  if (!runtimeMatchesReceipt || hasOldNpmRules || !hasInstalledAllowRule) {
    if (!runtimeMatchesReceipt) reportError(`Preflight runtime is missing or does not match the active receipt at ${folder}.`);
    if (hasOldNpmRules || !hasInstalledAllowRule) reportError(`Operator permissions in ${target} are not migrated to the installed preflight command (${preflightCommand}).`);
    reportError('Run npm run harness:update to install the preflight runtime and migrate Operator permissions before running deploy-prompts. No files were changed.');
    return 1;
  }
  const definitions = (deps.loadDefinitions ?? loadNativeDefinitions)(definitionsDirectory, preflightCommand) as Parameters<typeof planPromptDeployment>[1];
  const plan: PromptDeploymentPlan = planPromptDeployment(original, definitions, target);
  deps.output(`\nTarget: ${target}`);
  if (!plan.hasChanges) { deps.output('All installed roles already match the latest source prompt templates.'); return 0; }
  deps.output('Roles to be updated with reviewed source templates:');
  for (const r of plan.roles) if (r.descriptionChanged || r.systemChanged) deps.output(`  - ${r.role}: ${[r.descriptionChanged ? 'description' : null, r.systemChanged ? 'system' : null].filter(Boolean).join(', ')}`); else deps.output(`  - ${r.role}: unchanged`);
  deps.output('\nSafety invariants:');
  deps.output('  - Configured models and reasoning variants will NOT be changed.');
  deps.output('  - Configured permission rules and ordering will NOT be changed.');
  deps.output('  - Pre-save backup and cumulative recovery receipt will be written.');
  if ((await ask('Type deploy to confirm prompt deployment', 'cancel')) !== 'deploy') { deps.output('Cancelled. No configuration files were changed.'); return 0; }
  const deployDeps = { ...deps.deployDependencies };
  const loadForDeploy = deps.loadDefinitions ?? deployDeps.loadDefinitions;
  if (loadForDeploy) deployDeps.loadDefinitions = loadForDeploy as typeof loadNativeDefinitions;
  const result = (deps.deploy ?? deployPrompts)(target, backupParent, { definitionsDirectory, preflightCommand, reviewedPlan: plan, deps: deployDeps });
  if (result.updated) {
    deps.output(`\nPrompts successfully deployed to: ${target}`);
    if (result.backup) deps.output(`Backup: ${result.backup}`);
    if (result.receiptPath) deps.output(`Receipt: ${result.receiptPath}`);
    deps.output('\nStart a new OpenCode session to activate the updated prompts.');
  } else deps.output('No changes were made.');
  return 0;
}
