import { readdir, readFile } from "node:fs/promises";
import { dirname, posix as posixPath, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { composeKnowledgeBundle, sources } from "./generate-knowledge.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseFrontmatter(content: string, filePath: string): { frontmatter: string; body: string } {
  const match = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) {
    throw new Error(`${filePath}: missing YAML frontmatter`);
  }
  return { frontmatter: match[1] ?? "", body: match[2] ?? "" };
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

export async function checkKnowledgeBundle(repoRoot: string = root): Promise<{ checkedFiles: number }> {
  const knowledgeDir = resolve(repoRoot, "knowledge");
  const expectedOutputs = new Set(["knowledge/index.md", ...sources.map((s) => s.output)]);
  const actualFiles = (await listFilesRecursive(knowledgeDir)).map((f) =>
    relative(repoRoot, f).split(/[\\/]/).join(posixPath.sep),
  );

  for (const actual of actualFiles) {
    if (!expectedOutputs.has(actual)) {
      throw new Error(`Unexpected file in knowledge/: ${actual}`);
    }
  }
  for (const expected of expectedOutputs) {
    if (!actualFiles.includes(expected)) {
      throw new Error(`Missing expected knowledge bundle file: ${expected}`);
    }
  }

  // 1. Validate OKF v0.2 conformance on index.md
  const indexContent = await readFile(resolve(repoRoot, "knowledge/index.md"), "utf8");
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
    const content = await readFile(resolve(repoRoot, item.output), "utf8");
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

  // 3. Validate reproducible generation against HEAD
  const composed = composeKnowledgeBundle(repoRoot);
  for (const entry of composed) {
    const onDisk = await readFile(resolve(repoRoot, entry.output), "utf8");
    if (onDisk !== entry.content) {
      throw new Error(`${entry.output}: out of sync with HEAD; run npm run knowledge:generate`);
    }
  }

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
