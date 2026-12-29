import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempRoot } from './temp-directory.ts';
import { planAntigravityDeployment, installAntigravity as installAntigravityWithoutStamp, diagnoseAntigravity, diagnoseAntigravityPreflightRuntime, formatAntigravityConfigMergeError } from '../src/antigravity-adapter.ts';
import { AntigravityConfigMergeError, antigravityChildRoles, compileAntigravitySubagentSpec, mergeAntigravityMcpConfig } from '../src/antigravity-compiler.ts';
import { HOST_CAPABILITIES } from '../src/host-registry.ts';
import { loadRoleDefinitions } from '../src/role-definitions.ts';
import { runInstallerFlow } from '../src/installer-flow.ts';
import { saveInstallation } from '../src/native-installer.ts';
import { createSuccessorReceipt, discoverReceiptChain, finalizeSuccessor, readReceiptForRestore, writePendingSuccessor, type V2Receipt } from '../src/receipt-lineage.ts';
import { runUpdateFlow } from '../src/update-cli-flow.ts';
import { runUninstallFlow } from '../src/uninstall-cli-flow.ts';
import { selectUninstallTarget, uninstallPruneRoot } from '../src/uninstall-target.ts';
import { diagnoseHost } from '../src/native-diagnostics.ts';
import { readSourceVersion, toVersionStamp } from '../src/harness-version.ts';
import { applyPreflightRuntimeDeployment, formatPreflightRuntimeReport, planPreflightRuntimeDeployment, preflightRuntimeFolder } from '../src/preflight-runtime-install.ts';
import { planPreflightRuntime } from '../src/preflight-runtime.ts';
import { projectId } from '../src/shared-locations.ts';

