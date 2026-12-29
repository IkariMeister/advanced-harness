import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkKnowledgeBundle, validateComposedBundle } from "../scripts/check-knowledge.ts";
import { composeKnowledgeBundle, sources } from "../scripts/generate-knowledge.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

// Creates a temporary repository containing the canonical sources committed at HEAD.
// knowledge/ is absent unless generate is true. The directory is removed if setup throws.
async function createIsolatedBundleRepo(options: { generate?: boolean } = {}): Promise<string> {
  const generate = options.generate ?? false;
  const tempRoot = await mkdtemp(join(tmpdir(), "knowledge-repo-"));
  try {
    git(tempRoot, "init");
    git(tempRoot, "config", "user.email", "test@example.com");
    git(tempRoot, "config", "user.name", "Test User");

    for (const item of sources) {
      await cp(join(repoRoot, item.source), join(tempRoot, item.source), { recursive: true });
    }
    git(tempRoot, "add", ".");
    git(tempRoot, "commit", "-m", "Initial sources");

    if (generate) {
      for (const entry of composeKnowledgeBundle(tempRoot)) {
        await mkdir(dirname(join(tempRoot, entry.output)), { recursive: true });
        await writeFile(join(tempRoot, entry.output), entry.content, "utf8");
      }
    }
    return tempRoot;
  } catch (error) {
    await rm(tempRoot, { recursive: true, force: true });
    throw error;
  }
}

// Snapshot of every file (excluding .git) so tests can prove the check writes nothing.
async function snapshotTree(dir: string, current: string = dir, out = new Map<string, string>()): Promise<Map<string, string>> {
  for (const entry of await readdir(current, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      await snapshotTree(dir, full, out);
    } else {
      out.set(relative(dir, full), await readFile(full, "utf8"));
    }
  }
  return out;
}

test("knowledge bundle check passes against the real repository", async () => {
  const result = await checkKnowledgeBundle(repoRoot);
  assert.equal(result.checkedFiles, 4);
});

test("knowledge bundle check passes when knowledge/ is absent", async () => {
  const tempRoot = await createIsolatedBundleRepo();
  try {
    await assert.rejects(() => lstat(join(tempRoot, "knowledge")), { code: "ENOENT" });
    const result = await checkKnowledgeBundle(tempRoot);
    assert.equal(result.checkedFiles, 4);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("knowledge bundle check writes no files and does not replace a stale local copy", async () => {
  const tempRoot = await createIsolatedBundleRepo({ generate: true });
  try {
    const glossaryPath = join(tempRoot, "knowledge", "glossary.md");
    await writeFile(glossaryPath, `${await readFile(glossaryPath, "utf8")}\nstale\n`, "utf8");
    const before = await snapshotTree(tempRoot);

    const result = await checkKnowledgeBundle(tempRoot);
    assert.equal(result.checkedFiles, 4);
    assert.deepEqual(await snapshotTree(tempRoot), before);
    assert.match(await readFile(glossaryPath, "utf8"), /\nstale\n$/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("knowledge bundle check creates no knowledge/ directory when none exists", async () => {
  const tempRoot = await createIsolatedBundleRepo();
  try {
    const before = await snapshotTree(tempRoot);
    await checkKnowledgeBundle(tempRoot);
    assert.deepEqual(await snapshotTree(tempRoot), before);
    await assert.rejects(() => lstat(join(tempRoot, "knowledge")), { code: "ENOENT" });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("knowledge bundle check rejects tracked files under knowledge/", async () => {
  const tempRoot = await createIsolatedBundleRepo();
  try {
    await mkdir(join(tempRoot, "knowledge"), { recursive: true });
    await writeFile(join(tempRoot, "knowledge", "index.md"), "---\nokf_version: 0.2\ntype: index\n---\n", "utf8");
    git(tempRoot, "add", "-f", "--", "knowledge/index.md");
    await assert.rejects(() => checkKnowledgeBundle(tempRoot), /Git tracks files under knowledge\/, which must stay untracked: knowledge\/index\.md/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("knowledge bundle check rejects unexpected files, directories, and symlinks in knowledge/", async () => {
  const tempRoot = await createIsolatedBundleRepo({ generate: true });
  try {
    await writeFile(join(tempRoot, "knowledge", "extra.md"), "---\ntype: note\n---\n", "utf8");
    await assert.rejects(() => checkKnowledgeBundle(tempRoot), /Unexpected file in knowledge\/: knowledge\/extra\.md/);

    await rm(join(tempRoot, "knowledge", "extra.md"));
    await mkdir(join(tempRoot, "knowledge", "extra-dir"));
    await assert.rejects(() => checkKnowledgeBundle(tempRoot), /Unexpected directory in knowledge\/: knowledge\/extra-dir/);

    await rm(join(tempRoot, "knowledge", "extra-dir"), { recursive: true });
    await symlink(join(tempRoot, "knowledge", "index.md"), join(tempRoot, "knowledge", "alias.md"));
    await assert.rejects(() => checkKnowledgeBundle(tempRoot), /Unexpected symbolic link in knowledge\/: knowledge\/alias\.md/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("knowledge bundle check refuses dirty canonical sources", async () => {
  const tempRoot = await createIsolatedBundleRepo({ generate: true });
  try {
    await writeFile(join(tempRoot, "docs", "glossary.md"), "# Modified\n", "utf8");
    await assert.rejects(() => checkKnowledgeBundle(tempRoot), /Refusing staged or unstaged source changes: docs\/glossary\.md/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("knowledge bundle conformance rejects invalid composed index and resource metadata", async () => {
  const tempRoot = await createIsolatedBundleRepo();
  try {
    const composed = composeKnowledgeBundle(tempRoot);

    const badIndex = composed.map((entry) =>
      entry.output === "knowledge/index.md" ? { ...entry, content: "---\ntype: index\n---\n" } : entry,
    );
    assert.throws(() => validateComposedBundle(badIndex), /knowledge\/index\.md: frontmatter must declare okf_version: 0\.2/);

    const badResource = composed.map((entry) =>
      entry.output === "knowledge/glossary.md" ? { ...entry, content: entry.content.replace("status: draft", "status: accepted") } : entry,
    );
    assert.throws(() => validateComposedBundle(badResource), /knowledge\/glossary\.md: frontmatter must declare status: draft/);

    assert.doesNotThrow(() => validateComposedBundle(composed));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
