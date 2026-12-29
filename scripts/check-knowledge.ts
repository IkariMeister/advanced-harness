import { execFileSync } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
import { dirname, posix as posixPath, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { composeKnowledgeBundle, sources } from "./generate-knowledge.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

type ComposedEntry = { output: string; content: string };

function parseFrontmatter(content: string, filePath: string): { frontmatter: string; body: string } {
  const match = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) {
    throw new Error(`${filePath}: missing YAML frontmatter`);
  }
  return { frontmatter: match[1] ?? "", body: match[2] ?? "" };
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function toRepoPath(repoRoot: string, absolutePath: string): string {
  return relative(repoRoot, absolutePath).split(/[\\/]/).join(posixPath.sep);
}

// Validates composed bundle entries in memory; nothing is read from or written to knowledge/.
export function validateComposedBundle(composed: ComposedEntry[]): void {
  const byOutput = new Map(composed.map((entry) => [entry.output, entry.content]));

  // 1. Validate OKF v0.2 conformance on index.md
  const indexContent = byOutput.get("knowledge/index.md");
  if (indexContent === undefined) {
    throw new Error("Missing expected knowledge bundle file: knowledge/index.md");
  }
  const { frontmatter: indexFm, body: indexBody } = parseFrontmatter(indexContent, "knowledge/index.md");
  if (!/^okf_version:\s*['"]?0\.2['"]?$/m.test(indexFm)) {
    throw new Error("knowledge/index.md: frontmatter must declare okf_version: 0.2");
  }
  if (!/^type:\s*index$/m.test(indexFm)) {
    throw new Error("knowledge/index.md: frontmatter must declare type: index");
  }
  for (const item of sources) {
    const rootedLink = `/${item.output.slice("knowledge/".length)}`;
    if (!indexBody.includes(`](${rootedLink})`)) {
      throw new Error(`knowledge/index.md: missing root-absolute link to ${rootedLink}`);
    }
  }

  // 2. Validate OKF v0.2 conformance on each projected resource
  for (const item of sources) {
    const content = byOutput.get(item.output);
    if (content === undefined) {
      throw new Error(`Missing expected knowledge bundle file: ${item.output}`);
    }
    const { frontmatter } = parseFrontmatter(content, item.output);
    if (!new RegExp(`^type:\\s*${item.type}$`, "m").test(frontmatter)) {
      throw new Error(`${item.output}: frontmatter type must be ${item.type}`);
    }
    if (!/^title:\s*\S+/m.test(frontmatter)) {
      throw new Error(`${item.output}: frontmatter must include nonempty title`);
    }
    if (!/^status:\s*draft$/m.test(frontmatter)) {
      throw new Error(`${item.output}: frontmatter must declare status: draft`);
    }
    if (!/^description:\s*\S+/m.test(frontmatter)) {
      throw new Error(`${item.output}: frontmatter must include nonempty description`);
    }
    const sourcePattern = new RegExp(
      `^sources:\\s*\\n\\s*-\\s*resource:\\s*"https://github\\.com/IkariMeister/advanced-harness/blob/[0-9a-f]{40,64}/${item.source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`,
      "m",
    );
    if (!sourcePattern.test(frontmatter)) {
      throw new Error(`${item.output}: frontmatter sources must include revision-pinned permalink to ${item.source}`);
    }
  }
}

// Git must not track anything under knowledge/ (covers force-added and merge-reintroduced files).
function assertNoTrackedKnowledgeFiles(repoRoot: string): void {
  const tracked = execFileSync("git", ["ls-files", "--", "knowledge"], { cwd: repoRoot, encoding: "utf8" }).trim();
  if (tracked) {
    throw new Error(
      `Git tracks files under knowledge/, which must stay untracked: ${tracked.split("\n").join(", ")}`,
    );
  }
}

// A missing knowledge/ is normal. A present local copy is not compared with the composed output;
// it is only rejected when it contains unexpected directories, files, or symbolic links.
async function assertLocalKnowledgeIsClean(repoRoot: string, expectedFiles: Set<string>): Promise<void> {
  const knowledgeDir = resolve(repoRoot, "knowledge");
  let info;
  try {
    info = await lstat(knowledgeDir);
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
  if (info.isSymbolicLink()) {
    throw new Error("Unexpected symbolic link: knowledge/ must be a real directory or absent");
  }
  if (!info.isDirectory()) {
    throw new Error("Unexpected file in knowledge/: knowledge (expected a directory)");
  }

  const expectedDirs = new Set<string>();
  for (const file of expectedFiles) {
    let dir = posixPath.dirname(file);
    while (dir !== "knowledge" && dir !== "." && dir !== "/") {
      expectedDirs.add(dir);
      dir = posixPath.dirname(dir);
    }
  }

  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name);
      const rel = toRepoPath(repoRoot, full);
      if (entry.isSymbolicLink()) {
        throw new Error(`Unexpected symbolic link in knowledge/: ${rel}`);
      }
      if (entry.isDirectory()) {
        if (!expectedDirs.has(rel)) {
          throw new Error(`Unexpected directory in knowledge/: ${rel}`);
        }
        await walk(full);
        continue;
      }
      if (!expectedFiles.has(rel)) {
        throw new Error(`Unexpected file in knowledge/: ${rel}`);
      }
    }
  }
  await walk(knowledgeDir);
}

export async function checkKnowledgeBundle(repoRoot: string = root): Promise<{ checkedFiles: number }> {
  assertNoTrackedKnowledgeFiles(repoRoot);

  // Composition refuses staged or unstaged source changes and projects committed HEAD bytes in memory.
  const composed = composeKnowledgeBundle(repoRoot);
  const composedAgain = composeKnowledgeBundle(repoRoot);
  if (JSON.stringify(composed) !== JSON.stringify(composedAgain)) {
    throw new Error("Knowledge bundle composition is not deterministic for the current HEAD");
  }

  validateComposedBundle(composed);

  const expectedFiles = new Set(composed.map((entry) => entry.output));
  await assertLocalKnowledgeIsClean(repoRoot, expectedFiles);

  return { checkedFiles: composed.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  checkKnowledgeBundle(root)
    .then(({ checkedFiles }) => {
      console.log(`OKF v0.2 knowledge bundle check passed (${checkedFiles} files verified).`);
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
