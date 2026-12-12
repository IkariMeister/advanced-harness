import assert from "node:assert/strict";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkKnowledgeBundle } from "../scripts/check-knowledge.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("knowledge bundle passes OKF v0.2 conformance and reproducibility check", async () => {
  const result = await checkKnowledgeBundle(repoRoot);
  assert.equal(result.checkedFiles, 4);
});

test("knowledge bundle check rejects unexpected files in knowledge/", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "knowledge-check-"));
  try {
    await cp(join(repoRoot, "knowledge"), join(tempRoot, "knowledge"), { recursive: true });
    await writeFile(join(tempRoot, "knowledge", "extra.md"), "---\ntype: note\n---\n", "utf8");
    await assert.rejects(() => checkKnowledgeBundle(tempRoot), /Unexpected file in knowledge\//);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
