import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isGhPrMergeCommand, evaluatePreToolUse } from '../scripts/antigravity-merge-guard.ts';
import { getAntigravityMergeGuardMjsSource } from '../src/antigravity-compiler.ts';
import { makeTempRoot } from './temp-directory.ts';
import { join } from 'node:path';
import { writeFileSync, rmSync } from 'node:fs';

test('isGhPrMergeCommand accurately detects gh pr merge variants and evasions', () => {
  // Direct calls
  assert.equal(isGhPrMergeCommand('gh pr merge'), true);
  assert.equal(isGhPrMergeCommand('gh pr merge 42'), true);
  assert.equal(isGhPrMergeCommand('gh pr merge 42 --auto --squash'), true);
  assert.equal(isGhPrMergeCommand('gh.exe pr merge 42'), true);
  assert.equal(isGhPrMergeCommand('GH PR MERGE'), true);

  // Quoted executable and subcommands
  assert.equal(isGhPrMergeCommand('"gh" pr merge 42'), true);
  assert.equal(isGhPrMergeCommand('\'gh\' pr merge 42'), true);
  assert.equal(isGhPrMergeCommand('"gh.exe" pr merge 42'), true);
  assert.equal(isGhPrMergeCommand('"C:\\Program Files\\GitHub CLI\\gh.exe" pr merge 42'), true);
  assert.equal(isGhPrMergeCommand('\'/usr/local/bin/gh\' pr merge 42'), true);
  assert.equal(isGhPrMergeCommand('gh "pr" "merge" 42'), true);
  assert.equal(isGhPrMergeCommand('gh \'pr\' \'merge\' 42'), true);
  assert.equal(isGhPrMergeCommand('"gh" "pr" "merge" 42'), true);

  // PowerShell call operator & and wrappers
  assert.equal(isGhPrMergeCommand('& "gh" pr merge 42'), true);
  assert.equal(isGhPrMergeCommand('& \'C:\\Program Files\\GitHub CLI\\gh.exe\' pr merge 42'), true);
  assert.equal(isGhPrMergeCommand('. "gh" pr merge 42'), true);
  assert.equal(isGhPrMergeCommand('env "gh" pr merge 42'), true);
  assert.equal(isGhPrMergeCommand('command "gh" pr merge 42'), true);
  assert.equal(isGhPrMergeCommand('GH_TOKEN=xyz "gh" pr merge 42'), true);
  assert.equal(isGhPrMergeCommand('(gh pr merge 42)'), true);

  // Flags before or between subcommands
  assert.equal(isGhPrMergeCommand('gh -R owner/repo pr merge 123'), true);
  assert.equal(isGhPrMergeCommand('gh --repo owner/repo pr merge'), true);
  assert.equal(isGhPrMergeCommand('gh pr --repo owner/repo merge 45'), true);
  assert.equal(isGhPrMergeCommand('gh -R "owner/repo" pr merge 123'), true);

  // Chained commands
  assert.equal(isGhPrMergeCommand('git push origin main && gh pr merge 12'), true);
  assert.equal(isGhPrMergeCommand('echo done; gh pr merge'), true);
  assert.equal(isGhPrMergeCommand('test 1 || gh.exe pr merge'), true);
  assert.equal(isGhPrMergeCommand('echo "a && b" && "gh" pr merge 42'), true);

  // Safe commands that must NOT be detected as merge
  assert.equal(isGhPrMergeCommand('gh pr view 42'), false);
  assert.equal(isGhPrMergeCommand('gh pr create --title "test"'), false);
  assert.equal(isGhPrMergeCommand('gh pr list'), false);
  assert.equal(isGhPrMergeCommand('gh pr diff'), false);
  assert.equal(isGhPrMergeCommand('gh issue view 44'), false);
  assert.equal(isGhPrMergeCommand('git merge feature/branch'), false);
  assert.equal(isGhPrMergeCommand('echo "gh pr merge is cool"'), false);
  assert.equal(isGhPrMergeCommand('git commit -m "gh pr merge should not trigger"'), false);
  assert.equal(isGhPrMergeCommand('node -e "console.log(\'gh pr merge\')"'), false);
});

