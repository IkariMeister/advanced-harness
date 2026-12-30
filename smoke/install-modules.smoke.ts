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
        xdgConfigHome: join(home, '.config'),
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
        xdgConfigHome: join(home, '.config'),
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
        xdgConfigHome: join(home, '.config'),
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

test('smoke: OpenCode standard -> minimal update cancels cleanly, removes owned files, keeps customized files, and preserves minimal on omitted flags (T1/T2/T5/T8)', async () => {
  await withTempWorkspace(async ({ home, project, recovery }) => {
    const xdgConfigHome = join(home, '.config');
    const installCode = await runInstallerFlow(
      { host: 'opencode', scope: 'project', project, preset: 'standard' },
      {
        ask: async q => {
          if (/live.*catalog|query/i.test(q)) return 'no';
          if (/Install workflow slash commands/i.test(q)) return 'yes';
          if (/Type install/i.test(q)) return 'install';
          if (/model/i.test(q) && /lead|operator|external|researcher|planner|implementer|reviewer|qa/i.test(q)) return 'openai/gpt-6-luna';
          return 'no';
        },
        output: () => {},
        error: () => {},
        home,
        xdgConfigHome,
        recoveryDirectory: recovery,
        cwd: project,
        discoverModels: async () => [],
        verify: async () => ({ ok: true, checks: nativeRoles.map(role => ({ role, issues: [] })) }),
      }
    );
    assert.equal(installCode, 0);

    const ownedCmd = join(project, '.opencode', 'commands', 'grill-me.md');
    const customCmd = join(project, '.opencode', 'commands', 'start-issue.md');
    assert.equal(existsSync(ownedCmd), true);
    assert.equal(existsSync(customCmd), true);
    const customText = '# user customized start-issue\n';
    const { writeFileSync } = await import('node:fs');
    writeFileSync(customCmd, customText, 'utf8');

    // Cancel downgrade -> nothing removed, receipt count unchanged
    const receiptsBeforeCancel = readdirSync(recovery).filter(n => n.startsWith('native-install-'));
    const cancelCode = await runUpdateFlow(
      { host: 'opencode', scope: 'project', project, preset: 'minimal' },
      {
        ask: async q => (/Type update/i.test(q) ? 'cancel' : 'no'),
        output: () => {},
        error: () => {},
        home,
        xdgConfigHome,
        recoveryDirectory: recovery,
        cwd: project,
        discoverModels: async () => [],
        verify: async () => ({ ok: true, checks: nativeRoles.map(role => ({ role, issues: [] })) }),
      }
    );
    assert.equal(cancelCode, 0);
    assert.equal(existsSync(ownedCmd), true);
    assert.equal(readFileSync(customCmd, 'utf8'), customText);
    assert.deepEqual(readdirSync(recovery).filter(n => n.startsWith('native-install-')), receiptsBeforeCancel);

    // Confirm downgrade -> owned command removed, customized command preserved, receipt records minimal + absent after-state
    const updateCode = await runUpdateFlow(
      { host: 'opencode', scope: 'project', project, preset: 'minimal' },
      {
        ask: async q => (/Type update/i.test(q) ? 'update' : 'no'),
        output: () => {},
        error: () => {},
        home,
        xdgConfigHome,
        recoveryDirectory: recovery,
        cwd: project,
        discoverModels: async () => [],
        verify: async () => ({ ok: true, checks: nativeRoles.map(role => ({ role, issues: [] })) }),
      }
    );
    assert.equal(updateCode, 0);
    assert.equal(existsSync(ownedCmd), false);
    assert.equal(readFileSync(customCmd, 'utf8'), customText);

    // Follow-up update with omitted flags preserves minimal (T5)
    const preserveCode = await runUpdateFlow(
      { host: 'opencode', scope: 'project', project },
      {
        ask: async q => (/Type update/i.test(q) ? 'update' : 'no'),
        output: () => {},
        error: () => {},
        home,
        xdgConfigHome,
        recoveryDirectory: recovery,
        cwd: project,
        discoverModels: async () => [],
        verify: async () => ({ ok: true, checks: nativeRoles.map(role => ({ role, issues: [] })) }),
      }
    );
    assert.equal(preserveCode, 0);
    const { discoverReceiptChain, isLineageReceipt } = await import('../src/receipt-lineage.ts');
    const chain = discoverReceiptChain(recovery, join(project, 'opencode.jsonc'), 'opencode');
    assert.ok(chain.head && isLineageReceipt(chain.head.receipt));
    assert.deepEqual(chain.head.receipt.modules, { preset: 'minimal', modules: ['skills'] });
    const ownedEvidence = chain.head.receipt.managedFiles?.find(f => f.path === ownedCmd);
    assert.ok(ownedEvidence && 'absent' in ownedEvidence.after);
  });
});