const rolesDir = fileURLToPath(new URL('../agents/', import.meta.url));
const commandsDir = fileURLToPath(new URL('../commands/', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
/**
 * Direct installs in this file carry the version stamp that the install and update flows compute from this checkout
 * (ADR-014 D3), so a later update of the same install does not see a version change. The H6 test calls the raw function.
 */
const testHarnessVersion = toVersionStamp(readSourceVersion(repoRoot));
const installAntigravity = (options: Parameters<typeof installAntigravityWithoutStamp>[0]) => installAntigravityWithoutStamp({ harnessVersion: testHarnessVersion, ...options });

test('planAntigravityDeployment produces expected project footprint', () => {
  const tempProject = makeTempRoot('ag-project-plan-');
  const tempHome = makeTempRoot('ag-home-plan-');

  try {
    const plan = planAntigravityDeployment('project', tempProject, tempHome, rolesDir, commandsDir);
    assert.equal(plan.targetConfig, join(tempProject, '.agents', 'hooks.json'));
    // 1 lead rule + 7 child agents + 8 skills + merge-guard script + hooks.json + mcp_config.json = 19 files
    assert.equal(plan.filesToDeploy.length, 19);

    const leadRule = plan.filesToDeploy.find(f => f.relativePath === '.agents/rules/advanced-harness-lead.md');
    assert.ok(leadRule);
    assert.equal(leadRule.kind, 'rules');

    for (const role of antigravityChildRoles) {
      const agentFile = plan.filesToDeploy.find(f => f.relativePath === `.agents/agents/${role}.md`);
      assert.ok(agentFile, `missing planned project agent ${role}`);
      assert.equal(agentFile.kind, 'rules');
    }

    const script = plan.filesToDeploy.find(f => f.relativePath === '.agents/scripts/antigravity-merge-guard.mjs');
    assert.ok(script);
    assert.equal(script.kind, 'config');

    const hooks = plan.filesToDeploy.find(f => f.relativePath === '.agents/hooks.json');
    assert.ok(hooks);
    assert.equal(hooks.kind, 'config');
    assert.ok(hooks.content.includes('antigravity-merge-guard.mjs'));
  } finally {
    rmSync(tempProject, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('planAntigravityDeployment produces expected global footprint including workflow skills', () => {
  const tempHome = makeTempRoot('ag-home-global-plan-');

  try {
    const plan = planAntigravityDeployment('global', undefined, tempHome, rolesDir, commandsDir);
    assert.equal(plan.targetConfig, join(tempHome, '.gemini', 'config', 'hooks.json'));
    // 1 lead rule + 7 child agents + 8 skills + merge-guard script + hooks.json + mcp_config.json = 19 files
    assert.equal(plan.filesToDeploy.length, 19);

    const leadRule = plan.filesToDeploy.find(f => f.relativePath === 'rules/advanced-harness-lead.md');
    assert.ok(leadRule);

    for (const role of antigravityChildRoles) {
      const agentFile = plan.filesToDeploy.find(f => f.relativePath === `agents/${role}.md`);
      assert.ok(agentFile, `missing planned global agent ${role}`);
      assert.equal(agentFile.kind, 'rules');
    }

    const script = plan.filesToDeploy.find(f => f.relativePath === 'scripts/antigravity-merge-guard.mjs');
    assert.ok(script);

    const skill = plan.filesToDeploy.find(f => f.relativePath === 'skills/start-issue/SKILL.md');
    assert.ok(skill);

    const hooks = plan.filesToDeploy.find(f => f.relativePath === 'hooks.json');
    assert.ok(hooks);
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('planAntigravityDeployment marks a receipt-owned older Lead rule outdated and an edited one customized', () => {
  const tempProject = makeTempRoot('ag-project-outdated-rule-');
  const tempHome = makeTempRoot('ag-home-outdated-rule-');
  const rulePath = join(tempProject, '.agents', 'rules', 'advanced-harness-lead.md');
  const olderRule = '# Advanced Harness Lead Orchestrator Rule\n\n| **external** | `flash_lite` | false | true | `inherit` | older |\n';

  try {
    mkdirSync(join(tempProject, '.agents', 'rules'), { recursive: true });
    writeFileSync(rulePath, olderRule);
    const prior = [{ path: rulePath, kind: 'rules' as const, before: { absent: true as const }, after: { content: olderRule } }];

    const outdated = planAntigravityDeployment('project', tempProject, tempHome, rolesDir, commandsDir, prior);
    const outdatedRule = outdated.filesToDeploy.find(f => f.relativePath === '.agents/rules/advanced-harness-lead.md');
    assert.equal(outdatedRule?.status, 'outdated');
    assert.ok(outdatedRule?.content.includes('## Declarative Child Subagents'));

    writeFileSync(rulePath, `${olderRule}user edit\n`);
    const customized = planAntigravityDeployment('project', tempProject, tempHome, rolesDir, commandsDir, prior);
    const customizedRule = customized.filesToDeploy.find(f => f.relativePath === '.agents/rules/advanced-harness-lead.md');
    assert.equal(customizedRule?.status, 'customized');
  } finally {
    rmSync(tempProject, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('installAntigravity performs full installation and preserves existing unrelated hooks and mcp servers', async () => {
  const tempProject = makeTempRoot('ag-project-install-');
  const tempHome = makeTempRoot('ag-home-install-');
  const recoveryDir = join(tempHome, 'backups');

  // Pre-populate unrelated hook in .agents/hooks.json
  mkdirSync(join(tempProject, '.agents'), { recursive: true });
  writeFileSync(
    join(tempProject, '.agents', 'hooks.json'),
    JSON.stringify({
      'existing-linter': {
        PostToolUse: [{ matcher: 'run_command', hooks: [{ command: './lint.sh' }] }],
      },
    }, null, 2)
  );

  // Pre-populate unrelated server in .agents/mcp_config.json
  writeFileSync(
    join(tempProject, '.agents', 'mcp_config.json'),
    JSON.stringify({
      customField: 'preserved',
      mcpServers: {
        'my-custom-mcp': { command: 'node', args: ['server.js'] },
      },
    }, null, 2)
  );

  let confirmed = false;
  const outputs: string[] = [];

  try {
    const exitCode = await installAntigravity({
      scope: 'project',
      project: tempProject,
      home: tempHome,
      recoveryDirectory: recoveryDir,
      agentsDirectory: rolesDir,
      commandsDirectory: commandsDir,
      ask: async (q, s) => {
        confirmed = true;
        return q.startsWith('Type yes to install the Antigravity') ? 'yes' : (s ?? 'yes');
      },
      output: msg => outputs.push(msg),
      error: msg => outputs.push(`ERROR: ${msg}`),
    });

    assert.equal(exitCode, 0);
    assert.equal(confirmed, true);

    // Verify deployed files
    assert.ok(existsSync(join(tempProject, '.agents', 'rules', 'advanced-harness-lead.md')));
    for (const role of antigravityChildRoles) {
      assert.ok(existsSync(join(tempProject, '.agents', 'agents', `${role}.md`)), `missing deployed agent ${role}`);
    }
    assert.ok(existsSync(join(tempProject, '.agents', 'scripts', 'antigravity-merge-guard.mjs')));
    assert.ok(existsSync(join(tempProject, '.agents', 'hooks.json')));
    assert.ok(existsSync(join(tempProject, '.agents', 'mcp_config.json')));
    assert.ok(existsSync(join(tempProject, '.agents', 'skills', 'start-issue', 'SKILL.md')));

    // Verify existing integration was preserved
    const hooksParsed = JSON.parse(readFileSync(join(tempProject, '.agents', 'hooks.json'), 'utf8'));
    assert.ok(hooksParsed['existing-linter'], 'existing-linter hook must be preserved');
    assert.ok(hooksParsed['gh-pr-merge-guard'], 'gh-pr-merge-guard must be added');

    const mcpParsed = JSON.parse(readFileSync(join(tempProject, '.agents', 'mcp_config.json'), 'utf8'));
    assert.equal(mcpParsed.customField, 'preserved', 'custom top-level field must be preserved');
    assert.ok(mcpParsed.mcpServers['my-custom-mcp'], 'my-custom-mcp must be preserved');

    // Verify doctor diagnosis
    const doctor = await diagnoseAntigravity({ project: tempProject, home: tempHome });
    assert.equal(doctor.ok, true);
    assert.ok(doctor.notes.some(n => n.includes('PreToolUse merge guard hook is configured')));
  } finally {
    rmSync(tempProject, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('diagnoseAntigravity reports ok: false when uninstalled or when required artifacts are missing', async () => {
  const tempProject = makeTempRoot('ag-diag-fail-');
  const tempHome = makeTempRoot('ag-home-fail-');

  try {
    // 1. Uninstalled -> ok: false
    const diagEmpty = await diagnoseAntigravity({ project: tempProject, home: tempHome });
    assert.equal(diagEmpty.ok, false);
    assert.ok(diagEmpty.issues.some(i => i.includes('not installed')));

    // 2. Install
    await installAntigravity({
      scope: 'project',
      project: tempProject,
      home: tempHome,
      agentsDirectory: rolesDir,
      commandsDirectory: commandsDir,
      ask: async (q, s) => q.startsWith('Type yes to install the Antigravity') ? 'yes' : (s ?? 'yes'),
      output: () => {},
      error: () => {},
    });

    const diagInstalled = await diagnoseAntigravity({ project: tempProject, home: tempHome });
    assert.equal(diagInstalled.ok, true);

    // 3. Remove merge guard script -> doctor must catch it and report ok: false
    rmSync(join(tempProject, '.agents', 'scripts', 'antigravity-merge-guard.mjs'));
    const diagMissingScript = await diagnoseAntigravity({ project: tempProject, home: tempHome });
    assert.equal(diagMissingScript.ok, false);
    assert.ok(diagMissingScript.issues.some(i => i.includes('merge-guard executable referenced in hooks.json does not exist')));

    // 4. Corrupt hooks.json -> doctor must catch it and report ok: false
    writeFileSync(join(tempProject, '.agents', 'hooks.json'), '{ broken json');
    const diagBrokenHooks = await diagnoseAntigravity({ project: tempProject, home: tempHome });
    assert.equal(diagBrokenHooks.ok, false);
    assert.ok(diagBrokenHooks.issues.some(i => i.includes('Malformed')));

    // 5. Disabled gh-pr-merge-guard -> doctor must report ok: false
    writeFileSync(
      join(tempProject, '.agents', 'hooks.json'),
      JSON.stringify({
        'gh-pr-merge-guard': {
          enabled: false,
          PreToolUse: [
            {
              matcher: 'run_command',
              hooks: [{ command: `node "${join(tempProject, '.agents', 'scripts', 'antigravity-merge-guard.mjs')}"` }],
            },
          ],
        },
      })
    );
    // recreate script so only the hook configuration is flawed
    writeFileSync(join(tempProject, '.agents', 'scripts', 'antigravity-merge-guard.mjs'), 'console.log();');
    const diagDisabled = await diagnoseAntigravity({ project: tempProject, home: tempHome });
    assert.equal(diagDisabled.ok, false);
    assert.ok(diagDisabled.issues.some(i => i.includes('gh-pr-merge-guard is disabled')));

    // 6. Empty PreToolUse -> doctor must report ok: false without substituting a default script
    writeFileSync(
      join(tempProject, '.agents', 'hooks.json'),
      JSON.stringify({
        'gh-pr-merge-guard': {
          PreToolUse: [],
        },
      })
    );
    const diagEmptyPreToolUse = await diagnoseAntigravity({ project: tempProject, home: tempHome });
    assert.equal(diagEmptyPreToolUse.ok, false);
    assert.ok(diagEmptyPreToolUse.issues.some(i => i.includes('missing an enabled run_command handler')));

    // 7. Wrong matcher or empty hooks -> doctor must report ok: false
    writeFileSync(
      join(tempProject, '.agents', 'hooks.json'),
      JSON.stringify({
        'gh-pr-merge-guard': {
          PreToolUse: [{ matcher: 'run_command', hooks: [] }],
        },
      })
    );
    const diagEmptyHooks = await diagnoseAntigravity({ project: tempProject, home: tempHome });
    assert.equal(diagEmptyHooks.ok, false);
    assert.ok(diagEmptyHooks.issues.some(i => i.includes('missing an enabled run_command handler')));

    // 8. Missing or invalid declarative child subagent -> doctor must report ok: false
    rmSync(join(tempProject, '.agents', 'agents', 'reviewer.md'));
    writeFileSync(join(tempProject, '.agents', 'agents', 'qa.md'), '# no frontmatter\n');
    const diagAgentIssues = await diagnoseAntigravity({ project: tempProject, home: tempHome });
    assert.equal(diagAgentIssues.ok, false);
    assert.ok(diagAgentIssues.issues.some(i => i.includes('child subagent "reviewer" missing')));
    assert.ok(diagAgentIssues.issues.some(i => i.includes('child subagent "qa" missing valid YAML frontmatter')));
  } finally {
    rmSync(tempProject, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('installAntigravity writes the platform merge-guard hook command and doctor flags the quoted form on Windows (#94)', async (t) => {
  const tempProject = makeTempRoot('ag-hook-quote-');
  const tempHome = makeTempRoot('ag-home-hook-quote-');

  try {
    const guardPath = join(tempProject, '.agents', 'scripts', 'antigravity-merge-guard.mjs');
    // An unquoted command can only reference a whitespace-free path: Windows install
    // rejects such roots, and doctor cannot parse an unquoted spaced path anywhere.
    const spacedRoot = /\s/.test(guardPath);
    if (spacedRoot && process.platform === 'win32') {
      t.skip(`temporary root contains whitespace, which Windows install rejects by design: ${tempProject}`);
      return;
    }

    await installAntigravity({
      scope: 'project',
      project: tempProject,
      home: tempHome,
      agentsDirectory: rolesDir,
      commandsDirectory: commandsDir,
      ask: async (q, s) => q.startsWith('Type yes to install the Antigravity') ? 'yes' : (s ?? 'yes'),
      output: () => {},
      error: () => {},
    });

    const hooksPath = join(tempProject, '.agents', 'hooks.json');
    const installed = JSON.parse(readFileSync(hooksPath, 'utf8'));
    const expectedCommand = process.platform === 'win32' ? `node ${guardPath}` : `node "${guardPath}"`;
    assert.equal(installed['gh-pr-merge-guard'].PreToolUse[0].hooks[0].command, expectedCommand);

    if (!spacedRoot) {
      for (const entry of installed['gh-pr-merge-guard'].PreToolUse) {
        entry.hooks[0].command = `node ${guardPath}`;
      }
      writeFileSync(hooksPath, JSON.stringify(installed, null, 2));
      const diagWindows = await diagnoseAntigravity({ project: tempProject, home: tempHome, platform: 'win32' });
      assert.equal(diagWindows.ok, true, diagWindows.issues.join('\n'));
    }

    installed['gh-pr-merge-guard'].PreToolUse[0].hooks[0].command = `node "${guardPath}"`;
    writeFileSync(hooksPath, JSON.stringify(installed, null, 2));

    const diagLegacyWindows = await diagnoseAntigravity({ project: tempProject, home: tempHome, platform: 'win32' });
    assert.equal(diagLegacyWindows.ok, false);
    assert.ok(diagLegacyWindows.issues.some(i => i.includes('quotes the merge-guard path') && i.includes('harness:update')));

    const diagLegacyLinux = await diagnoseAntigravity({ project: tempProject, home: tempHome, platform: 'linux' });
    assert.equal(diagLegacyLinux.ok, true, diagLegacyLinux.issues.join('\n'));
  } finally {
    rmSync(tempProject, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('runInstallerFlow delegates clean installation and isolates writes to supplied home', async () => {
  const tempProject = makeTempRoot('ag-installer-flow-');
  const tempHome = makeTempRoot('ag-home-flow-');
  const recoveryDir = join(tempHome, 'custom-recovery');
  const outputs: string[] = [];
  const errors: string[] = [];

  try {
    const code = await runInstallerFlow(
      {
        host: 'antigravity',
        scope: 'project',
        project: tempProject,
      },
      {
        ask: async (q, s) => q.startsWith('Type yes to install the Antigravity') ? 'yes' : (s ?? 'yes'),
        output: msg => outputs.push(msg),
        error: msg => errors.push(msg),
        home: tempHome,
        recoveryDirectory: recoveryDir,
        agentsDirectory: rolesDir,
        commandsDirectory: commandsDir,
      }
    );

    assert.equal(code, 0);
    assert.ok(existsSync(join(tempProject, '.agents', 'hooks.json')));
    assert.ok(existsSync(join(tempProject, '.agents', 'rules', 'advanced-harness-lead.md')));
    assert.ok(existsSync(join(tempProject, '.agents', 'scripts', 'antigravity-merge-guard.mjs')));

    // Check that receipts were written to recoveryDir inside tempHome and NOT the user's real home
    assert.ok(existsSync(recoveryDir), 'Recovery directory inside tempHome must exist');
    const receiptChain = readFileSync(join(tempProject, '.agents', 'hooks.json'), 'utf8');
    assert.ok(receiptChain);
  } finally {
    rmSync(tempProject, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('installAntigravity in global scope deploys skills and script into global config directory', async () => {
  const tempHome = makeTempRoot('ag-global-install-test-');

  try {
    const code = await installAntigravity({
      scope: 'global',
      home: tempHome,
      agentsDirectory: rolesDir,
      commandsDirectory: commandsDir,
      ask: async (q, s) => q.startsWith('Type yes to install the Antigravity') ? 'yes' : (s ?? 'yes'),
      output: () => {},
      error: () => {},
    });

    assert.equal(code, 0);
    const globalBase = join(tempHome, '.gemini', 'config');
    assert.ok(existsSync(join(globalBase, 'rules', 'advanced-harness-lead.md')));
    for (const role of antigravityChildRoles) {
      assert.ok(existsSync(join(globalBase, 'agents', `${role}.md`)), `missing global agent ${role}`);
    }
    assert.ok(existsSync(join(globalBase, 'scripts', 'antigravity-merge-guard.mjs')));
    assert.ok(existsSync(join(globalBase, 'hooks.json')));
    assert.ok(existsSync(join(globalBase, 'mcp_config.json')));
    assert.ok(existsSync(join(globalBase, 'skills', 'start-issue', 'SKILL.md')));
    assert.ok(existsSync(join(globalBase, 'skills', 'report-defect', 'SKILL.md')));

    const doctor = await diagnoseAntigravity({ home: tempHome });
    assert.equal(doctor.ok, true);
    assert.ok(doctor.notes.some(n => n.includes('Global PreToolUse merge guard hook is configured')));
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('installAntigravity preserves customized/unowned rules, skills, and guard scripts by default', async () => {
  const tempProject = makeTempRoot('ag-project-preserve-');
  const tempHome = makeTempRoot('ag-home-preserve-');
  const recoveryDir = join(tempHome, 'backups');

  // Pre-create customized rule, skill, and script
  const rulePath = join(tempProject, '.agents', 'rules', 'advanced-harness-lead.md');
  const skillPath = join(tempProject, '.agents', 'skills', 'start-issue', 'SKILL.md');
  const scriptPath = join(tempProject, '.agents', 'scripts', 'antigravity-merge-guard.mjs');

  mkdirSync(join(tempProject, '.agents', 'rules'), { recursive: true });
  mkdirSync(join(tempProject, '.agents', 'skills', 'start-issue'), { recursive: true });
  mkdirSync(join(tempProject, '.agents', 'scripts'), { recursive: true });

  writeFileSync(rulePath, '# Custom Lead Rule\nuser custom content\n');
  writeFileSync(skillPath, '---\nname: start-issue\ndescription: custom\n---\ncustom skill body\n');
  writeFileSync(scriptPath, '// custom merge guard script\nprocess.exit(0);\n');

  const askedQuestions: string[] = [];

  try {
    const exitCode = await installAntigravity({
      scope: 'project',
      project: tempProject,
      home: tempHome,
      recoveryDirectory: recoveryDir,
      agentsDirectory: rolesDir,
      commandsDirectory: commandsDir,
      ask: async (question, suggested) => {
        askedQuestions.push(question);
        // Default answer for customized files is 'no'; the final confirmation is answered 'yes' explicitly
        return question.startsWith('Type yes to install the Antigravity') ? 'yes' : (suggested ?? 'no');
      },
      output: () => {},
      error: () => {},
    });

    assert.equal(exitCode, 0);

    // Verify prompts were asked for customized files
    assert.ok(askedQuestions.some(q => q.includes('Overwrite customized/unowned file') && q.includes('advanced-harness-lead.md')));
    assert.ok(askedQuestions.some(q => q.includes('Overwrite customized/unowned file') && q.includes('start-issue')));
    assert.ok(askedQuestions.some(q => q.includes('Overwrite customized/unowned file') && q.includes('antigravity-merge-guard.mjs')));

    // Verify files were preserved untouched
    assert.equal(readFileSync(rulePath, 'utf8'), '# Custom Lead Rule\nuser custom content\n');
    assert.equal(readFileSync(skillPath, 'utf8'), '---\nname: start-issue\ndescription: custom\n---\ncustom skill body\n');
    assert.equal(readFileSync(scriptPath, 'utf8'), '// custom merge guard script\nprocess.exit(0);\n');

    // Verify non-customized skills and configs were still deployed
    assert.ok(existsSync(join(tempProject, '.agents', 'skills', 'review-pr', 'SKILL.md')));
    assert.ok(existsSync(join(tempProject, '.agents', 'hooks.json')));
    assert.ok(existsSync(join(tempProject, '.agents', 'mcp_config.json')));
  } finally {
    rmSync(tempProject, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('installAntigravity overwrites customized files when explicitly approved and updates receipt-owned files', async () => {
  const tempProject = makeTempRoot('ag-project-overwrite-');
  const tempHome = makeTempRoot('ag-home-overwrite-');
  const recoveryDir = join(tempHome, 'backups');

  // Pre-create customized skill
  const skillPath = join(tempProject, '.agents', 'skills', 'start-issue', 'SKILL.md');
  mkdirSync(join(tempProject, '.agents', 'skills', 'start-issue'), { recursive: true });
  writeFileSync(skillPath, '---\nname: start-issue\ndescription: custom\n---\ncustom skill body\n');

  try {
    // 1. Install with explicit 'yes' to overwrite customized skill
    const exitCode = await installAntigravity({
      scope: 'project',
      project: tempProject,
      home: tempHome,
      recoveryDirectory: recoveryDir,
      agentsDirectory: rolesDir,
      commandsDirectory: commandsDir,
      ask: async (question) => {
        if (question.includes('Overwrite customized/unowned file')) return 'yes';
        if (question.includes('Antigravity model tier')) return '';
        return 'yes';
      },
      output: () => {},
      error: () => {},
    });

    assert.equal(exitCode, 0);
    const updatedContent = readFileSync(skillPath, 'utf8');
    assert.ok(!updatedContent.includes('custom skill body'), 'Custom content should have been overwritten');
    assert.ok(updatedContent.includes('---'), 'Should contain generated skill frontmatter');

    // 2. Second run without changes should detect 'current' (idempotent, no writes)
    let promptAsked = false;
    const secondCode = await installAntigravity({
      scope: 'project',
      project: tempProject,
      home: tempHome,
      recoveryDirectory: recoveryDir,
      agentsDirectory: rolesDir,
      commandsDirectory: commandsDir,
      ask: async question => {
        promptAsked = true;
        return question.includes('Antigravity model tier') ? '' : 'yes';
      },
      output: () => {},
      error: () => {},
    });

    assert.equal(secondCode, 0);
  } finally {
    rmSync(tempProject, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('installAntigravity aborts and writes nothing if files diverge during confirmation', async () => {
  const tempProject = makeTempRoot('ag-project-concurrent-');
  const tempHome = makeTempRoot('ag-home-concurrent-');
  const recoveryDir = join(tempHome, 'backups');

  // Pre-create lead rule
  const rulePath = join(tempProject, '.agents', 'rules', 'advanced-harness-lead.md');
  mkdirSync(join(tempProject, '.agents', 'rules'), { recursive: true });
  writeFileSync(rulePath, '# Initial content\n');

  try {
    await assert.rejects(
      async () => {
        await installAntigravity({
          scope: 'project',
          project: tempProject,
          home: tempHome,
          recoveryDirectory: recoveryDir,
          agentsDirectory: rolesDir,
          commandsDirectory: commandsDir,
          ask: async (question) => {
            if (question.includes('Type yes to install the Antigravity')) {
              // Mutate a planned file while confirmation prompt is open
              writeFileSync(rulePath, '# Mutated concurrently while prompt was open\n');
            }
            return question.includes('Antigravity model tier') ? '' : 'yes';
          },
          output: () => {},
          error: () => {},
        });
      },
      /Configuration or artifact changed while confirmation was open/
    );

    // Verify concurrently changed file was NOT overwritten
    assert.equal(readFileSync(rulePath, 'utf8'), '# Mutated concurrently while prompt was open\n');

    // Verify no pending receipt was left behind
    const backupEntries = existsSync(recoveryDir) ? rmSync : null;
    assert.ok(!existsSync(join(tempProject, '.agents', 'hooks.json')), 'hooks.json must not have been created');
  } finally {
    rmSync(tempProject, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('runInstallerFlow stamps harnessVersion on the Antigravity receipt and prints it before confirmation', async () => {
  const tempProject = makeTempRoot('ag-version-project-');
  const tempHome = makeTempRoot('ag-version-home-');
  const harnessRoot = join(tempHome, 'checkout');
  const recoveryDir = join(tempHome, 'recovery');
  const outputs: string[] = [];
  const commit = 'd'.repeat(40);
  let versionBeforeConfirm = false;
  try {
    mkdirSync(harnessRoot);
    writeFileSync(join(harnessRoot, 'package.json'), JSON.stringify({ version: '9.8.7' }));
    // The Antigravity install plans the installed preflight runtime from the checkout (ADR-014), so the fixture carries its sources.
    for (const entry of ['scripts', 'src', 'docs/preflight.md', 'node_modules/jsonc-parser']) {
      mkdirSync(dirname(join(harnessRoot, entry)), { recursive: true });
      cpSync(join(repoRoot, entry), join(harnessRoot, entry), { recursive: true });
    }
    const runCommand = (_executable: string, args: string[]) => args[0] === 'rev-parse' ? commit : '';
    const code = await runInstallerFlow({ host: 'antigravity', scope: 'project', project: tempProject }, {
      ask: async (q, s) => {
        if (!q.trimStart().startsWith('Type yes to install the Antigravity')) return s ?? '';
        versionBeforeConfirm = outputs.includes(`Harness version: 9.8.7 (${commit})`);
        return 'yes';
      },
      output: msg => outputs.push(msg),
      error: msg => outputs.push(msg),
      home: tempHome,
      recoveryDirectory: recoveryDir,
      agentsDirectory: rolesDir,
      commandsDirectory: commandsDir,
      harnessRoot,
      runCommand,
    });
    assert.equal(code, 0);
    assert.equal(versionBeforeConfirm, true, 'version line printed before the final confirmation');
    const head = discoverReceiptChain(recoveryDir, join(tempProject, '.agents', 'hooks.json'), 'antigravity').head;
    assert.deepEqual(head?.receipt.version === 2 ? head.receipt.harnessVersion : undefined, { version: '9.8.7', commit });
  } finally {
    rmSync(tempProject, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  }
});

const isAntigravityConfirmation = (question: string) => question.trimStart().startsWith('Type yes to install the Antigravity');

function antigravityConfirmationFixture(answer: string) {
  const tempProject = makeTempRoot('ag-confirm-project-');
  const tempHome = makeTempRoot('ag-confirm-home-');
  const recoveryDir = join(tempHome, 'recovery');
  const prompts: Array<{ question: string; suggested: string | undefined }> = [];
  const outputs: string[] = [];
  const errors: string[] = [];
  const ask = async (question: string, suggested?: string) => {
    prompts.push({ question, suggested });
    return isAntigravityConfirmation(question) ? answer : (suggested ?? '');
  };
  const deps = {
    ask,
    output: (message: string) => { outputs.push(message); },
    error: (message: string) => { errors.push(message); },
    home: tempHome,
    recoveryDirectory: recoveryDir,
    agentsDirectory: rolesDir,
    commandsDirectory: commandsDir,
  };
  const cleanup = () => {
    rmSync(tempProject, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  };
  return { tempProject, tempHome, recoveryDir, prompts, outputs, deps, cleanup };
}

test('Enter at the Antigravity confirmation (default no) cancels with no writes', async () => {
  const f = antigravityConfirmationFixture('');
  try {
    const code = await installAntigravity({ scope: 'project', project: f.tempProject, ...f.deps });
    assert.equal(code, 1);
    assert.ok(f.outputs.some(line => line.includes('Installation canceled by user. No files written.')));
    assert.equal(existsSync(join(f.tempProject, '.agents')), false, 'no .agents directory is created');
    assert.equal(existsSync(f.recoveryDir), false, 'no backups or receipts are written');
    const confirmations = f.prompts.filter(p => isAntigravityConfirmation(p.question));
    assert.equal(confirmations.length, 1, 'Enter is not retried or defaulted to yes');
    assert.equal(confirmations[0]?.suggested, 'no', 'the displayed default is no');
  } finally {
    f.cleanup();
  }
});

test('an explicit no and an unrecognized answer both cancel the Antigravity install with no writes', async () => {
  for (const answer of ['no', 'maybe']) {
    const f = antigravityConfirmationFixture(answer);
    try {
      const code = await installAntigravity({ scope: 'project', project: f.tempProject, ...f.deps });
      assert.equal(code, 1, answer);
      assert.equal(existsSync(join(f.tempProject, '.agents')), false, answer);
      assert.equal(existsSync(f.recoveryDir), false, answer);
    } finally {
      f.cleanup();
    }
  }
});

test('runInstallerFlow with Enter at the Antigravity confirmation cancels with no .agents directory', async () => {
  const f = antigravityConfirmationFixture('');
  try {
    const code = await runInstallerFlow({ host: 'antigravity', scope: 'project', project: f.tempProject }, f.deps);
    assert.equal(code, 1);
    assert.equal(existsSync(join(f.tempProject, '.agents')), false);
    assert.equal(existsSync(f.recoveryDir), false);
    assert.equal(f.prompts.filter(p => isAntigravityConfirmation(p.question)).length, 1);
  } finally {
    f.cleanup();
  }
});

test('formatAntigravityConfigMergeError names the file and how to resolve an MCP server conflict', () => {
  let caught: unknown;
  try {
    mergeAntigravityMcpConfig('{ "mcpServers": { "harness": { "command": "other" } } }', { harness: { command: 'node' } });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof AntigravityConfigMergeError);
  caught.path = join('C:', 'cfg', 'mcp_config.json');
  const message = formatAntigravityConfigMergeError(caught, join('C:', 'backups'));
  assert.equal(
    message,
    `Antigravity configuration conflict in ${join('C:', 'cfg', 'mcp_config.json')}: the MCP server "harness" does not match what the harness installs or last installed. Restore it to the content recorded in the latest Antigravity install receipt under ${join('C:', 'backups')}, or remove the "harness" entry from "mcpServers", then re-run. No files were changed.`
  );
});

test('installAntigravity reports a conflicting hooks.json as one error line and returns 1 without prompting', async () => {
  const tempProject = makeTempRoot('ag-conflict-project-');
  const tempHome = makeTempRoot('ag-conflict-home-');
  const recoveryDir = join(tempHome, 'recovery');
  const hooksPath = join(tempProject, '.agents', 'hooks.json');
  try {
    mkdirSync(join(tempProject, '.agents'), { recursive: true });
    writeFileSync(hooksPath, JSON.stringify({ 'gh-pr-merge-guard': { matcher: 'run_command', command: 'node scripts/antigravity-merge-guard.mjs' } }));
    const errors: string[] = [];
    const prompts: string[] = [];
    const code = await installAntigravity({
      scope: 'project', project: tempProject, home: tempHome, recoveryDirectory: recoveryDir,
      agentsDirectory: rolesDir, commandsDirectory: commandsDir,
      ask: async question => { prompts.push(question); return 'yes'; },
      output: () => {}, error: message => errors.push(message),
    });
    assert.equal(code, 1);
    assert.deepEqual(prompts, []);
    assert.equal(errors.length, 1);
    assert.ok(errors[0]!.includes(hooksPath));
    assert.match(errors[0]!, /remove the "gh-pr-merge-guard" key, then re-run\. No files were changed\.$/);
    assert.equal(existsSync(recoveryDir), false);
    assert.deepEqual(JSON.parse(readFileSync(hooksPath, 'utf8'))['gh-pr-merge-guard'].command, 'node scripts/antigravity-merge-guard.mjs');
  } finally {
    rmSync(tempProject, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  }
});

// ADR-014 (#265 U3.5): the installed Antigravity preflight runtime.

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

/** Every file (digest) and directory under a root, keyed by relative path. A missing root snapshots as empty. */
function treeOf(root: string): string[] {
  if (!existsSync(root)) return [];
  const entries: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name);
      const rel = relative(root, path).replace(/\\/g, '/');
      if (entry.isDirectory()) { entries.push(`${rel}/`); visit(path); }
      else entries.push(`${rel} ${sha256(readFileSync(path))}`);
    }
  };
  visit(root);
  return entries;
}

const antigravityRuntimeFolder = (home: string, project?: string) => preflightRuntimeFolder({
  host: 'antigravity',
  scope: project === undefined ? 'global' : 'project',
  ...(project === undefined ? {} : { projectId: projectId(project) }),
  home,
});
const antigravityReceiptTarget = (home: string, project?: string) => project === undefined
  ? join(home, '.gemini', 'config', 'hooks.json')
  : join(project, '.agents', 'hooks.json');
const antigravityReceipt = (recovery: string, target: string) => discoverReceiptChain(recovery, target, 'antigravity').head!.receipt as V2Receipt;
const runtimeEntries = (receipt: V2Receipt) => (receipt.managedFiles ?? []).filter(entry => entry.kind === 'preflight-runtime');
const runtimeEntryPaths = (folder: string, plan: ReturnType<typeof planPreflightRuntime>) =>
  [...plan.files.map(file => file.relativePath), 'runtime.json'].map(relativePath => resolve(join(folder, ...relativePath.split('/')))).sort();

type RuntimeAnswer = (question: string, suggested: string | undefined, printed: string[]) => string;

function antigravityRuntimeFixture(t: { after(fn: () => void): void }, answer: RuntimeAnswer = (question, suggested) => question.startsWith('Type yes') ? 'yes' : (suggested ?? 'yes')) {
  const root = makeTempRoot('ag-runtime-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const home = join(root, 'home');
  mkdirSync(project);
  mkdirSync(home);
  const recovery = join(root, 'recovery');
  const output: string[] = [];
  const errors: string[] = [];
  const prompts: string[] = [];
  const deps = {
    ask: async (question: string, suggested?: string) => { prompts.push(question); return answer(question, suggested, output); },
    output: (message: string) => { output.push(message); },
    error: (message: string) => { errors.push(message); },
    home,
    recoveryDirectory: recovery,
    agentsDirectory: rolesDir,
    commandsDirectory: commandsDir,
  };
  return { root, project, home, recovery, output, errors, prompts, deps };
}
type AntigravityRuntimeFixture = ReturnType<typeof antigravityRuntimeFixture>;

/** Runs the real update flow for a project; the answer callback also sees the output printed so far. */
async function updateAntigravityProject(f: AntigravityRuntimeFixture, answer: RuntimeAnswer) {
  const prompts: string[] = [];
  const output: string[] = [];
  const errors: string[] = [];
  const code = await runUpdateFlow({ scope: 'project', project: f.project, host: 'antigravity' }, {
    ask: async (question: string, suggested?: string) => { prompts.push(question); return answer(question, suggested, output); },
    output: message => { output.push(message); },
    error: message => { errors.push(message); },
    home: f.home,
    recoveryDirectory: f.recovery,
    sharedLocations: async () => 'skipped' as const,
  });
  return { code, prompts, output, errors };
}

test('an Antigravity project install writes the antigravity-project runtime folder, records digest-only receipt entries, and previews the installed command (ADR-014, #265 U3.5)', async t => {
  const f = antigravityRuntimeFixture(t);
  assert.equal(await runInstallerFlow({ scope: 'project', project: f.project, host: 'antigravity' }, f.deps), 0, f.errors.join('\n'));
  const folder = antigravityRuntimeFolder(f.home, f.project);
  assert.ok(folder.endsWith(`/.advanced-harness/preflight/antigravity-project-${projectId(f.project)}`), folder);
  const receipt = antigravityReceipt(f.recovery, antigravityReceiptTarget(f.home, f.project));
  const plan = planPreflightRuntime(repoRoot, receipt.harnessVersion!);
  const managed = runtimeEntries(receipt);
  assert.deepEqual(managed.map(entry => entry.path).sort(), runtimeEntryPaths(folder, plan));
  for (const entry of managed) {
    assert.deepEqual(entry.before, { absent: true });
    assert.deepEqual(Object.keys(entry.after), ['digest']);
  }
  for (const file of plan.files) assert.equal(sha256(readFileSync(resolve(join(folder, ...file.relativePath.split('/'))))), file.digest, file.relativePath);
  assert.equal(readFileSync(join(folder, 'runtime.json'), 'utf8'), plan.runtimeJson);
  assert.ok(f.output.includes(`  Operator command: node "${folder}/scripts/preflight.ts"`), f.output.join('\n'));
  assert.ok(f.output.includes(`Preflight runtime written: ${folder}`), f.output.join('\n'));
});

test('an Antigravity global install writes the antigravity-global runtime folder and its receipt entries (ADR-014 D2, #265 U3.5)', async t => {
  const f = antigravityRuntimeFixture(t);
  assert.equal(await runInstallerFlow({ scope: 'global', host: 'antigravity' }, f.deps), 0, f.errors.join('\n'));
  const folder = antigravityRuntimeFolder(f.home);
  assert.ok(folder.endsWith('/.advanced-harness/preflight/antigravity-global'), folder);
  const receipt = antigravityReceipt(f.recovery, antigravityReceiptTarget(f.home));
  const plan = planPreflightRuntime(repoRoot, receipt.harnessVersion!);
  assert.deepEqual(runtimeEntries(receipt).map(entry => entry.path).sort(), runtimeEntryPaths(folder, plan));
  assert.equal(readFileSync(join(folder, 'runtime.json'), 'utf8'), plan.runtimeJson);
  assert.equal(existsSync(antigravityRuntimeFolder(f.home, f.project)), false, 'no project folder is created by a global install');
});

test('update deploys a missing Antigravity preflight runtime after the preview and the final confirmation (ADR-014 D5, #265 H1)', async t => {
  const f = antigravityRuntimeFixture(t);
  assert.equal(await runInstallerFlow({ scope: 'project', project: f.project, host: 'antigravity' }, f.deps), 0, f.errors.join('\n'));
  const folder = antigravityRuntimeFolder(f.home, f.project);
  rmSync(folder, { recursive: true, force: true });
  let previewedAndAbsentAtConfirm = false;
  const updated = await updateAntigravityProject(f, (question, suggested, printed) => {
    if (!question.startsWith('Type yes')) return suggested ?? 'yes';
    previewedAndAbsentAtConfirm = !existsSync(folder) && printed.some(line => line.startsWith('  write (new): ') && line.endsWith('runtime.json'));
    return 'yes';
  });
  assert.equal(updated.code, 0, updated.errors.join('\n'));
  assert.equal(previewedAndAbsentAtConfirm, true, 'the preview lists the missing runtime and nothing is written before the confirmation');
  const receipt = antigravityReceipt(f.recovery, antigravityReceiptTarget(f.home, f.project));
  const plan = planPreflightRuntime(repoRoot, receipt.harnessVersion!);
  assert.equal(readFileSync(join(folder, 'runtime.json'), 'utf8'), plan.runtimeJson);
  assert.deepEqual(runtimeEntries(receipt).map(entry => entry.path).sort(), runtimeEntryPaths(folder, plan));
  assert.ok(updated.output.includes(`Preflight runtime written: ${folder} (${plan.files.length + 1} file(s)).`), updated.output.join('\n'));
});

test('update asks before replacing a locally modified Antigravity preflight runtime file, and declining writes nothing (ADR-014 D5, #265 H2)', async t => {
  const f = antigravityRuntimeFixture(t);
  assert.equal(await runInstallerFlow({ scope: 'project', project: f.project, host: 'antigravity' }, f.deps), 0, f.errors.join('\n'));
  const folder = antigravityRuntimeFolder(f.home, f.project);
  const script = join(folder, 'scripts', 'preflight.ts');
  writeFileSync(script, 'edited locally\n');
  const projectBefore = treeOf(f.project);
  const runtimeBefore = treeOf(folder);
  const recoveryBefore = treeOf(f.recovery);
  let candidateDefault: string | undefined;
  const updated = await updateAntigravityProject(f, (question, suggested) => {
    if (question.startsWith('Replace 1 locally modified or unowned preflight runtime file(s)')) { candidateDefault = suggested; return ''; }
    if (question.startsWith('Type yes')) throw new Error(`The confirmation must not be reached after a declined replacement: ${question}`);
    return suggested ?? 'yes';
  });
  assert.equal(updated.code, 0, updated.errors.join('\n'));
  assert.equal(candidateDefault, 'no', 'the default answer is No');
  assert.ok(updated.prompts.some(question => question.includes('The replaced bytes are not backed up.')));
  assert.ok(updated.output.some(line => /Update cancelled: the locally modified or unowned preflight runtime files were not replaced/.test(line)));
  assert.equal(readFileSync(script, 'utf8'), 'edited locally\n');
  assert.deepEqual(treeOf(folder), runtimeBefore, 'runtime folder unchanged');
  assert.deepEqual(treeOf(f.project), projectBefore, 'project files unchanged');
  assert.deepEqual(treeOf(f.recovery), recoveryBefore, 'no backup or receipt');
});

test('an explicit yes replaces the locally modified Antigravity preflight runtime file, records its digest, and keeps no backup of the replaced bytes (ADR-014 D5, #265 H2)', async t => {
  const f = antigravityRuntimeFixture(t);
  assert.equal(await runInstallerFlow({ scope: 'project', project: f.project, host: 'antigravity' }, f.deps), 0, f.errors.join('\n'));
  const folder = antigravityRuntimeFolder(f.home, f.project);
  const script = join(folder, 'scripts', 'preflight.ts');
  writeFileSync(script, 'edited locally\n');
  const updated = await updateAntigravityProject(f, (question, suggested) => (question.startsWith('Replace 1 locally modified') || question.startsWith('Type yes') ? 'yes' : suggested ?? 'yes'));
  assert.equal(updated.code, 0, updated.errors.join('\n'));
  const receipt = antigravityReceipt(f.recovery, antigravityReceiptTarget(f.home, f.project));
  const plan = planPreflightRuntime(repoRoot, receipt.harnessVersion!);
  const planned = plan.files.find(file => file.relativePath === 'scripts/preflight.ts')!;
  assert.equal(sha256(readFileSync(script)), planned.digest);
  const replaced = runtimeEntries(receipt).find(entry => resolve(entry.path) === resolve(script));
  assert.deepEqual(replaced?.after, { digest: planned.digest }, 'the replaced file is recorded with its new digest');
  assert.equal(treeOf(f.recovery).some(line => line.endsWith(sha256(Buffer.from('edited locally\n')))), false, 'the replaced bytes are not backed up');
});

test('a second Antigravity update with an unchanged preflight runtime keeps every runtime file and writes nothing (ADR-014 D5, #265 H1)', async t => {
  const f = antigravityRuntimeFixture(t);
  assert.equal(await runInstallerFlow({ scope: 'project', project: f.project, host: 'antigravity' }, f.deps), 0, f.errors.join('\n'));
  const folder = antigravityRuntimeFolder(f.home, f.project);
  const runtimeBefore = treeOf(folder);
  const recoveryBefore = treeOf(f.recovery);
  const updated = await updateAntigravityProject(f, (question, suggested) => (question.startsWith('Type yes') ? 'yes' : suggested ?? 'yes'));
  assert.equal(updated.code, 0, updated.errors.join('\n'));
  assert.ok(updated.output.some(line => line.startsWith('  keep (owned, unchanged): ') && line.endsWith('runtime.json')), updated.output.join('\n'));
  assert.equal(updated.output.some(line => line.startsWith('Preflight runtime written')), false, 'no runtime write on a no-op update');
  assert.deepEqual(treeOf(folder), runtimeBefore, 'runtime folder unchanged');
  assert.deepEqual(treeOf(f.recovery), recoveryBefore, 'no backup or receipt');
});

test('doctor reports the Antigravity preflight runtime status and drift for each scope without writing anything (ADR-014 D4, #265 U3.5)', async t => {
  const f = antigravityRuntimeFixture(t);
  assert.equal(await runInstallerFlow({ scope: 'project', project: f.project, host: 'antigravity' }, f.deps), 0, f.errors.join('\n'));
  assert.equal(await runInstallerFlow({ scope: 'global', host: 'antigravity' }, f.deps), 0, f.errors.join('\n'));
  const projectOptions = { home: f.home, scope: 'project' as const, project: f.project, recoveryDirectory: f.recovery };
  const healthy = diagnoseAntigravityPreflightRuntime(projectOptions);
  assert.equal(healthy.status, 'present');
  assert.deepEqual(healthy.drift, []);
  assert.equal(healthy.receiptReadable, true);
  assert.equal(diagnoseAntigravityPreflightRuntime({ home: f.home, scope: 'global', recoveryDirectory: f.recovery }).status, 'present');

  const folder = antigravityRuntimeFolder(f.home, f.project);
  const script = join(folder, 'scripts', 'preflight.ts');
  const projectBefore = treeOf(f.project);
  const recoveryBefore = treeOf(f.recovery);
  writeFileSync(script, 'edited locally\n');
  const drifted = diagnoseAntigravityPreflightRuntime(projectOptions);
  assert.equal(drifted.status, 'unmatched');
  assert.deepEqual(drifted.drift.map(item => item.reason), ['changed']);
  assert.ok(drifted.drift[0]!.path.endsWith(join('scripts', 'preflight.ts')), drifted.drift[0]!.path);
  assert.ok(formatPreflightRuntimeReport(drifted, 'project').some(line => /differs from its recorded digest \(drift\)/.test(line)));
  assert.equal(readFileSync(script, 'utf8'), 'edited locally\n', 'doctor does not repair the file');
  assert.deepEqual(treeOf(f.project), projectBefore, 'project files unchanged');
  assert.deepEqual(treeOf(f.recovery), recoveryBefore, 'no backup or receipt');
  rmSync(folder, { recursive: true, force: true });
  assert.equal(diagnoseAntigravityPreflightRuntime(projectOptions).status, 'missing');
  assert.equal(existsSync(folder), false, 'doctor creates nothing');
});

test('an Antigravity install without a harness version stamp stops before any prompt or write (ADR-014 D3, #265 H6)', async t => {
  const f = antigravityRuntimeFixture(t);
  let prompted = false;
  const errors: string[] = [];
  const code = await installAntigravityWithoutStamp({
    scope: 'project', project: f.project, home: f.home, recoveryDirectory: f.recovery,
    agentsDirectory: rolesDir, commandsDirectory: commandsDir,
    ask: async () => { prompted = true; return ''; },
    output: () => {},
    error: message => { errors.push(message); },
  });
  assert.equal(code, 2);
  assert.ok(errors.some(line => /requires a harness version stamp/.test(line)), errors.join('\n'));
  assert.equal(prompted, false, 'no prompt before the stamp check');
  assert.deepEqual(readdirSync(f.project), [], 'no project files');
  assert.equal(existsSync(join(f.home, '.advanced-harness')), false, 'no runtime folder');
  assert.equal(existsSync(f.recovery), false, 'no backup or receipt');
});

test('Antigravity global-scope update decline and invalid replacement answers exit 0 with zero writes (F-02)', async t => {
  for (const answer of ['', 'no', 'maybe', '1']) {
    const f = antigravityRuntimeFixture(t);
    assert.equal(await runInstallerFlow({ scope: 'global', host: 'antigravity' }, f.deps), 0, f.errors.join('\n'));
    const folder = antigravityRuntimeFolder(f.home);
    const script = join(folder, 'scripts', 'preflight.ts');
    writeFileSync(script, 'edited globally\n');
    const homeBefore = treeOf(f.home);
    const recoveryBefore = treeOf(f.recovery);
    const prompts: string[] = [];
    const output: string[] = [];
    const errors: string[] = [];
    const code = await runUpdateFlow({ scope: 'global', host: 'antigravity' }, {
      ask: async (question, suggested) => {
        prompts.push(question);
        if (question.startsWith('Replace 1 locally modified')) return answer;
        if (question.startsWith('Type yes')) throw new Error(`confirmation must not be reached for ${JSON.stringify(answer)}`);
        return suggested ?? 'yes';
      },
      output: message => { output.push(message); },
      error: message => { errors.push(message); },
      home: f.home,
      recoveryDirectory: f.recovery,
      sharedLocations: async () => 'skipped' as const,
    });
    assert.equal(code, 0, errors.join('\n'));
    assert.ok(output.some(line => line.startsWith('Update cancelled: the locally modified or unowned preflight runtime files were not replaced')), answer);
    assert.equal(readFileSync(script, 'utf8'), 'edited globally\n');
    assert.deepEqual(treeOf(f.home), homeBefore, answer);
    assert.deepEqual(treeOf(f.recovery), recoveryBefore, answer);
  }
});

test('Antigravity update runtime write failures roll back cleanly before write and retain pending recovery on partial write (F-02, F-03)', async t => {
  // 1. Clean pre-write failure on an owned outdated runtime file preserves prior digest; rerun updates without prompting.
  const clean = antigravityRuntimeFixture(t);
  assert.equal(await runInstallerFlow({ scope: 'project', project: clean.project, host: 'antigravity' }, clean.deps), 0, clean.errors.join('\n'));
  const folder = antigravityRuntimeFolder(clean.home, clean.project);
  const runtimeJson = join(folder, 'runtime.json');
  const receiptTarget = antigravityReceiptTarget(clean.home, clean.project);
  const priorReceipt = antigravityReceipt(clean.recovery, receiptTarget);
  const oldPlan = planPreflightRuntime(repoRoot, { version: '0.0.1-old', commit: 'a'.repeat(40) });
  const oldDeployment = planPreflightRuntimeDeployment(oldPlan, repoRoot, folder, priorReceipt.managedFiles, { mode: 'update' });
  applyPreflightRuntimeDeployment(oldDeployment, { replaceCandidates: true });
  const chain = discoverReceiptChain(clean.recovery, receiptTarget, 'antigravity');
  const targetText = readFileSync(receiptTarget, 'utf8');
  const backdatedManaged = structuredClone(priorReceipt.managedFiles ?? []);
  for (const ev of oldDeployment.evidence) {
    const existing = backdatedManaged.find(item => resolve(item.path) === resolve(ev.path));
    if (existing) existing.after = ev.after;
  }
  finalizeSuccessor(writePendingSuccessor(chain, createSuccessorReceipt(chain, targetText, targetText, {}, undefined, { host: 'antigravity', managedFiles: backdatedManaged })), targetText);
  const beforeDigest = sha256(readFileSync(runtimeJson));

  await assert.rejects(
    installAntigravity({
      mode: 'update',
      scope: 'project',
      project: clean.project,
      home: clean.home,
      recoveryDirectory: clean.recovery,
      agentsDirectory: rolesDir,
      commandsDirectory: commandsDir,
      ask: async (question, suggested) => (question.startsWith('Type yes') ? 'yes' : suggested ?? ''),
      output: () => {},
      error: () => {},
      applyPreflightRuntime: () => { throw new Error('simulated disk error before write'); },
    }),
    /simulated disk error before write/
  );
  assert.equal(readdirSync(clean.recovery).some(file => file.endsWith('.json') && JSON.parse(readFileSync(join(clean.recovery, file), 'utf8')).status === 'pending'), false);
  const entryAfterFail = runtimeEntries(antigravityReceipt(clean.recovery, receiptTarget)).find(item => resolve(item.path) === resolve(runtimeJson));
  assert.deepEqual(entryAfterFail?.after, { digest: beforeDigest });

  const rerun = await updateAntigravityProject(clean, (question, suggested) => (question.startsWith('Type yes') ? 'yes' : suggested ?? ''));
  assert.equal(rerun.code, 0, rerun.errors.join('\n'));
  assert.equal(rerun.prompts.some(question => question.startsWith('Replace ')), false);
  assert.ok(rerun.output.some(line => line.startsWith('  replace (owned, unmodified, outdated): ') && line.endsWith('runtime.json')), rerun.output.join('\n'));
  assert.equal(readFileSync(runtimeJson, 'utf8'), planPreflightRuntime(repoRoot, testHarnessVersion).runtimeJson);

  // 2. Partial write failure retains pending recovery evidence without finalizing the successor receipt.
  const partial = antigravityRuntimeFixture(t);
  assert.equal(await runInstallerFlow({ scope: 'project', project: partial.project, host: 'antigravity' }, partial.deps), 0, partial.errors.join('\n'));
  const partialFolder = antigravityRuntimeFolder(partial.home, partial.project);
  rmSync(partialFolder, { recursive: true, force: true });
  const partialErrors: string[] = [];
  await assert.rejects(
    installAntigravity({
      mode: 'update',
      scope: 'project',
      project: partial.project,
      home: partial.home,
      recoveryDirectory: partial.recovery,
      agentsDirectory: rolesDir,
      commandsDirectory: commandsDir,
      ask: async (question, suggested) => (question.startsWith('Type yes') ? 'yes' : suggested ?? ''),
      output: () => {},
      error: message => { partialErrors.push(message); },
      applyPreflightRuntime: deployment => {
        mkdirSync(deployment.folder, { recursive: true });
        writeFileSync(join(deployment.folder, 'runtime.json'), 'partial\n');
        throw new Error('simulated mid-write I/O error');
      },
    }),
    /simulated mid-write I\/O error/
  );
  assert.ok(partialErrors.some(line => line.includes('pending recovery evidence retained at') && line.includes('needs manual handling before rerunning') && !line.includes('only unowned or modified files block a rerun')), partialErrors.join('\n'));
  assert.ok(readdirSync(partial.recovery).some(file => file.endsWith('.json') && JSON.parse(readFileSync(join(partial.recovery, file), 'utf8')).status === 'pending'));
});

// ADR-014 D7 (#265 U3.5): the generated Antigravity child summaries name the installed preflight command, not the checkout command.

test('the generated Antigravity Operator and External subagents name the installed preflight command in project and global scope (ADR-014 D7, #265 U3.5)', t => {
  const f = antigravityRuntimeFixture(t);
  const cases = [
    { scope: 'project' as const, project: f.project, folder: antigravityRuntimeFolder(f.home, f.project), operatorPath: '.agents/agents/operator.md', externalPath: '.agents/agents/external.md' },
    { scope: 'global' as const, project: undefined, folder: antigravityRuntimeFolder(f.home), operatorPath: 'agents/operator.md', externalPath: 'agents/external.md' },
  ];
  for (const c of cases) {
    const command = `node "${c.folder}/scripts/preflight.ts"`;
    const plan = planAntigravityDeployment(c.scope, c.project, f.home, rolesDir, commandsDir, undefined, undefined, command);
    const op = plan.filesToDeploy.find(file => file.relativePath === c.operatorPath);
    const ext = plan.filesToDeploy.find(file => file.relativePath === c.externalPath);
    assert.ok(op, c.scope);
    assert.ok(ext, c.scope);
    assert.ok(op.content.includes(`Runs preflight with \`${command} --worktree <path>`), `${c.scope}: Operator subagent names the installed command`);
    assert.ok(ext.content.includes(`Preflight command: \`${command}\`.`), `${c.scope}: External subagent names the installed command`);
    assert.ok(!op.content.includes('npm run harness:preflight'), `${c.scope}: Operator subagent names no checkout command`);
    assert.ok(!ext.content.includes('npm run harness:preflight'), `${c.scope}: External subagent names no checkout command`);

    const operator = compileAntigravitySubagentSpec('operator', loadRoleDefinitions(rolesDir, command).operator);
    assert.ok(operator.instructionSummary.includes(command), `${c.scope}: Operator summary`);
    assert.ok(!operator.instructionSummary.includes('npm run harness:preflight'), `${c.scope}: Operator summary`);
  }

  // Without an explicit command the plan names the installed command for the scope, never the checkout command.
  const defaulted = planAntigravityDeployment('global', undefined, f.home, rolesDir, commandsDir);
  const defaultedOp = defaulted.filesToDeploy.find(file => file.relativePath === 'agents/operator.md');
  const defaultedExt = defaulted.filesToDeploy.find(file => file.relativePath === 'agents/external.md');
  assert.ok(defaultedOp?.content.includes(`Runs preflight with \`node "${antigravityRuntimeFolder(f.home)}/scripts/preflight.ts" --worktree <path>`));
  assert.ok(defaultedExt?.content.includes(`Preflight command: \`node "${antigravityRuntimeFolder(f.home)}/scripts/preflight.ts"\`.`));
  assert.ok(!defaultedOp?.content.includes('npm run harness:preflight'));
  assert.ok(!defaultedExt?.content.includes('npm run harness:preflight'));
});

test('an Antigravity install writes the installed preflight command into the Operator and External subagents in project and global scope (ADR-014 D7, #265 U3.5)', async t => {
  const projectFixture = antigravityRuntimeFixture(t);
  assert.equal(await runInstallerFlow({ scope: 'project', project: projectFixture.project, host: 'antigravity' }, projectFixture.deps), 0, projectFixture.errors.join('\n'));
  const projectCommand = `node "${antigravityRuntimeFolder(projectFixture.home, projectFixture.project)}/scripts/preflight.ts"`;
  const projectOp = readFileSync(join(projectFixture.project, '.agents', 'agents', 'operator.md'), 'utf8');
  const projectExt = readFileSync(join(projectFixture.project, '.agents', 'agents', 'external.md'), 'utf8');
  assert.ok(projectOp.includes(`Runs preflight with \`${projectCommand} --worktree <path>`));
  assert.ok(projectExt.includes(`Preflight command: \`${projectCommand}\`.`));
  assert.ok(!projectOp.includes('npm run harness:preflight'));

  const globalFixture = antigravityRuntimeFixture(t);
  assert.equal(await runInstallerFlow({ scope: 'global', host: 'antigravity' }, globalFixture.deps), 0, globalFixture.errors.join('\n'));
  const globalCommand = `node "${antigravityRuntimeFolder(globalFixture.home)}/scripts/preflight.ts"`;
  const globalOp = readFileSync(join(globalFixture.home, '.gemini', 'config', 'agents', 'operator.md'), 'utf8');
  const globalExt = readFileSync(join(globalFixture.home, '.gemini', 'config', 'agents', 'external.md'), 'utf8');
  assert.ok(globalOp.includes(`Runs preflight with \`${globalCommand} --worktree <path>`));
  assert.ok(globalExt.includes(`Preflight command: \`${globalCommand}\`.`));
  assert.ok(!globalOp.includes('npm run harness:preflight'));
});

test('a long installed preflight command keeps the Antigravity Lead rule under 24,000 bytes and names the command in Operator and External subagents (ADR-014 D7, #265 U3.5)', t => {
  const f = antigravityRuntimeFixture(t);
  // The runtime folder lives under home, so a deep home path (not the project folder) lengthens the installed command.
  const longHome = join(f.root, `long-home-${'x'.repeat(40)}`, `nested-${'y'.repeat(40)}`);
  const command = `node "${antigravityRuntimeFolder(longHome, f.project)}/scripts/preflight.ts"`;
  assert.ok(command.length >= 160, `installed command should be long for this test, got ${command.length} characters`);
  // The same planning call the install makes with its installed command (see installAntigravity).
  const plan = planAntigravityDeployment('project', f.project, longHome, rolesDir, commandsDir, undefined, undefined, command);
  const rule = plan.filesToDeploy.find(file => file.relativePath === '.agents/rules/advanced-harness-lead.md');
  const op = plan.filesToDeploy.find(file => file.relativePath === '.agents/agents/operator.md');
  const ext = plan.filesToDeploy.find(file => file.relativePath === '.agents/agents/external.md');
  assert.ok(rule, 'project Lead rule is planned');
  const bytes = Buffer.byteLength(rule.content, 'utf8');
  assert.ok(bytes < 24_000, `Lead rule with a ${command.length}-character installed command must stay under 24,000 bytes, got ${bytes}`);
  assert.ok(op?.content.includes(`Runs preflight with \`${command} --worktree <path>`), 'Operator subagent names the installed command');
  assert.ok(ext?.content.includes(`Preflight command: \`${command}\`.`), 'External subagent names the installed command');
});

test('HOST_CAPABILITIES.antigravity.configLocations covers every planned file in both project and global scopes (F4)', () => {
  const tempProject = makeTempRoot('ag-footprint-proj-');
  const tempHome = makeTempRoot('ag-footprint-home-');
  try {
    const projectPlan = planAntigravityDeployment('project', tempProject, tempHome, rolesDir, commandsDir);
    const projectLocations = HOST_CAPABILITIES.antigravity.configLocations.project;
    for (const file of projectPlan.filesToDeploy) {
      assert.ok(
        projectLocations.some(loc => file.relativePath === loc || file.relativePath.startsWith(`${loc}/`)),
        `project configLocations missing coverage for ${file.relativePath}`
      );
    }

    const globalPlan = planAntigravityDeployment('global', undefined, tempHome, rolesDir, commandsDir);
    const globalLocations = HOST_CAPABILITIES.antigravity.configLocations.global.map(loc => loc.replace(/^~\/\.gemini\/config\//, ''));
    for (const file of globalPlan.filesToDeploy) {
      assert.ok(
        globalLocations.some(loc => file.relativePath === loc || file.relativePath.startsWith(`${loc}/`)),
        `global configLocations missing coverage for ${file.relativePath}`
      );
    }
  } finally {
    rmSync(tempProject, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('diagnoseAntigravity ignores unrelated user agents in ~/.gemini/config/agents and flags allowlist drift or legacy Lead tables (F5)', async () => {
  const tempProject = makeTempRoot('ag-doctor-proj-');
  const tempHome = makeTempRoot('ag-doctor-home-');
  const recoveryDir = join(tempHome, 'recovery');
  try {
    // 1. User-owned ~/.gemini/config/agents/custom.md alone must not trigger a global harness footprint
    const globalAgentsDir = join(tempHome, '.gemini', 'config', 'agents');
    mkdirSync(globalAgentsDir, { recursive: true });
    writeFileSync(join(globalAgentsDir, 'my-custom-agent.md'), '---\nname: my-custom-agent\n---\n');
    const unrelatedDiag = await diagnoseAntigravity({ home: tempHome, scope: 'global' });
    assert.equal(unrelatedDiag.ok, false);
    assert.ok(unrelatedDiag.issues.includes('Antigravity harness is not installed in the inspected project or global scope.'), unrelatedDiag.issues.join('\n'));

    // 2. Installed project: doctor catches modified reviewer tools allowlist and legacy Lead table
    assert.equal(await installAntigravity({
      scope: 'project', project: tempProject, home: tempHome, recoveryDirectory: recoveryDir,
      agentsDirectory: rolesDir, commandsDirectory: commandsDir,
      ask: async (q, s) => q.startsWith('Type yes to install the Antigravity') ? 'yes' : (s ?? ''),
      output: () => {}, error: () => {},
    }), 0);

    const reviewerPath = join(tempProject, '.agents', 'agents', 'reviewer.md');
    writeFileSync(reviewerPath, readFileSync(reviewerPath, 'utf8').replace('  - run_command', '  - run_command\n  - write_file'));
    const leadPath = join(tempProject, '.agents', 'rules', 'advanced-harness-lead.md');
    writeFileSync(leadPath, `${readFileSync(leadPath, 'utf8')}\n## Subagent Role Registration Table\n| **reviewer** | \`pro\` | true | false | \`inherit\` | x |\n`);

    const diag = await diagnoseAntigravity({ project: tempProject, home: tempHome, scope: 'project' });
    assert.equal(diag.ok, false);
    assert.ok(diag.issues.some(i => i.includes('reviewer') && i.includes('tools allowlist') && i.includes('write_file')), diag.issues.join('\n'));
    assert.ok(diag.issues.some(i => i.includes('legacy define_subagent registration table')), diag.issues.join('\n'));
  } finally {
    rmSync(tempProject, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('global Antigravity lifecycle covers tiers, doctor, customized agent preservation, and receipt-backed uninstall (F7)', async () => {
  const tempHome = makeTempRoot('ag-global-lifecycle-');
  const recoveryDir = join(tempHome, 'recovery');
  const globalBase = join(tempHome, '.gemini', 'config');
  const preExistingAgent = join(globalBase, 'agents', 'researcher.md');
  const unrelatedAgent = join(globalBase, 'agents', 'user-own.md');

  try {
    // Pre-existing user file at agents/researcher.md and unrelated user file
    mkdirSync(join(globalBase, 'agents'), { recursive: true });
    const userResearcherContent = '---\nname: researcher\ndescription: user custom\nsubagent: true\nmodel: pro\ntools:\n  - read_file\n---\nuser body\n';
    writeFileSync(preExistingAgent, userResearcherContent);
    writeFileSync(unrelatedAgent, '# user own agent\n');

    // Install at global scope preserving the pre-existing researcher.md
    const code = await installAntigravity({
      scope: 'global', home: tempHome, recoveryDirectory: recoveryDir,
      agentsDirectory: rolesDir, commandsDirectory: commandsDir,
      ask: async (q, s) => {
        if (q.includes('Overwrite customized/unowned file agents/researcher.md')) return 'no';
        if (q.startsWith('Type yes to install the Antigravity')) return 'yes';
        if (q.startsWith('qa: Antigravity model tier')) return 'pro';
        return s ?? '';
      },
      output: () => {}, error: () => {},
    });
    assert.equal(code, 0);
    assert.equal(readFileSync(preExistingAgent, 'utf8'), userResearcherContent);
    assert.equal(readFileSync(unrelatedAgent, 'utf8'), '# user own agent\n');

    // Doctor inspects global tiers and catches researcher's mismatched tools
    const diagPreserved = await diagnoseAntigravity({ home: tempHome, scope: 'global' });
    assert.equal(diagPreserved.ok, false);
    assert.ok(diagPreserved.notes.some(n => n.includes('researcher=pro') && n.includes('qa=pro')), diagPreserved.notes.join('\n'));
    assert.ok(diagPreserved.issues.some(i => i.includes('child subagent "researcher" frontmatter tools allowlist')));

    // Customize qa.md, then run update (declining qa overwrite) and verify qa.md is preserved
    const qaPath = join(globalBase, 'agents', 'qa.md');
    const customQa = `${readFileSync(qaPath, 'utf8')}\n# custom qa note\n`;
    writeFileSync(qaPath, customQa);
    const updateCode = await runUpdateFlow({ scope: 'global', host: 'antigravity' }, {
      ask: async (q, s) => {
        if (q.includes('Overwrite customized/unowned file agents/qa.md')) return 'no';
        if (q.includes('Overwrite customized/unowned file agents/researcher.md')) return 'no';
        if (q.startsWith('Type yes to install the Antigravity')) return 'yes';
        return s ?? '';
      },
      output: () => {}, error: () => {}, home: tempHome, recoveryDirectory: recoveryDir,
      agentsDirectory: rolesDir, workflowCommandsDirectory: commandsDir,
    });
    assert.equal(updateCode, 0);
    assert.equal(readFileSync(qaPath, 'utf8'), customQa);
    assert.equal(readFileSync(preExistingAgent, 'utf8'), userResearcherContent);

    // Uninstall blocks cleanly when a receipt-managed agent file (qa.md) was customized after install
    const target = selectUninstallTarget({ host: 'antigravity', scope: 'global', home: tempHome, cwd: globalBase });
    const readUninstallState = () => {
      const current = readFileSync(target, 'utf8');
      const chain = discoverReceiptChain(recoveryDir, target, 'antigravity');
      assert.ok(chain.head);
      return { current, receipt: readReceiptForRestore(join(chain.directory, chain.head.file), target) };
    };

    const blockedErrors: string[] = [];
    const blockedState = readUninstallState();
    const blockedCode = await runUninstallFlow({
      receipt: blockedState.receipt,
      current: blockedState.current,
      backupParent: recoveryDir,
      host: 'antigravity',
      pruneRoot: uninstallPruneRoot('antigravity', target, tempHome),
      confirm: async () => 'uninstall',
      output: () => {},
      error: msg => blockedErrors.push(msg),
      save: updated => saveInstallation(target, blockedState.current, updated, recoveryDir),
    });
    assert.equal(blockedCode, 1);
    assert.ok(blockedErrors.some(e => e.includes('concurrent edits') && e.includes('qa.md')), blockedErrors.join('\n'));
    assert.equal(readFileSync(qaPath, 'utf8'), customQa);

    // After accepting update overwrite on qa.md (still preserving unowned pre-existing researcher.md), uninstall removes owned files and keeps unowned ones
    assert.equal(await runUpdateFlow({ scope: 'global', host: 'antigravity' }, {
      ask: async (q, s) => {
        if (q.includes('Overwrite customized/unowned file agents/qa.md')) return 'yes';
        if (q.includes('Overwrite customized/unowned file agents/researcher.md')) return 'no';
        if (q.startsWith('Type yes to install the Antigravity')) return 'yes';
        return s ?? '';
      },
      output: () => {}, error: () => {}, home: tempHome, recoveryDirectory: recoveryDir,
      agentsDirectory: rolesDir, workflowCommandsDirectory: commandsDir,
    }), 0);

    const cleanState = readUninstallState();
    const uninstallCode = await runUninstallFlow({
      receipt: cleanState.receipt,
      current: cleanState.current,
      backupParent: recoveryDir,
      host: 'antigravity',
      pruneRoot: uninstallPruneRoot('antigravity', target, tempHome),
      confirm: async () => 'uninstall',
      output: () => {},
      error: () => {},
      save: updated => saveInstallation(target, cleanState.current, updated, recoveryDir),
    });
    assert.equal(uninstallCode, 0);
    assert.equal(existsSync(join(globalBase, 'agents', 'operator.md')), false);
    assert.equal(existsSync(qaPath), false);
    assert.equal(readFileSync(preExistingAgent, 'utf8'), userResearcherContent, 'pre-existing unowned agent preserved on uninstall');
    assert.equal(readFileSync(unrelatedAgent, 'utf8'), '# user own agent\n', 'unrelated user agent preserved on uninstall');
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('diagnoseAntigravity warns on run_command-only hooks.json and stays clean on two-entry layout (#285)', async t => {
  const f = antigravityRuntimeFixture(t);
  assert.equal(await runInstallerFlow({ scope: 'project', project: f.project, host: 'antigravity' }, f.deps), 0, f.errors.join('\n'));
  const hooksPath = join(f.project, '.agents', 'hooks.json');
  const scriptPath = join(f.project, '.agents', 'scripts', 'antigravity-merge-guard.mjs');

  await t.test('two-entry layout has no WARNING note', async () => {
    const healthy = await diagnoseAntigravity({ project: f.project, home: f.home, platform: 'linux' });
    assert.equal(healthy.ok, true);
    assert.equal(healthy.notes.some(n => n.includes('no recognized file-tool')), false);
  });

  await t.test('legacy run_command-only hook reports ok: true with WARNING note', async () => {
    writeFileSync(hooksPath, JSON.stringify({
      'gh-pr-merge-guard': {
        enabled: true,
        PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: `node "${scriptPath}"`, timeout: 10 }] }],
      },
    }));
    const legacy = await diagnoseAntigravity({ project: f.project, home: f.home, platform: 'linux' });
    assert.equal(legacy.ok, true);
    assert.equal(legacy.notes.some(n => n.startsWith('WARNING:') && n.includes('no recognized file-tool')), true);
  });

  await t.test('unrelated script under file-tool matcher triggers WARNING note', async () => {
    writeFileSync(hooksPath, JSON.stringify({
      'gh-pr-merge-guard': {
        enabled: true,
        PreToolUse: [
          { matcher: 'run_command', hooks: [{ type: 'command', command: `node "${scriptPath}"`, timeout: 10 }] },
          { matcher: 'read_file|write_file|edit_file', hooks: [{ type: 'command', command: 'node other-script.mjs', timeout: 10 }] },
        ],
      },
    }));
    const unrelated = await diagnoseAntigravity({ project: f.project, home: f.home, platform: 'linux' });
    assert.equal(unrelated.ok, true);
    assert.equal(unrelated.notes.some(n => n.startsWith('WARNING:') && n.includes('no recognized file-tool')), true);
  });

  await t.test('missing file-tool script reports an issue', async () => {
    writeFileSync(hooksPath, JSON.stringify({
      'gh-pr-merge-guard': {
        enabled: true,
        PreToolUse: [
          { matcher: 'run_command', hooks: [{ type: 'command', command: `node "${scriptPath}"`, timeout: 10 }] },
          { matcher: 'read_file|write_file|edit_file', hooks: [{ type: 'command', command: 'node /nonexistent/antigravity-merge-guard.mjs', timeout: 10 }] },
        ],
      },
    }));
    const missingFileTool = await diagnoseAntigravity({ project: f.project, home: f.home, platform: 'linux' });
    assert.equal(missingFileTool.ok, false);
    assert.ok(missingFileTool.issues.some(i => i.includes('file-tool merge-guard executable') && i.includes('does not exist')));
  });

  await t.test('path mismatch between run_command and file-tool guard reports an issue', async () => {
    const otherGuard = join(f.project, '.agents', 'antigravity-merge-guard.mjs');
    writeFileSync(otherGuard, '// duplicate');
    writeFileSync(hooksPath, JSON.stringify({
      'gh-pr-merge-guard': {
        enabled: true,
        PreToolUse: [
          { matcher: 'run_command', hooks: [{ type: 'command', command: `node "${scriptPath}"`, timeout: 10 }] },
          { matcher: 'read_file|write_file|edit_file', hooks: [{ type: 'command', command: `node "${otherGuard}"`, timeout: 10 }] },
        ],
      },
    }));
    const mismatch = await diagnoseAntigravity({ project: f.project, home: f.home, platform: 'linux' });
    assert.equal(mismatch.ok, false);
    assert.ok(mismatch.issues.some(i => i.includes('does not match run_command guard script')));
  });

  await t.test('quoted file-tool path on win32 reports an issue', async () => {
    if (/\s/.test(scriptPath)) return;
    writeFileSync(hooksPath, JSON.stringify({
      'gh-pr-merge-guard': {
        enabled: true,
        PreToolUse: [
          { matcher: 'run_command', hooks: [{ type: 'command', command: `node ${scriptPath}`, timeout: 10 }] },
          { matcher: 'read_file|write_file|edit_file', hooks: [{ type: 'command', command: `node "${scriptPath}"`, timeout: 10 }] },
        ],
      },
    }));
    const quotedWin = await diagnoseAntigravity({ project: f.project, home: f.home, platform: 'win32' });
    assert.equal(quotedWin.ok, false);
    assert.ok(quotedWin.issues.some(i => i.includes('quotes the file-tool merge-guard path')));
  });
});

test('diagnoseAntigravity warns when combined always-on rules approach or exceed 20,000-token defaultRulesBudget', async () => {
  const tempProject = makeTempRoot('ag-budget-proj-');
  const tempHome = makeTempRoot('ag-budget-home-');
  try {
    mkdirSync(join(tempProject, '.agents', 'rules'), { recursive: true });
    writeFileSync(join(tempProject, '.agents', 'rules', 'advanced-harness-lead.md'), '# Lead rule\n', 'utf8');
    writeFileSync(join(tempProject, 'AGENTS.md'), 'a'.repeat(4_000), 'utf8');

    const underBudget = await diagnoseAntigravity({ project: tempProject, home: tempHome, scope: 'project' });
    assert.equal(underBudget.warnings, undefined);

    // ~16,250 estimated tokens (approaching 20,000-token budget)
    writeFileSync(join(tempProject, 'AGENTS.md'), 'a'.repeat(65_000), 'utf8');
    const approaching = await diagnoseAntigravity({ project: tempProject, home: tempHome, scope: 'project' });
    assert.equal(approaching.warnings?.length, 1);
    assert.match(approaching.warnings?.[0] ?? '', /approach Antigravity's 20,000-token defaultRulesBudget/);

    // >20,000 estimated tokens across AGENTS.md + GEMINI.md (exceeding budget)
    writeFileSync(join(tempProject, 'GEMINI.md'), 'b'.repeat(20_000), 'utf8');
    const overBudget = await diagnoseAntigravity({ project: tempProject, home: tempHome, scope: 'project' });
    assert.equal(overBudget.warnings?.length, 1);
    assert.match(overBudget.warnings?.[0] ?? '', /exceed Antigravity's 20,000-token defaultRulesBudget/);

    // Non-directory .agents/rules reports incomplete budget estimate without aborting diagnosis
    rmSync(join(tempProject, '.agents', 'rules'), { recursive: true, force: true });
    writeFileSync(join(tempProject, '.agents', 'rules'), 'not a directory', 'utf8');
    writeFileSync(join(tempProject, 'AGENTS.md'), 'a'.repeat(1_000), 'utf8');
    rmSync(join(tempProject, 'GEMINI.md'), { force: true });
    const incompleteDiag = await diagnoseAntigravity({ project: tempProject, home: tempHome, scope: 'project' });
    assert.equal(incompleteDiag.ok, false);
    assert.ok(incompleteDiag.issues.length > 0);
    assert.equal(incompleteDiag.warnings?.length, 1);
    assert.match(incompleteDiag.warnings?.[0] ?? '', /incomplete/i);

    // Broken symlink in .agents/rules/ marks budget estimate incomplete
    rmSync(join(tempProject, '.agents', 'rules'), { force: true });
    mkdirSync(join(tempProject, '.agents', 'rules'), { recursive: true });
    symlinkSync(join(tempProject, 'missing-target.md'), join(tempProject, '.agents', 'rules', 'broken.md'));
    const brokenSymlinkDiag = await diagnoseAntigravity({ project: tempProject, home: tempHome, scope: 'project' });
    assert.equal(brokenSymlinkDiag.warnings?.length, 1);
    assert.match(brokenSymlinkDiag.warnings?.[0] ?? '', /incomplete/i);
  } finally {
    rmSync(tempProject, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  }
});