test('evaluatePreToolUse produces correct Antigravity PreToolUse decision', () => {
  // Blocked run_command
  const blocked = evaluatePreToolUse({
    toolCall: {
      name: 'run_command',
      args: {
        CommandLine: '"gh" pr merge 123 --squash',
      },
    },
  });
  assert.equal(blocked.decision, 'deny');
  assert.match(blocked.reason ?? '', /denied by policy/i);

  // Allowed run_command
  const allowed = evaluatePreToolUse({
    toolCall: {
      name: 'run_command',
      args: {
        CommandLine: 'gh pr view 123',
      },
    },
  });
  assert.equal(allowed.decision, 'allow');

  // Other tools
  const otherTool = evaluatePreToolUse({
    toolCall: {
      name: 'read_file',
      args: {
        Path: 'README.md',
      },
    },
  });
  assert.equal(otherTool.decision, 'allow');

  // Sensitive paths on file tools
  for (const [toolName, sensitivePath] of [
    ['read_file', 'app/signing.properties'],
    ['read_file', 'release.signing.properties'],
    ['read_file', 'debug-signing.properties'],
    ['write_file', '~/.ssh/id_rsa'],
    ['edit_file', 'release.keystore'],
    ['read_file', 'C:\\Users\\dev\\.aws\\credentials'],
    ['read_file', '~/.config/gh/hosts.yml'],
    ['read_file', 'app/google-services.json'],
    ['read_file', 'x.google-services.json'],
    ['read_file', 'local.properties'],
    ['read_file', 'my-local.properties'],
    ['read_file', 'certs/server.pem'],
    ['read_file', 'certs/private.key'],
    ['read_file', 'app/upload.jks'],
  ] as const) {
    const denied = evaluatePreToolUse({
      toolCall: {
        name: toolName,
        args: { Path: sensitivePath },
      },
    });
    assert.equal(denied.decision, 'deny', `${toolName} on ${sensitivePath}`);
    assert.match(denied.reason ?? '', /sensitive signing or credential path/i);
  }

  // Uppercase extension and path/filePath aliases
  assert.equal(evaluatePreToolUse({ toolCall: { name: 'read_file', args: { Path: 'certs/SERVER.PEM' } } }).decision, 'deny');
  assert.equal(evaluatePreToolUse({ toolCall: { name: 'read_file', args: { path: 'app/signing.properties' } } }).decision, 'deny');
  assert.equal(evaluatePreToolUse({ toolCall: { name: 'edit_file', args: { filePath: '~/.ssh/id_rsa' } } }).decision, 'deny');

  // Allow cases, missing/empty/non-string paths, and run_command with path-like arg
  for (const allowedPath of ['src/main.kt', 'app/build.gradle', 'docs/signing-guide.md', 'mylocal.properties', '']) {
    assert.equal(evaluatePreToolUse({ toolCall: { name: 'read_file', args: { Path: allowedPath } } }).decision, 'allow', allowedPath);
  }
  assert.equal(evaluatePreToolUse({ toolCall: { name: 'read_file', args: {} } }).decision, 'allow');
  assert.equal(evaluatePreToolUse({ toolCall: { name: 'read_file', args: { Path: 123 as unknown as string } } }).decision, 'allow');
  assert.equal(evaluatePreToolUse({ toolCall: { name: 'run_command', args: { CommandLine: 'echo app/signing.properties' } } }).decision, 'allow');
});

