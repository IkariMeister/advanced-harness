# Knowledge bundle generation

`npm run knowledge:generate` writes the OKF v0.2 projection under `knowledge/`. The
bundle is generated locally and is not committed to Git: `/knowledge/` is in
`.gitignore`, so a fresh clone has no `knowledge/` directory until you run the
generator. The explicit allowlist is defined in `scripts/generate-knowledge.ts`:
the glossary, ADR-003, and the OpenCode-native workflow. Runtime instructions,
agent templates, and operational memory are excluded.

Each resource is marked `status: draft` and includes its source document's latest
committed revision in a GitHub blob permalink. Generation checks Git's staged and
unstaged status for every source and projects the committed `HEAD` bytes, avoiding
false dirty detection from platform line-ending conversion. Commit or discard source
edits before generating. Validate all sources before changing any generated output;
only the four named bundle files are maintained. Index links are rooted at the
bundle root (for example, `/glossary.md`); relative links between projected sources
are rewritten to their projected targets, while other repository links point to
pinned committed revisions.

ADR-003 remains Proposed. The workflow records its approved direction separately
from the still-pending pilot. Neither projected draft status nor a Proposed ADR
accepts a decision or authorizes implementation; implementation follows its own
approved plan.

To roll back generated content, delete the local `knowledge/` directory or regenerate
it with `npm run knowledge:generate` after correcting the sources. Because the bundle
is not tracked, rollback involves no Git revert or commit. Do not revert or alter
canonical source documents as part of bundle rollback. The generator derives
provenance from Git at runtime rather than storing revision hashes in code.

## Consuming the bundle

Run `npm run knowledge:generate` in your checkout before you consume the bundle.
Then start at `knowledge/index.md` to discover the projected resources and their types
(`glossary`, `architecture-decision`, and `workflow`). Each resource carries
`status: draft` and a revision-pinned `sources[].resource` permalink back to its
canonical source in `docs/`.

When reading the bundle, distinguish the current workflow
(`knowledge/workflows/opencode-native-workflow.md`, `type: workflow`) from the
Proposed architecture decision (`knowledge/architecture/0003-multi-methodology-development-architecture.md`,
`type: architecture-decision`, which remains Proposed pending its pilot). Canonical
documents under `docs/` remain authoritative. Run `npm run knowledge:check` to
verify OKF v0.2 conformance. The check is read-only: it does not run the generator
and never writes files, creates a `knowledge/` directory, or replaces a local copy.
A local copy that is out of date with `HEAD` is therefore not reported; run
`npm run knowledge:generate` to refresh it.

## Checking the bundle

`npm run knowledge:check` validates the bundle composed in memory from committed
`HEAD` bytes, using the same composition as the generator:

- Git must not track any file under `knowledge/` (`git ls-files -- knowledge`, run in
  the repository root). Force-added or merge-reintroduced files fail the check.
- The composed `knowledge/index.md` and each projected resource must satisfy the
  OKF v0.2 frontmatter and link conformance rules.
- Composing twice from the same `HEAD` must produce identical output.
- Composition refuses staged or unstaged changes to any canonical source, so
  commit or discard source edits before checking.

A missing `knowledge/` directory is normal and passes, because the bundle is not
tracked. If a local `knowledge/` directory exists, the check rejects unexpected
directories, files, and symbolic links in it, but it does not compare the contents
of its files with the composed output.
