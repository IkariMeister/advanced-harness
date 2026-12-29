import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInstallerFlow } from '../src/installer-flow.ts';
import { runUpdateFlow } from '../src/update-cli-flow.ts';
import { nativeRoles } from '../src/native-role-types.ts';

function withTempWorkspace(fn: (ctx: { root: string; home: string; project: string; recovery: string }) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'harness-modules-smoke-'));
  const home = join(root, 'home');
  const project = join(root, 'project');
  const recovery = join(root, 'recovery');
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  mkdirSync(recovery, { recursive: true });
  return fn({ root, home, project, recovery }).finally(() => {
    rmSync(root, { recursive: true, force: true });
  });
}

test('smoke: unmet module dependencies are rejected before any write on every host', async () => {
  await withTempWorkspace(async ({ home, project, recovery }) => {
    for (const [host, scope] of [
      ['opencode', 'project'],
      ['opencode', 'global'],
      ['claude-code', 'project'],
      ['claude-code', 'global'],
      ['antigravity', 'project'],
      ['antigravity', 'global'],
      ['codex', 'global'],
    ] as const) {
      const errors: string[] = [];
      const code = await runInstallerFlow(
        {
          host,
          scope,
          ...(scope === 'project' ? { project } : {}),
          preset: 'custom',
          modules: 'workflows',
        },
        {
          ask: async () => '',
          output: () => {},
          error: msg => errors.push(msg),
          home,
          recoveryDirectory: recovery,
          cwd: project,
        }
      );
      assert.equal(code, 2, `expected exit 2 for ${host}/${scope}`);
      assert.ok(errors.some(e => e.includes('requires "memory"')));
      assert.deepEqual(readdirSync(recovery), [], `no receipt should be written for ${host}/${scope}`);
    }
  });
});

test('smoke: OpenCode minimal preset skips preflight runtime, workflows, and git hooks while preserving guardrails', async () => {
  await withTempWorkspace(async ({ home, project, recovery }) => {
    const output: string[] = [];
    const errors: string[] = [];
    const asked: string[] = [];
    const code = await runInstallerFlow(
      {
        host: 'opencode',
        scope: 'project',
        project,
        preset: 'minimal',
      },
      {
        ask: async (q, suggested) => {
          asked.push(`${q} [${suggested ?? ''}]`);
          if (/live.*catalog|query/i.test(q)) return 'no';
          if (/Type install/i.test(q)) return 'install';
          if (/model/i.test(q) && /lead|operator|external|researcher|planner|implementer|reviewer|qa/i.test(q)) return 'openai/gpt-6-luna';
          return 'no';
        },
        output: msg => output.push(msg),
        error: msg => errors.push(msg),
        home,
        recoveryDirectory: recovery,
        cwd: project,
        discoverModels: async () => [],
        verify: async () => ({ ok: true, checks: nativeRoles.map(role => ({ role, issues: [] })) }),
      }
    );
    assert.equal(code, 0, `${errors.join('\n')}\nAsked: ${asked.join(' | ')}`);
    const configPath = join(project, 'opencode.jsonc');
    assert.equal(existsSync(configPath), true, `Asked: ${asked.join(' | ')}\nOutput: ${output.slice(-5).join('\n')}`);
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as { agents: Record<string, { system: string; permissions: { effect: string; resource: string }[] }> };
    assert.ok(config.agents.operator!.system.includes('Core guardrails remain active'));
    assert.ok(config.agents.external!.permissions.some(rule => rule.effect === 'deny' && rule.resource.includes('gh pr merge')));
    assert.equal(existsSync(join(project, '.opencode', 'commands')), false);
    assert.equal(existsSync(join(home, '.advanced-harness', 'preflight')), false);
    assert.equal(existsSync(join(project, '.opencode', 'skills')), true);

    const receiptFiles = readdirSync(recovery).filter(name => name.startsWith('native-install-'));
    assert.equal(receiptFiles.length, 1);
    const receipt = JSON.parse(readFileSync(join(recovery, receiptFiles[0]!), 'utf8')) as { modules?: { preset: string; modules: string[] } };
    assert.deepEqual(receipt.modules, { preset: 'minimal', modules: ['skills'] });
  });
});

test('smoke: harness:update rejects unmet module dependencies before any write', async () => {
  await withTempWorkspace(async ({ home, project, recovery }) => {
    const errors: string[] = [];
    const code = await runUpdateFlow(
      {
        host: 'opencode',
        scope: 'project',
        project,
        preset: 'custom',
        modules: 'preflight',
      },
      {
        ask: async () => '',
        output: () => {},
        error: msg => errors.push(msg),
        home,
        recoveryDirectory: recovery,
        cwd: project,
      }
    );
    assert.equal(code, 2);
    assert.ok(errors.some(e => e.includes('requires "memory"')));
    assert.deepEqual(readdirSync(recovery), []);
  });
});

test('smoke: OpenCode global minimal preset skips preflight runtime and commands while keeping skills and receipt', async () => {
  await withTempWorkspace(async ({ home, project, recovery }) => {
    const errors: string[] = [];
    const code = await runInstallerFlow(
      {
        host: 'opencode',
        scope: 'global',
        preset: 'minimal',
      },
      {
        ask: async q => {
          if (/live.*catalog|query/i.test(q)) return 'no';
          if (/Type install/i.test(q)) return 'install';
          if (/model/i.test(q) && /lead|operator|external|researcher|planner|implementer|reviewer|qa/i.test(q)) return 'openai/gpt-6-luna';
          return 'no';
        },
        output: () => {},
        error: msg => errors.push(msg),
        home,
        recoveryDirectory: recovery,
        cwd: project,
        discoverModels: async () => [],
        verify: async () => ({ ok: true, checks: nativeRoles.map(role => ({ role, issues: [] })) }),
      }
    );
    assert.equal(code, 0, errors.join('\n'));
    assert.equal(existsSync(join(home, '.advanced-harness', 'preflight')), false);
    assert.equal(existsSync(join(home, '.config', 'opencode', 'commands')), false);
    assert.equal(existsSync(join(home, '.config', 'opencode', 'skills')), true);
    const receiptFiles = readdirSync(recovery).filter(name => name.startsWith('native-install-'));
    assert.equal(receiptFiles.length, 1);
    const receipt = JSON.parse(readFileSync(join(recovery, receiptFiles[0]!), 'utf8')) as { modules?: { preset: string; modules: string[] } };
    assert.deepEqual(receipt.modules, { preset: 'minimal', modules: ['skills'] });
  });
});