test('standalone antigravity-merge-guard.mjs runs cleanly via node CLI', () => {
  const tempDir = makeTempRoot('merge-guard-cli-test-');
  const scriptPath = join(tempDir, 'antigravity-merge-guard.mjs');
  writeFileSync(scriptPath, getAntigravityMergeGuardMjsSource());

  try {
    // 1. Test deny execution on stdin
    const denyPayload = {
      toolCall: {
        name: 'run_command',
        args: { CommandLine: '"gh" pr merge 42' },
      },
    };
    const denyRun = spawnSync(process.execPath, [scriptPath], {
      input: JSON.stringify(denyPayload),
      encoding: 'utf8',
    });
    assert.equal(denyRun.status, 0);
    const parsedDeny = JSON.parse(denyRun.stdout.trim());
    assert.equal(parsedDeny.decision, 'deny');

    // 1b. Test sensitive-path deny execution on stdin (compiled .mjs)
    const sensitiveRun = spawnSync(process.execPath, [scriptPath], {
      input: JSON.stringify({ toolCall: { name: 'read_file', args: { Path: 'app/signing.properties' } } }),
      encoding: 'utf8',
    });
    assert.equal(sensitiveRun.status, 0);
    const parsedSensitive = JSON.parse(sensitiveRun.stdout.trim());
    assert.equal(parsedSensitive.decision, 'deny');
    assert.match(parsedSensitive.reason ?? '', /sensitive signing or credential path/i);

    // 1c. Test Windows path deny and allowed path on stdin (compiled .mjs)
    const winRun = spawnSync(process.execPath, [scriptPath], {
      input: JSON.stringify({ toolCall: { name: 'read_file', args: { Path: 'C:\\Users\\dev\\.aws\\credentials' } } }),
      encoding: 'utf8',
    });
    assert.equal(winRun.status, 0);
    assert.equal(JSON.parse(winRun.stdout.trim()).decision, 'deny');

    const allowedFileRun = spawnSync(process.execPath, [scriptPath], {
      input: JSON.stringify({ toolCall: { name: 'read_file', args: { Path: 'src/main.kt' } } }),
      encoding: 'utf8',
    });
    assert.equal(allowedFileRun.status, 0);
    assert.equal(JSON.parse(allowedFileRun.stdout.trim()).decision, 'allow');

    const prefixedRun = spawnSync(process.execPath, [scriptPath], {
      input: JSON.stringify({ toolCall: { name: 'read_file', args: { Path: 'release.signing.properties' } } }),
      encoding: 'utf8',
    });
    assert.equal(prefixedRun.status, 0);
    assert.equal(JSON.parse(prefixedRun.stdout.trim()).decision, 'deny');

    // 1d. Assert compiled .mjs isSensitivePath patterns match scripts/antigravity-merge-guard.ts
    const compiledSrc = getAntigravityMergeGuardMjsSource();
    for (const pattern of [
      '/\\.jks$/i',
      '/\\.keystore$/i',
      '/(?:^|\\/)(?:[^/]*[-._])?local\\.properties$/i',
      '/(?:^|\\/)(?:[^/]*[-._])?google-services\\.json$/i',
      '/(?:^|\\/)(?:[^/]*[-._])?signing\\.properties$/i',
      '/\\.pem$/i',
      '/\\.key$/i',
      '/(?:^|\\/)\\.ssh\\//i',
      '/(?:^|\\/)\\.aws\\/credentials$/i',
      '/(?:^|\\/)\\.config\\/gh\\/hosts\\.yml$/i',
    ]) {
      assert.ok(compiledSrc.includes(pattern), `compiled .mjs missing pattern: ${pattern}`);
    }

    // 2. Test allow execution on stdin
    const allowPayload = {
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'gh pr view 42' },
      },
    };
    const allowRun = spawnSync(process.execPath, [scriptPath], {
      input: JSON.stringify(allowPayload),
      encoding: 'utf8',
    });
    assert.equal(allowRun.status, 0);
    const parsedAllow = JSON.parse(allowRun.stdout.trim());
    assert.equal(parsedAllow.decision, 'allow');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
