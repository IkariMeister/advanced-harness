// Types for the self-contained Codex role launcher (codex-role-launcher.mjs), which ships as plain JavaScript.
export const mcpMarker: RegExp;
export const securityKeys: readonly string[];
export const threadIdPattern: RegExp;
export function parseProfile(text: string): Map<string, string>;
export function buildRoleInvocation(options: {
  role: string;
  profileText: string;
  mcpServers: readonly string[];
  mcpAllowed: boolean;
  mcpSelected?: readonly string[] | undefined;
  resumeId?: string | undefined;
  task: string;
  schemaPath: string;
  resultPath: string;
  workspaceRoot?: string | undefined;
}): string[];
/** `codex` names the binary in the missing-CLI message; `sandboxNote` is sandboxMarkerNote(env) for a host-permission failure. */
export function listMcpServers(role: string, run: (args: string[]) => string, options?: { codex?: string | undefined; sandboxNote?: string | undefined }): string[];
/** True when failure text matches the host-permission pattern ("Operation not permitted", EPERM). A classification, not a confirmed cause. */
export function isHostPermissionFailure(text: string | null | undefined): boolean;
export const sandboxMarkerNames: readonly string[];
/** " Sandbox marker observed: ..." for each set sandbox marker (CODEX_SANDBOX, CODEX_SANDBOX_NETWORK_DISABLED), or "" when none is set. */
export function sandboxMarkerNote(env?: NodeJS.ProcessEnv): string;
export function readSelectedMcpServers(home: string): string[];
export function threadBindingsPath(home: string): string;
/** The temp name recordThread writes before linking a binding (`.tmp-<pid>-<16 hex>`); readThreadBindings ignores entries with this name. */
export const threadTempPattern: RegExp;
export function threadTempName(): string;
/** A plain role name (non-Implementer thread) or the Implementer object with its Git identity. */
export type ThreadBinding = string | { role: string; worktree: string; gitDir: string; commonDir: string };
export function parseThreadBinding(contents: string): ThreadBinding | undefined;
export function readThreadBindings(dir: string): Record<string, ThreadBinding>;
export function assertResumable(bindings: Record<string, string | { role: string }>, threadId: string, role: string): void;
export function recordThread(dir: string, threadId: string, role: string, identity?: { top: string; gitDir: string; commonDir: string }): void;
export function boundedStderrTail(text: string | null | undefined): string;
export function reportRun(options: {
  role: string;
  resumeId?: string | undefined;
  bindingsPath: string;
  stdout?: string | null | undefined;
  exitCode: number | null;
  resultText?: string | undefined;
  stderrTail?: string | undefined;
  identity?: { top: string; gitDir: string; commonDir: string } | undefined;
  sandboxNote?: string | undefined;
}): { code: number; report: Record<string, unknown> };
export function validateGitIdentity(identity: unknown): boolean;
export function findCodexBinary(env?: NodeJS.ProcessEnv): string;
export function isEntryPoint(scriptPath: string | undefined, moduleUrl?: string): boolean;
export interface CodexRunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
}
export interface CodexRunResult {
  status: number | null;
  stdout?: string | null | undefined;
  stderr?: string | null | undefined;
  error?: Error | undefined;
}
export interface CodexRunner {
  list(codex: string, args: string[], options: CodexRunOptions): string;
  exec(codex: string, args: string[], options: CodexRunOptions): CodexRunResult;
  git(gitBinary: string, args: string[], options: CodexRunOptions): string;
}
export const defaultCodexRunner: CodexRunner;
export function main(argv?: string[], env?: NodeJS.ProcessEnv, runner?: CodexRunner): number;
