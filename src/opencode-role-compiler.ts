import type { NativeDefinition } from './native-installer.ts';
import type { NativeRole } from './native-role-types.ts';
import type { RoleDefinition } from './role-definitions.ts';
import { lowerOpenCodePolicy, type CapabilityDiagnostic } from './capability-policy.ts';
import { openCodeGuardrailRules } from './security-guardrails.ts';

export interface OpenCodeCompileOptions {
  /** The installed preflight command being deployed; it must equal the command recorded on the definition at load time. */
  installedPreflightCommand?: string;
}

/** Compile explicit OpenCode-specific role deployment data into the persisted V2 agent shape; security guardrails are appended last. */
export function compileOpenCodeRole(definition: RoleDefinition, options: OpenCodeCompileOptions = {}): { definition?: NativeDefinition; diagnostics: CapabilityDiagnostic[] } {
  if (options.installedPreflightCommand !== undefined && options.installedPreflightCommand !== definition.preflightCommand) {
    throw new Error(`Installed preflight command does not match the command recorded for role ${definition.id}; load role definitions with the installed command before compiling.`);
  }
  const deployment = definition.deployment.opencode;
  const lowered = lowerOpenCodePolicy(definition.id, deployment.policy);
  const diagnostics = [...definition.diagnostics, ...lowered.diagnostics];
  if (diagnostics.length || !lowered.permissions) return { diagnostics };
  return { definition: {
    description: definition.description,
    mode: definition.orchestration,
    model: deployment.model,
    permissions: [...lowered.permissions, ...openCodeGuardrailRules(lowered.permissions)],
    system: definition.instructions
  }, diagnostics };
}

export function compileOpenCodeRoles(definitions: Record<NativeRole, RoleDefinition>, options: OpenCodeCompileOptions = {}): { definitions?: Record<NativeRole, NativeDefinition>; diagnostics: CapabilityDiagnostic[] } {
  const compiled = Object.fromEntries(Object.entries(definitions).map(([role, definition]) => [role, compileOpenCodeRole(definition, options)])) as Record<NativeRole, ReturnType<typeof compileOpenCodeRole>>;
  const diagnostics = Object.values(compiled).flatMap(result => result.diagnostics);
  if (diagnostics.length || Object.values(compiled).some(result => !result.definition)) return { diagnostics };
  return { definitions: Object.fromEntries(Object.entries(compiled).map(([role, result]) => [role, result.definition])) as Record<NativeRole, NativeDefinition>, diagnostics };
}
