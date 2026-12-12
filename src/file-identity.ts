import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

/** Resolve existing ancestors so aliases on case-insensitive volumes share an identity. */
export function canonicalFileIdentity(path: string): string {
  let current = resolve(path);
  const missing: string[] = [];
  while (true) {
    try {
      const result = join(realpathSync.native(current), ...missing);
      return process.platform === 'win32' ? result.toLowerCase() : result;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}
