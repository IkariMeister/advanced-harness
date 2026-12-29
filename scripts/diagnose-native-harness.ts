import { hostPermissionMatrix, formatHostPermissionRow } from '../src/host-permission-capabilities.ts';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverConfigurations } from '../src/native-installer.ts';
import { DiagnosticError, expectedAgents, parseCliTimeoutMs, printReport, verifyRuntime, diagnoseHost, printHostDiagnosticReport } from '../src/native-diagnostics.ts';
import { detectInstalledHosts, parseHostSelection, type HostId } from '../src/host-registry.ts';
import { describeHarnessCheckout } from '../src/harness-version.ts';
import { diagnoseProcedureSkills } from '../src/procedure-skill-diagnostics.ts';
import { diagnoseSharedLocations } from '../src/shared-location-diagnostics.ts';
import { formatScannerProbe, probeGitleaks, type ScannerProbe } from '../src/preflight/secret-scanner.ts';
import { diagnoseOpenCodePreflightRuntime, formatPreflightRuntimeReport, type PreflightRuntimeScope } from '../src/preflight-runtime-install.ts';
import { diagnoseClaudePreflightRuntime } from '../src/claude-code-adapter.ts';
import { diagnoseCodexPreflightRuntime } from '../src/codex-adapter.ts';
import { diagnoseAntigravityPreflightRuntime } from '../src/antigravity-adapter.ts';
import { selectUninstallTarget } from '../src/uninstall-target.ts';
import { discoverReceiptChain, isLineageReceipt } from '../src/receipt-lineage.ts';
import { defaultModuleSelection, diagnoseModuleReferences, formatModuleSummary } from '../src/install-modules.ts';

const args = process.argv.slice(2);

const callerCwd = (): string => process.env.INIT_CWD || process.cwd();

// Option errors are reported as-is: they never contain config or provider details (#145).
function parseOptions(): Record<string, string> | undefined {
  const options: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (!flag || !['--project', '--opencode', '--server', '--host', '--scope', '--timeout'].includes(flag)) return fail(`Unknown option: ${flag ?? ''}. Run --help.`);
    if (options[flag]) return fail(`Duplicate option: ${flag}. Run --help.`);
    if (!value || value.startsWith('--')) return fail(`Missing value for ${flag}. Run --help.`);
    options[flag] = value;
  }
  if (options['--scope'] && !['global', 'project'].includes(options['--scope'])) return fail('Invalid --scope; use global or project. Run --help.');
  if (options['--timeout'] && parseCliTimeoutMs(options['--timeout']) === undefined) {
    return fail('Invalid --timeout; use a positive integer in milliseconds (1..2147483647). Run --help.');
  }
  if (options['--host']) {
    try { parseHostSelection(options['--host']); } catch (error) { return fail(error instanceof Error ? error.message : 'Invalid --host. Run --help.'); }
  }
  let directory: string | undefined;
  try { directory = resolve(callerCwd(), options['--project'] ?? '.'); if (!statSync(directory).isDirectory()) directory = undefined; } catch { directory = undefined; }
  if (!directory) return fail('Select an existing project directory (--project). No configuration was changed.');
  return options;
}

function fail(message: string): undefined {
  console.error(message);
  process.exitCode = 2;
  return undefined;
}

