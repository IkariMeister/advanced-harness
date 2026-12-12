import { parse, parseTree, type Node, type ParseError } from 'jsonc-parser';

// Leaf module: JSONC configuration parsing. It imports only jsonc-parser so the installed preflight runtime can use it (ADR-014 D1).

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function parseConfiguration(text: string, path: string): Record<string, unknown> {
  if (text.startsWith('\uFEFF')) text = text.slice(1);
  const errors: ParseError[] = [];
  const options = { allowTrailingComma: true, disallowComments: false };
  const value: unknown = parse(text, errors, options);
  if (errors.length || !object(value)) throw new Error(`Invalid JSON/JSONC object: ${path}. No changes made.`);
  const check = (node: Node): void => {
    if (node.type === 'object') {
      const seen = new Set<string>();
      for (const property of node.children ?? []) {
        const key = String(property.children?.[0]?.value);
        if (seen.has(key)) throw new Error(`Duplicate configuration key: ${path}. Resolve it before installing.`);
        seen.add(key);
      }
    }
    for (const child of node.children ?? []) check(child);
  };
  const tree = parseTree(text, [], options);
  if (tree) check(tree);
  if (value.agents !== undefined && !object(value.agents)) throw new Error(`Expected a V2 agents object: ${path}`);
  return value;
}
