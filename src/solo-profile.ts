import { hasModule, type InstallModuleSelection } from './install-modules.ts';

/**
 * The solo profile (#281, ADR-0021). One session agent and no child role agents. The CLAUDE.md block is compiled here,
 * like the Lead block in claude-code-compiler.ts, and it is never placed in agents/ (the role loader is strict).
 * The block states what the solo profile does not separate: there is no independent Reviewer, QA, or Operator role.
 */

/** Settings-enforced lines for the solo profile. The same project settings rules apply as for 8-role (ADR-0021 D1). */
export const soloEnforcedLines: readonly string[] = [
  'Deny: gh pr merge and gh.exe pr merge (the merge is a human action).',
  'Deny: Read and Edit of sensitive credential paths, Bash git reset --hard and git clean, force pushes in the listed forms (--force, -f, --force-with-lease, +refspec), and git fetch --upload-pack/-u (the security guardrail list). Bundled short flags such as git push -uf are not matched on Claude Code (see the residual gap).',
  'Ask: Read of .env and .env.* files prompts; it is not a deny.',
];

/** Lines the solo profile does not enforce: instruction only, or not verified. */
export const soloInstructionOnlyLines: readonly string[] = [
  'Remote Git push, pull, and clone and gh routes other than pr merge: instruction only (no Operator role scopes them).',
  'Bundled short force flags such as git push -uf, and gh api merge routes, are not matched by the deny rules (residual gap).',
  'Conversational approval gates, the self-review rule, and the role-name mapping for procedure skills: instruction only.',
  'Claude Code runtime behavior (settings loading and deny-rule matching) is not runtime-verified by this harness.',
];

/**
 * Compiles the solo CLAUDE.md block for the selected modules (ADR-0021 D5). Canonical-checkout and memory rules appear only
 * when their modules are selected; the preflight command appears only when the preflight module is selected.
 */
export function compileClaudeSoloBlock(modules: InstallModuleSelection | undefined, preflightCommand: string): string {
  const lines = [
    '## Advanced Harness solo profile',
    '',
    'This project runs the solo profile: one session agent (you) and no child role agents. Separation of duties is lost: no independent Reviewer, QA, or Operator role runs here.',
    '',
    '- Conversational approval gates: present the latest plan and wait for explicit human approval in this conversation before implementation or publishing.',
    '- Human-only merge: never merge pull requests. `gh pr merge` is denied in `.claude/settings.json`; the human performs the merge.',
  ];
  if (hasModule(modules, 'git')) {
    lines.push('- Canonical checkout: do not edit the canonical checkout directly; work in a linked worktree.');
  }
  if (hasModule(modules, 'memory')) {
    lines.push('- Memory: write shared memory only with separate human authorization; the shared MEMORY.md and worktreeDirectory follow the project settings.');
  }
  lines.push(
    '- Self-review: before you present work for approval, review your own diff against the plan and the project AGENTS.md. This self-review does not replace independent review; it is not a Reviewer, QA, or Operator check.',
    '- Enforced by Claude Code settings (session-wide): gh pr merge is denied; sensitive credential paths, destructive Git, and force pushes in the listed forms (--force, -f, --force-with-lease, +refspec) are denied; .env reads prompt.',
    '- Instruction only (not enforced): remote Git push, pull, and clone, gh routes other than the merge, and bundled short force flags such as git push -uf.',
    '- Procedure skills name role names such as Reviewer, QA, or Operator. Read each role name as "you, with the human\'s approval".',
  );
  if (hasModule(modules, 'preflight')) {
    lines.push(`- Preflight: run \`${preflightCommand}\` when a procedure requires the preflight check.`);
  }
  lines.push('- Claude Code runtime behavior (session model, settings loading, deny-rule matching) is not runtime-verified by this harness.');
  return lines.join('\n');
}