if (args.includes('--help')) {
  console.log('Usage: npm run harness:doctor -- [--scope <global|project>] [--host <opencode|claude-code|antigravity|codex|cursor|all>] [--project <directory>] [--opencode <CLI path>] [--server <URL>] [--timeout <ms>]');
  console.log('Inspects config and runtime agent/model catalogs for all specified or detected hosts. May start the OpenCode service; never reloads it, edits config, or sends model requests.');
  console.log('--scope global inspects only global configuration; --scope project inspects only the project. Without --scope, both are inspected.');
} else {
  const options = parseOptions();
  if (options) {
    try {
      const directory = resolve(callerCwd(), options['--project'] ?? '.');
      const scope = options['--scope'] as 'global' | 'project' | undefined;
      const global = resolve(join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode'));

      const hosts: HostId[] = options['--host']
        ? parseHostSelection(options['--host'])
        // Detection honours the scope: an excluded global footprint must not select a host (#145).
        : detectInstalledHosts(scope === 'global' ? undefined : directory, homedir(), process.env.XDG_CONFIG_HOME, process.env, scope);

      console.log(`Harness checkout: ${describeHarnessCheckout(resolve(fileURLToPath(new URL('..', import.meta.url))))}`);
      console.log(`Checking location: ${directory}`);
      if (scope) console.log(`Checking scope: ${scope}`);
      console.log(`Inspecting host(s): ${hosts.join(', ')}`);
      let secretScanner: ScannerProbe;
      try { secretScanner = probeGitleaks(); }
      catch { secretScanner = { available: false, backend: 'unavailable', reason: 'Gitleaks probe failed.' }; }
      console.log(`Secret scanner: ${formatScannerProbe(secretScanner)}`);

      let allOk = true;

      if (scope !== 'global') {
        const locations = diagnoseSharedLocations(directory);
        console.log(`Shared locations: ${locations.status}`);
        for (const note of locations.notes) console.log(`  ℹ ${note}`);
        for (const issue of locations.issues) console.error(`  FAIL: ${issue}`);
        if (locations.issues.length) allOk = false;
      }

      for (const host of hosts) {
        if (host === 'opencode') {
          for (const line of formatHostPermissionRow(hostPermissionMatrix[host])) console.log(line);
          const skillCheck = diagnoseProcedureSkills({ host, ...(scope === 'global' ? {} : { project: directory }), ...(scope ? { scope } : {}), globalDirectory: global });
          console.log(`Procedure skills: ${skillCheck.status} (static validation only)`);
          for (const note of skillCheck.notes) console.log(`  ℹ ${note}`);
          for (const issue of skillCheck.issues) console.error(`  FAIL: ${issue}`);
          if (skillCheck.issues.length) allOk = false;
          // The excluded scope is never read, so a malformed file there cannot fail this check.
          const sources = discoverConfigurations(scope === 'global' ? undefined : directory, scope === 'project' ? undefined : global);
          console.log('\n=== OpenCode V2 Diagnostics ===');
          console.log('Configuration sources (no contents/credentials printed):');
          for (const source of sources) console.log(`  ${source.path}`);
          if (!sources.length) {
            console.log(scope ? `  None at ${scope} scope.` : '  None. Install at global scope or in this project.');
          } else {
            try {
              console.log('Querying OpenCode runtime; this may start its service. No reload/restart will be performed.');
              const timeoutMs = options['--timeout'] ? parseCliTimeoutMs(options['--timeout']) : undefined;
              const report = await verifyRuntime({ directory, ...(options['--opencode'] ? { executable: options['--opencode'] } : {}), ...(options['--server'] ? { server: options['--server'] } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) }, expectedAgents(sources));
              printReport(report);
              if (!report.ok) allOk = false;
            } catch (err) {
              if (err instanceof DiagnosticError) console.error(err.message);
              console.error('OpenCode runtime check inconclusive.');
              allOk = false;
            }
          }
          // Read-only (ADR-014): the installed preflight runtime of each inspected scope. Writes nothing.
          const runtimeBackupParent = process.env.ADVANCED_HARNESS_RECOVERY_DIR || join(homedir(), 'Projects', 'advanced-harness-backups');
          for (const runtimeScope of (scope ? [scope] : ['global', 'project']) as PreflightRuntimeScope[]) {
            try {
              const receiptTarget = selectUninstallTarget({
                host: 'opencode',
                scope: runtimeScope,
                ...(runtimeScope === 'project' ? { project: directory } : {}),
                home: homedir(),
                cwd: directory,
                ...(process.env.XDG_CONFIG_HOME ? { xdgConfigHome: process.env.XDG_CONFIG_HOME } : {}),
              });
              const report = diagnoseOpenCodePreflightRuntime({
                home: homedir(),
                scope: runtimeScope,
                ...(runtimeScope === 'project' ? { project: directory } : {}),
                receiptTarget,
                backupParent: runtimeBackupParent,
              });
              for (const line of formatPreflightRuntimeReport(report, runtimeScope)) console.log(line);
              const moduleChain = discoverReceiptChain(runtimeBackupParent, receiptTarget, 'opencode');
              if (moduleChain.head && isLineageReceipt(moduleChain.head.receipt)) {
                const activeModules = moduleChain.head.receipt.modules ?? defaultModuleSelection();
                console.log(`Modules (${runtimeScope}): ${formatModuleSummary(activeModules)}`);
                const roleDocs = Object.entries(expectedAgents(sources))
                  .filter(([, entry]) => typeof entry.system === 'string')
                  .map(([role, entry]) => ({ source: `agents.${role}.system`, text: String(entry.system) }));
                const commandDocs: Array<{ source: string; text: string }> = [];
                for (const f of moduleChain.head.receipt.managedFiles ?? []) {
                  if (f.kind !== 'commands' || 'absent' in f.after || !f.path.endsWith('.md')) continue;
                  try {
                    commandDocs.push({ source: f.path, text: readFileSync(f.path, 'utf8') });
                  } catch (readErr) {
                    console.log(`  WARN: ${f.path} unreadable (${readErr instanceof Error ? readErr.message : String(readErr)}); module-reference scan skipped.`);
                  }
                }
                const findings = diagnoseModuleReferences([...roleDocs, ...commandDocs], activeModules);
                for (const f of findings) {
                  console.log(`  WARN: ${f.source}:${f.line} references uninstalled module "${f.module}" (${f.match})`);
                }
              }
            } catch {
              console.log(`Preflight runtime (${runtimeScope}): not verified; the receipt target or folder could not be resolved. No writes made.`);
            }
          }
        } else {
          const diag = await diagnoseHost(host, { ...(scope === 'global' ? {} : { project: directory }), ...(scope ? { scope } : {}) });
          printHostDiagnosticReport(diag);
          if (!diag.ok) allOk = false;
          // Read-only (ADR-014): the installed Codex preflight runtime. Codex installs at global scope only. Writes nothing and does not change the exit status.
          if (host === 'codex' && (!scope || scope === 'global')) {
            try {
              const report = diagnoseCodexPreflightRuntime({ home: homedir(), recoveryDirectory: process.env.ADVANCED_HARNESS_RECOVERY_DIR });
              for (const line of formatPreflightRuntimeReport(report, 'global')) console.log(line);
            } catch {
              console.log('Preflight runtime (global): not verified; the receipt target or folder could not be resolved. No writes made.');
            }
          }
          // Read-only (ADR-014 D4): the installed Antigravity preflight runtime of each inspected scope. Writes nothing and does not change the exit status.
          if (host === 'antigravity') {
            for (const runtimeScope of (scope ? [scope] : ['global', 'project']) as PreflightRuntimeScope[]) {
              try {
                const report = diagnoseAntigravityPreflightRuntime({
                  home: homedir(),
                  scope: runtimeScope,
                  ...(runtimeScope === 'project' ? { project: directory } : {}),
                  recoveryDirectory: process.env.ADVANCED_HARNESS_RECOVERY_DIR,
                });
                for (const line of formatPreflightRuntimeReport(report, runtimeScope)) console.log(line);
              } catch {
                console.log(`Preflight runtime (${runtimeScope}): not verified; the receipt target or folder could not be resolved. No writes made.`);
              }
            }
          }
          // Read-only (ADR-014 D4): the installed Claude Code preflight runtime of each inspected scope. Writes nothing and does not change the exit status.
          if (host === 'claude-code') {
            for (const runtimeScope of (scope ? [scope] : ['global', 'project']) as PreflightRuntimeScope[]) {
              try {
                const report = diagnoseClaudePreflightRuntime({
                  home: homedir(),
                  scope: runtimeScope,
                  ...(runtimeScope === 'project' ? { project: directory } : {}),
                });
                for (const line of formatPreflightRuntimeReport(report, runtimeScope)) console.log(line);
              } catch {
                console.log(`Preflight runtime (${runtimeScope}): not verified; the receipt target or folder could not be resolved. No writes made.`);
              }
            }
          }
        }
      }

      process.exitCode = allOk ? 0 : 1;
    } catch (error) {
      if (error instanceof DiagnosticError) console.error(error.message);
      // Other raw errors may contain provider/config details and are suppressed.
      console.error('Verification inconclusive. Check project/config validity, CLI path, and OpenCode service/connection. No configuration was changed.');
      process.exitCode = 2;
    }
  }
}