test('smoke: Claude Code, Antigravity, and Codex standard -> minimal transitions agree on disk and receipt (R4)', async () => {
  const { discoverReceiptChain, isLineageReceipt } = await import('../src/receipt-lineage.ts');

  // Claude Code (project)
  await withTempWorkspace(async ({ home, project, recovery }) => {
    const ccAsk = async (q: string) => {
      if (/MCP server/i.test(q)) return 'none';
      if (/Type yes to install/i.test(q)) return 'yes';
      return '';
    };
    const c1 = await runInstallerFlow({ host: 'claude-code', scope: 'project', project, preset: 'standard', profile: '8-role' },{ ask: ccAsk, output: () => {}, error: () => {}, home, recoveryDirectory: recovery, cwd: project });
    assert.equal(c1, 0);
    const cmdFile = join(project, '.claude', 'commands', 'grill-me.md');
    assert.equal(existsSync(cmdFile), true);

    const c2 = await runUpdateFlow({ host: 'claude-code', scope: 'project', project, preset: 'minimal' }, { ask: ccAsk, output: () => {}, error: () => {}, home, recoveryDirectory: recovery, cwd: project });
    assert.equal(c2, 0);
    assert.equal(existsSync(cmdFile), false);
    const chain = discoverReceiptChain(recovery, join(project, '.claude', 'settings.json'), 'claude-code');
    assert.ok(chain.head && isLineageReceipt(chain.head.receipt));
    assert.deepEqual(chain.head.receipt.modules, { preset: 'minimal', modules: ['skills'] });
  });

  // Antigravity (project)
  await withTempWorkspace(async ({ home, project, recovery }) => {
    const agAsk = async (q: string) => (/Type yes to install/i.test(q) ? 'yes' : '');
    const a1 = await runInstallerFlow({ host: 'antigravity', scope: 'project', project, preset: 'standard' }, { ask: agAsk, output: () => {}, error: () => {}, home, recoveryDirectory: recovery, cwd: project });
    assert.equal(a1, 0);
    const skillCmd = join(project, '.agents', 'skills', 'grill-me', 'SKILL.md');
    assert.equal(existsSync(skillCmd), true);

    const a2 = await runUpdateFlow({ host: 'antigravity', scope: 'project', project, preset: 'minimal' }, { ask: agAsk, output: () => {}, error: () => {}, home, recoveryDirectory: recovery, cwd: project });
    assert.equal(a2, 0);
    assert.equal(existsSync(skillCmd), false);
    const chain = discoverReceiptChain(recovery, join(project, '.agents', 'hooks.json'), 'antigravity');
    assert.ok(chain.head && isLineageReceipt(chain.head.receipt));
    assert.deepEqual(chain.head.receipt.modules, { preset: 'minimal', modules: ['skills'] });
  });

  // Codex (global)
  await withTempWorkspace(async ({ home, project, recovery }) => {
    const { installCodex } = await import('../src/codex-adapter.ts');
    const { readSourceVersion, toVersionStamp } = await import('../src/harness-version.ts');
    const stamp = toVersionStamp(readSourceVersion(process.cwd()));
    const cxAsk = async (q: string) => {
      if (/MCP server/i.test(q)) return '-';
      if (/model ID/i.test(q)) return 'gpt-5';
      if (/reasoning effort/i.test(q)) return 'medium';
      if (/Type install/i.test(q)) return 'install';
      return '';
    };
    const x1 = await installCodex({ scope: 'global', home, recoveryDirectory: recovery, mode: 'role-processes', operation: 'install', harnessVersion: stamp, modules: { preset: 'standard', modules: ['memory', 'git', 'preflight', 'skills', 'workflows'] }, ask: cxAsk, output: () => {}, error: () => {} });
    assert.equal(x1, 0);
    const cxCmd = join(home, '.agents', 'skills', 'grill-me', 'SKILL.md');
    assert.equal(existsSync(cxCmd), true);

    const x2 = await installCodex({ scope: 'global', home, recoveryDirectory: recovery, mode: 'role-processes', operation: 'update', harnessVersion: stamp, modules: { preset: 'minimal', modules: ['skills'] }, ask: cxAsk, output: () => {}, error: () => {} });
    assert.equal(x2, 0);
    assert.equal(existsSync(cxCmd), false);
    const chain = discoverReceiptChain(recovery, join(home, '.codex', '.advanced-harness-state.json'), 'codex');
    assert.ok(chain.head && isLineageReceipt(chain.head.receipt));
    assert.deepEqual(chain.head.receipt.modules, { preset: 'minimal', modules: ['skills'] });
  });
});

