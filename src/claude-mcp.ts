/**
 * Claude Code MCP selection (#279, ADR-013). The installer records the MCP server prefixes a human
 * selected; only External receives `mcp__<server>__*` tools, and only read-only `allow` rules
 * written by the human are added to settings. Nothing here discovers or guesses servers or tools.
 */

export type ClaudeMcpSelection = { servers: string[]; allow: string[] };

export const emptyClaudeMcpSelection = (): ClaudeMcpSelection => ({ servers: [], allow: [] });

/** Claude Code MCP identity is mcp__<server>__<tool>; server segments are normalized so each character outside [a-zA-Z0-9_-] becomes "_". */
export function normalizeClaudeMcpName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** Tool segment: an exact tool name or a single trailing-"*" prefix glob. A bare "*" is a server-wide rule and is rejected. */
const toolSegment = /^[A-Za-z0-9_.-]+\*?$/;
const normalizedServer = /^[a-zA-Z0-9_-]+$/;

export function claudeMcpToolEntry(server: string): string {
  return `mcp__${server}__*`;
}

/**
 * Accepts one server token written as mcp__<x>__, mcp__<x>, or <x>, and returns the normalized server name.
 * Rejects empty values, whitespace, "*", "__" within the name, a bare "mcp", and a normalized name that starts or ends with "_".
 */
export function normalizeClaudeMcpServer(token: string): string {
  const raw = token.trim();
  if (!raw) throw new Error('Empty MCP server name. Enter a server name, mcp__<server>__, or mcp__<server>.');
  if (/\s/.test(raw) || raw.includes('*')) throw new Error(`Invalid MCP server "${raw}": whitespace and "*" are not allowed.`);
  let name = raw;
  if (name.startsWith('mcp__')) name = name.slice('mcp__'.length);
  if (name.endsWith('__')) name = name.slice(0, -2);
  if (!name) throw new Error(`Invalid MCP server "${raw}": no server name remains.`);
  if (name.includes('__')) throw new Error(`Invalid MCP server "${raw}": "__" is not allowed within a server name.`);
  if (name === 'mcp') throw new Error(`Invalid MCP server "${raw}": a bare "mcp" name is not allowed.`);
  const normalized = normalizeClaudeMcpName(name);
  if (normalized.includes('__')) throw new Error(`Invalid MCP server "${raw}": normalizes to a name containing "__".`);
  if (normalized === 'mcp') throw new Error(`Invalid MCP server "${raw}": a bare "mcp" name is not allowed.`);
  if (normalized.startsWith('_') || normalized.endsWith('_')) throw new Error(`Invalid MCP server "${raw}" normalizes to "${normalized}", which must not start or end with "_".`);
  return normalized;
}

/** Normalizes a list of server tokens; duplicates and post-normalization collisions are explicit errors. */
export function normalizeClaudeMcpServers(tokens: readonly string[]): string[] {
  const seen = new Map<string, string>();
  for (const token of tokens) {
    const normalized = normalizeClaudeMcpServer(token);
    const original = token.trim().replace(/^mcp__/, '').replace(/__$/, '');
    const previous = seen.get(normalized);
    if (previous !== undefined) {
      throw new Error(previous === original
        ? `Duplicate MCP server "${normalized}". Enter each server once.`
        : `MCP server names "${previous}" and "${original}" both normalize to "${normalized}". Choose one.`);
    }
    seen.set(normalized, original);
  }
  return [...seen.keys()];
}

/**
 * Validates one allow rule, which must be mcp__<selected server>__<exact tool or prefix glob>.
 * Rejects server-wide rules (mcp__<s>, mcp__<s>__, mcp__<s>__*), unselected servers, whitespace, and other shapes.
 */
export function validateClaudeMcpAllowRule(rule: string, servers: readonly string[]): string {
  const value = rule.trim();
  if (!value.startsWith('mcp__')) throw new Error(`MCP allow rule "${value}" must start with mcp__<server>__.`);
  const rest = value.slice('mcp__'.length);
  const split = rest.indexOf('__');
  if (split < 0) throw new Error(`MCP allow rule "${value}" is server-wide; name an exact tool or prefix glob after mcp__<server>__.`);
  const server = rest.slice(0, split), tool = rest.slice(split + 2);
  if (!servers.includes(server)) throw new Error(`MCP allow rule "${value}" names a server that is not selected for External; selected servers: ${servers.length ? servers.join(', ') : 'none'}.`);
  if (!tool || tool === '*') throw new Error(`MCP allow rule "${value}" is server-wide; name an exact tool or prefix glob.`);
  if (!toolSegment.test(tool) || tool.includes('__')) throw new Error(`MCP allow rule "${value}" has an invalid tool segment; use an exact name or a trailing-"*" prefix glob.`);
  return `mcp__${server}__${tool}`;
}

/** The reason a stored server name is not acceptable, or undefined when it is. The one server-name check used everywhere. */
function serverNameProblem(name: string): string | undefined {
  if (!normalizedServer.test(name) || name.includes('__') || name === 'mcp') return 'Invalid claudeMcp server name.';
  if (name.startsWith('_') || name.endsWith('_')) return `Invalid claudeMcp server name "${name}": must not start or end with "_".`;
  return undefined;
}

/** True when a server name is one the installer accepts: normalized characters, no "__", not a bare "mcp", no leading or trailing "_". */
export function isValidClaudeMcpServer(name: string): boolean {
  return serverNameProblem(name) === undefined;
}

/** Validates a complete selection (for example one read from a receipt). Strict keys and shapes only. */
export function validateClaudeMcpSelection(value: unknown): ClaudeMcpSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid claudeMcp selection.');
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join() !== 'allow,servers') throw new Error('Invalid claudeMcp selection: unsupported keys.');
  if (!Array.isArray(record.servers) || !Array.isArray(record.allow)) throw new Error('Invalid claudeMcp selection: servers and allow must be arrays.');
  const servers = record.servers.map(item => {
    if (typeof item !== 'string') throw new Error('Invalid claudeMcp server name.');
    const problem = serverNameProblem(item);
    if (problem) throw new Error(problem);
    return item;
  });
  if (new Set(servers).size !== servers.length) throw new Error('Invalid claudeMcp selection: duplicate server.');
  const allow = record.allow.map(item => {
    if (typeof item !== 'string') throw new Error('Invalid claudeMcp allow rule.');
    const canonical = validateClaudeMcpAllowRule(item, servers);
    if (canonical !== item) throw new Error('Invalid claudeMcp allow rule.');
    return item;
  });
  if (new Set(allow).size !== allow.length) throw new Error('Invalid claudeMcp selection: duplicate allow rule.');
  return { servers, allow };
}

/** The server named by an External tool entry written as mcp__<server>__* with a valid server name, or undefined for any other entry. */
export function claudeMcpServerOfToolEntry(tool: string): string | undefined {
  const match = /^mcp__(.+)__\*$/.exec(tool);
  return match && isValidClaudeMcpServer(match[1]!) ? match[1]! : undefined;
}

/** Server prefixes implied by External's tools list (mcp__<server>__*); entries the validator would reject are ignored here and reported by doctor. */
export function claudeMcpServersFromTools(tools: readonly string[]): string[] {
  const servers: string[] = [];
  for (const tool of tools) {
    const server = claudeMcpServerOfToolEntry(tool);
    if (server !== undefined && !servers.includes(server)) servers.push(server);
  }
  return servers;
}
