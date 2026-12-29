import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkKnowledgeBundle } from "../scripts/check-knowledge.ts";
import { composeKnowledgeBundle, sources } from "../scripts/generate-knowledge.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function createIsolatedBundleRepo(): Promise<string> {
  const tempRoot = await mkdtemp(join(tmpdir(), "knowledge-repo-"));
  execFileSync("git", ["init"], { cwd: tempRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tempRoot, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: tempRoot, stdio: "ignore" });

  for (const item of sources) {
    await cp(join(repoRoot, item.source), join(tempRoot, item.source), { recursive: true });
  }
  execFileSync("git", ["add", "."], { cwd: tempRoot, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "Initial sources"], { cwd: tempRoot, stdio: "ignore" });

  // The bundle is generated locally and not tracked, so generate it here rather than reading the checkout's knowledge/.
  const composed = composeKnowledgeBundle(tempRoot);
  for (const entry of composed) {
    await mkdir(dirname(join(tempRoot, entry.output)), { recursive: true });
    await writeFile(join(tempRoot, entry.output), entry.content, "utf8");
  }
  return tempRoot;
}

test("knowledge bundle passes OKF v0.2 conformance and reproducibility check", async () => {
  const tempRoot = await createIsolatedBundleRepo();
  try {
    const result = await checkKnowledgeBundle(tempRoot);
    assert.equal(result.checkedFiles, 4);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("knowledge bundle check rejects unexpected files and symlinks in knowledge/", async () => {
  const tempRoot = await createIsolatedBundleRepo();
  try {
    await writeFile(join(tempRoot, "knowledge", "extra.md"), "---\ntype: note\n---\n", "utf8");
    await assert.rejects(() => checkKnowledgeBundle(tempRoot), /Unexpected file in knowledge\//);

    await rm(join(tempRoot, "knowledge", "extra.md"));
    await symlink(join(tempRoot, "knowledge", "index.md"), join(tempRoot, "knowledge", "alias.md"));
    await assert.rejects(() => checkKnowledgeBundle(tempRoot), /Unexpected file in knowledge\/: knowledge\/alias\.md/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("knowledge bundle check rejects missing output, invalid index metadata, stale output, and dirty sources", async () => {
  const tempRoot = await createIsolatedBundleRepo();
  try {
    const baseline = await checkKnowledgeBundle(tempRoot);
    assert.equal(baseline.checkedFiles, 4);

    // 1. Missing output
    await rm(join(tempRoot, "knowledge", "glossary.md"));
    await assert.rejects(() => checkKnowledgeBundle(tempRoot), /Missing expected knowledge bundle file: knowledge\/glossary\.md/);

    // Restore valid bundle
    for (const entry of composeKnowledgeBundle(tempRoot)) {
      await writeFile(join(tempRoot, entry.output), entry.content, "utf8");
    }

    // 2. Invalid index metadata
    await writeFile(join(tempRoot, "knowledge", "index.md"), "---\ntype: index\n---\n", "utf8");
    await assert.rejects(() => checkKnowledgeBundle(tempRoot), /knowledge\/index\.md: frontmatter must declare okf_version: 0\.2/);

    // Restore valid index, then test stale output
    for (const entry of composeKnowledgeBundle(tempRoot)) {
      await writeFile(join(tempRoot, entry.output), entry.content, "utf8");
    }
    const staleContent = `${await (await import("node:fs/promises")).readFile(join(tempRoot, "knowledge", "glossary.md"), "utf8")}\nstale\n`;
    await writeFile(join(tempRoot, "knowledge", "glossary.md"), staleContent, "utf8");
    await assert.rejects(() => checkKnowledgeBundle(tempRoot), /knowledge\/glossary\.md: out of sync with HEAD/);

    // 3. Unstaged canonical-source change
    await writeFile(join(tempRoot, "docs", "glossary.md"), "# Modified\n", "utf8");
    await assert.rejects(() => checkKnowledgeBundle(tempRoot), /Refusing staged or unstaged source changes: docs\/glossary\.md/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