test('smoke: Claude Code global, Antigravity global downgrades and OpenCode minimal -> standard upgrade agree on disk and receipt (P2)', async () => {
  const { discoverReceiptChain, isLineageReceipt } = await import('../src/receipt-lineage.ts');

  // Claude Code (global)
  await withTempWorkspace(async ({ home, project, recovery }) => {
    const ccAsk = async (q: string) => {
      if (/MCP server/i.test(q)) return 'none';
      if (/Type yes to install/i.test(q)) return 'yes';
      return '';
    };
    assert.equal(await runInstallerFlow({ host: 'claude-code', scope: 'global', preset: 'standard' }, { ask: ccAsk, output: () => {}, error: () => {}, home, recoveryDirectory: recovery, cwd: project }), 0);
    const cmdFile = join(home, '.claude', 'commands', 'grill-me.md');
    assert.equal(existsSync(cmdFile), true);

    assert.equal(await runUpdateFlow({ host: 'claude-code', scope: 'global', preset: 'minimal' }, { ask: ccAsk, output: () => {}, error: () => {}, home, recoveryDirectory: recovery, cwd: project }), 0);
    assert.equal(existsSync(cmdFile), false);
    const chain = discoverReceiptChain(recovery, join(home, '.claude', 'settings.json'), 'claude-code');
    assert.ok(chain.head && isLineageReceipt(chain.head.receipt));
    assert.deepEqual(chain.head.receipt.modules, { preset: 'minimal', modules: ['skills'] });
  });

  // Antigravity (global)
  await withTempWorkspace(async ({ home, project, recovery }) => {
    const agAsk = async (q: string) => (/Type yes to install/i.test(q) ? 'yes' : '');
    assert.equal(await runInstallerFlow({ host: 'antigravity', scope: 'global', preset: 'standard' }, { ask: agAsk, output: () => {}, error: () => {}, home, recoveryDirectory: recovery, cwd: project }), 0);
    const skillCmd = join(home, '.gemini', 'config', 'skills', 'grill-me', 'SKILL.md');
    assert.equal(existsSync(skillCmd), true);

    assert.equal(await runUpdateFlow({ host: 'antigravity', scope: 'global', preset: 'minimal' }, { ask: agAsk, output: () => {}, error: () => {}, home, recoveryDirectory: recovery, cwd: project }), 0);
    assert.equal(existsSync(skillCmd), false);
    const chain = discoverReceiptChain(recovery, join(home, '.gemini', 'config', 'hooks.json'), 'antigravity');
    assert.ok(chain.head && isLineageReceipt(chain.head.receipt));
    assert.deepEqual(chain.head.receipt.modules, { preset: 'minimal', modules: ['skills'] });
  });

  // OpenCode (project) upgrade: minimal -> standard (also verifies Q2 git exclude block added and user entries kept)
  await withTempWorkspace(async ({ home, project, recovery }) => {
    const { execFileSync } = await import('node:child_process');
    const { writeFileSync } = await import('node:fs');
    execFileSync('git', ['init'], { cwd: project, stdio: 'ignore' });
    const excludePath = join(project, '.git', 'info', 'exclude');
    writeFileSync(excludePath, '# user entry\n*.local-tmp\n', 'utf8');

    const xdgConfigHome = join(home, '.config');
    assert.equal(await runInstallerFlow(
      { host: 'opencode', scope: 'project', project, preset: 'minimal' },
      {
        ask: async q => {
          if (/live.*catalog|query/i.test(q)) return 'no';
          if (/Type install/i.test(q)) return 'install';
          if (/model/i.test(q) && /lead|operator|external|researcher|planner|implementer|reviewer|qa/i.test(q)) return 'openai/gpt-6-luna';
          return 'no';
        },
        output: () => {}, error: () => {}, home, xdgConfigHome, recoveryDirectory: recovery, cwd: project,
        discoverModels: async () => [],
        verify: async () => ({ ok: true, checks: nativeRoles.map(role => ({ role, issues: [] })) }),
      }
    ), 0);
    const cmdFile = join(project, '.opencode', 'commands', 'grill-me.md');
    assert.equal(existsSync(cmdFile), false);
    assert.ok(!readFileSync(excludePath, 'utf8').includes('.harness/'));

    assert.equal(await runUpdateFlow(
      { host: 'opencode', scope: 'project', project, preset: 'standard' },
      {
        ask: async q => (/Type update/i.test(q) ? 'update' : 'no'),
        output: () => {}, error: () => {}, home, xdgConfigHome, recoveryDirectory: recovery, cwd: project,
        discoverModels: async () => [],
        verify: async () => ({ ok: true, checks: nativeRoles.map(role => ({ role, issues: [] })) }),
      }
    ), 0);
    assert.equal(existsSync(cmdFile), true);
    const updatedExclude = readFileSync(excludePath, 'utf8');
    assert.ok(updatedExclude.includes('*.local-tmp'));
    assert.ok(updatedExclude.includes('.harness/'));
    const chain = discoverReceiptChain(recovery, join(project, 'opencode.jsonc'), 'opencode');
    assert.ok(chain.head && isLineageReceipt(chain.head.receipt));
    assert.deepEqual(chain.head.receipt.modules, { preset: 'standard', modules: ['memory', 'git', 'preflight', 'skills', 'workflows'] });
  });
});
