import type { Step } from './sandbox.ts';

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Answers the prompt containing `fragment` once its full line (ending in ": ") has been printed. */
export const ask = (fragment: string, answer = ''): Step => ({ prompt: new RegExp(`${escape(fragment)}[^\\n]*: $`), answer });

export const roles = ['lead', 'operator', 'external', 'researcher', 'planner', 'implementer', 'reviewer', 'qa'] as const;

/** OpenCode installer: accept every suggested model/variant, keep defaults, then confirm or cancel. */
export const openCodeInstall = (confirmation: string, project?: string, canonicalHook = 'no'): Step[] => [
  ...(project === undefined ? [] : [ask('Project directory', project)]),
  ask('Query the live OpenCode model catalog', 'no'),
  ...roles.flatMap(role => [ask(`${role}: model ID`), ask(`${role}: reasoning variant`)]),
  ask('Make Lead the default agent'),
  ask('Also set the root default model'),
  ask('Install workflow slash commands'),
  ...(canonicalHook === '' ? [] : [ask('Install opt-in local Git hook', canonicalHook)]),
  ask('Type install to apply', confirmation),
];

/**
 * Claude Code install/update: Enter keeps each role model, then answers the External MCP prompts (#279), then confirms or cancels.
 * The default MCP answers are Enter (none, when nothing was selected before). A selection also answers the allow-rule prompt.
 */
export const claudeCodeInstall = (confirmation: string, canonicalHook = 'no', mcp: { servers?: string; allow?: string } = {}): Step[] => {
  const selecting = mcp.servers !== undefined && !['', '-', 'none'].includes(mcp.servers.trim());
  return [
    ...roles.map(role => ask(`${role}: Claude Code model`)),
    ask('External MCP server names', mcp.servers ?? ''),
    ...(selecting ? [ask('Read-only MCP allow rules', mcp.allow ?? '')] : []),
    ...(canonicalHook === '' ? [] : [ask('Install opt-in local Git hook', canonicalHook)]),
    ask('Type yes to install the Claude Code harness', confirmation),
  ];
};

/** Codex global install/update (#45): no MCP selection, no live catalog, one model and effort per child role. */
export const codexInstall = (confirmation: string, model = 'gpt-smoke'): Step[] => [
  ask('Existing Codex MCP server ID(s)'),
  ask('Query the live Codex model catalog', 'no'),
  ...roles.filter(role => role !== 'lead').flatMap(role => [ask(`${role}: explicitly assigned Codex model ID`, model), ask(`${role}: reasoning effort`, 'medium')]),
  ask('Type install to apply these changes', confirmation),
];

export const antigravityInstall = (confirmation: string, canonicalHook = 'no'): Step[] => [
  ...roles.filter(role => role !== 'lead').map(role => ask(`${role}: Antigravity model tier`)),
  ...roles.map(role => ask(`${role}: desired model preference`)),
  ...(canonicalHook === '' ? [] : [ask('Install opt-in local Git hook', canonicalHook)]),
  ask('Type yes to install the Antigravity', confirmation),
];

/**
 * harness:setup in project scope: configure only the build check, accept the remaining suggestions, then confirm or cancel.
 * The sandbox project is always a Git checkout, so the preflight policy prompt is always offered; `policy` is its answer
 * ('' skips, 'policy' adds .harness/preflight.json).
 */
export const setupSteps = (build: string, confirmation: string, gates: [string, string][] = [], policy = '', minimumRigor = ''): Step[] => [
  ask('Command shell', 'bash'),
  ask('Base branch'),
  ask('build: confirm command', build),
  ask('lint: confirm command'),
  ask('unit: confirm command'),
  ask('roborazzi: confirm command'),
  ask('runtime: confirm command'),
  ask('e2e: confirm command'),
  ...gates.flatMap(([name, command]) => [ask('Additional required project gate name', name), ask(`${name}: command`, command)]),
  ask('Additional required project gate name'),
  ask('Project minimum rigor', minimumRigor),
  ask('Device preference', 'emulator'),
  ask('Optional device serial'),
  ask('Parent directory for future worktrees'),
  ask('Shared MEMORY.md path'),
  ask('Type policy to add the suggested preflight policy', policy),
  ask('Full preview: type save', confirmation),
];
