# ADR-016: Track Claude Code settings.json Ownership Per Entry in the Receipt

**Status:** Proposed\
**Date:** 2026-12-12\
**Project:** Advanced Harness\
**Decision scope:** How the Claude Code installer records which `deny`, `ask`, and `allow` entries and which `agent` value in `.claude/settings.json` the harness owns, so that uninstall and update remove only those entries and keep the user's edits. Covers issue #295 only; it refines the whole-file rule in ADR-013 point 6.

## Context

ADR-013 point 6 keeps `settings.json` as a whole-file managed artifact: uninstall restores it only when it is unchanged since install, and a later user edit blocks the automatic restore. The receipt therefore cannot say which entries the harness wrote.

Two problems follow from that model:

1. **Silent edit loss across update.** An update records the file's current content as the new installed state. A user edit made between install and update is then recorded as harness content, so a later uninstall treats it as installed and removes it with the rest of the file, or the edit is lost when the harness rewrites the file.
2. **Rules that are never retired.** The harness writes deny and ask rules that it may later drop from its own list, but the earlier rules stay in the file because nothing records that they were the harness's. Removing a deselected MCP server's rules needs the same information: the current merge removes every allow rule under the server's prefix, including rules the user added by hand.

The receipt already records whole-file before and after content for `settings.json`. What is missing is per-entry attribution.

## Decision Drivers

1. Uninstall removes only what the harness added, and keeps every other entry and edit.
2. A pre-existing entry, including one identical to a harness rule, is never claimed.
3. Update never claims a user edit as harness content.
4. Cancelling leaves no writes, backups, or receipts, and every retired entry is listed before the final confirmation.
5. The change fits the existing receipt lineage and preflight, backup, and changed-after-review checks, with no new pending-operation kinds.

## Considered Options

### A. Keep the whole-file rule (ADR-013 point 6)

No change. Uninstall stays blocked by any edit, update keeps absorbing edits into the recorded after state, and deny and allow rules are never retired.

### B. Derive ownership from the diff at uninstall

Compare the current file with the recorded before and after content, and remove what the harness added. Rejected: update already writes the user's edits into the recorded after state, so the diff no longer separates user entries from harness entries. Uninstall would then remove user edits that update absorbed.

### C. An explicit `claudeSettings` field in receipt version 3 (chosen)

Record the owned entries in the receipt, within the existing version 3 schema for Claude Code: `agentBefore` (absent, or `lead` when the user already had it), `owned` (`deny`, `ask`, `allow` rule strings), and `createdKeys` (the `permissions` keys the harness created). The managed-file entry for `settings.json` keeps its before bytes, which give file-created evidence, foreign-owner protection, and pruning. Uninstall restores `settings.json` per entry. A receipt without the field, from before this decision, migrates on the next install or update; uninstall keeps the whole-file rule for it, and a successful uninstall records the restored marker (point 9) so the next install does not migrate the old evidence.

### D. The same field in a new receipt version 4

Rejected. Inferred from the code, not verified against the shipped readers: lineage readers accept only versions 2 and 3 and skip other versions, so a version 4 successor could be ignored, and an older receipt could then be read as the active head while the real head is stale. A version bump would also require every reader to handle a second version for one host.

### E. A Codex-style external manifest

Keep the ownership list in a separate file beside the receipts. Rejected: it would be a second source of truth that can disagree with the receipt, and it would need its own validation, locking, and recovery rules.

## Decision

Option C, with these conformance points:

1. **Record.** A Claude Code receipt version 3 may carry `claudeSettings: { agentBefore, owned: { deny, ask, allow }, createdKeys }`. Rules are exact strings and unique within each list. `createdKeys` is drawn from `permissions`, `permissions.deny`, `permissions.ask`, and `permissions.allow`. The field is valid only on version 3 receipts for host `claude-code`, and only with exactly one `settings.json` managed-file entry.
2. **Validation.** An owned rule must be absent from the recorded before content and present in the recorded after content. Each created key must be absent from the before content. A created key may be absent from the after content: the user, or a later deselection, may have removed the empty key, and uninstall then has nothing to remove for it (#295 F3). `agentBefore` must match the before content. Malformed lists are rejected.
3. **Lineage.** A successor may not drop `claudeSettings` once a predecessor has it, may not change `agentBefore`, and may not drop a created key. A successor may add a created key, so an earlier install's evidence is kept when a later install creates a new key (for example, the first MCP selection creating `permissions.allow`). The one exception is a successor of a receipt that carries the restored marker (point 9): that install starts a new `agentBefore`, owned set, and created-key set from the current file. Its settings managed-file entry records the current file as its before state. Every other managed-file entry keeps its earliest before state, so uninstall of those files is unchanged.
4. **Ownership at install and update.** Owned entries after the merge are the prior owned entries still desired, plus desired entries the merge adds that were neither in the current text nor in the baseline. A user's entry that already existed is never claimed. A prior owned entry no longer desired is retired and listed in the preview before the final confirmation: for `allow`, every copy of the rule is removed, including padded and repeated copies, and for `deny` and `ask`, one exact occurrence is removed. A desired entry the user deleted is added back and stays owned.
   - **Tidy.** For `allow` rules only, the identity used for these checks is the rule with surrounding whitespace removed. On install and update, the copies of a desired `allow` rule (repeats or padded forms) collapse into one clean copy, and each tidied copy is listed in the preview. Only a copy the harness owns or adds is claimed. A baseline entry that is the same rule after trimming counts as pre-existing, so a padded form of a rule the user already had is never claimed, even though the merge writes its clean form. Other `allow` rules, including rules under the same MCP server prefix, are not touched. `deny` and `ask` rules are not tidied.
   - The receipt still records owned rules in exact form. Validation compares `allow` rules by the same trimmed identity against the baseline, and an owned `allow` rule must already be in clean form.
5. **Migration.** A receipt without the field migrates on the next install or update. Owned entries are derived from the baseline and the installed content of the earliest lineage receipt that has a settings entry and comes after the last restored marker (#295 F5; the walk from the head stops at a restored receipt). The owned set is the rules that installed content added to the baseline, plus desired entries that are not in the baseline, plus the head receipt's recorded `claudeMcp.allow` rules that are not in the baseline (#295 F4: an MCP rule the harness wrote after the first install is attributed, so deselecting that server removes it). Other current entries are reported as `not attributed; kept`. A migration counts as a change even when the file already matches, so the record is written after confirmation (F7).
6. **Uninstall.** The restore reads the file again at each step. It removes an owned `agent` only while it is still `lead`, removes one exact occurrence of each owned rule, and removes a created key only when it is empty. A user-changed `agent`, a further copy of an owned rule, and a rule the user modified are kept and reported. When the result equals the recorded before content, the exact before bytes are written, so a zero-byte prior file stays zero bytes. A file that was absent before and is empty afterward is removed. Any other result is written with `remove harness entries; keep your edits`. A missing file is a no-op when it was absent before and a conflict when it existed. Invalid JSON, a non-object root, a non-object `permissions`, or a non-array owned category is a conflict with no writes. A padded copy of an owned `allow` rule (surrounding whitespace) is a further copy: it is kept and reported, not removed (F9). The settings entry is restored after the other managed files, so a failure in another file leaves `settings.json` unchanged and a rerun cannot strip a further copy twice. A receipt that carries the restored marker (point 9) leaves `settings.json` alone.
7. **Formatting.** Installs keep their current serialization. Uninstall edits the current text in place, so user formatting and line endings are kept.
8. **Documentation.** `docs/installation.md` and `docs/glossary.md` describe the owned settings entry, the restored marker, and the uninstall behavior. ADR-013 point 6 refers to this ADR.
9. **Restored marker.** A successful uninstall records `claudeSettingsRestored: true` on a successor of the head receipt (version 3, host `claude-code`, exactly one `settings.json` managed-file entry; `claudeSettings` is optional, so a receipt written before the field gets the marker too). The marker is written only after the settings restore succeeded and is not written for a cancelled, blocked, or conflicting uninstall. The successor is created as a pending receipt before any uninstall write and finalized after `settings.json` is restored. If the restore failed before the settings write, the pending receipt is cleared. If the failure came after the settings write, the pending receipt is kept, and the uninstall reports that the marker was not recorded and that a rerun must wait, because a rerun could remove a further copy again. The recovery step follows the harness entries still in `settings.json`, not whether its content changed: entries still present, or no pre-write backup, means delete the pending receipt and rerun; entries gone means mark the pending receipt complete and rerun; a file that cannot be read as settings means restore it from the backup first (#295 R1). A receipt without `claudeSettings` has no entry record; its whole-file restore cannot remove a further copy, so deleting the pending receipt and rerunning is the step. The marker goes to the recovery directory when that directory's active head is the receipt being uninstalled, and otherwise beside the receipt passed with `--receipt`, so a copy of a receipt does not leave the active chain unmarked (#295 R3). A later uninstall of a marked receipt leaves `settings.json` alone. A later install starts settings ownership from the current file (point 3). No version 4 and no separate file are used: an older harness rejects the new field, so it refuses the Claude Code chain for that target rather than misreading it.
## Consequences

**Positive:** Uninstall keeps user edits made after install, including edits absorbed by an update. Deselected MCP rules and retired deny and ask rules are removed and listed before confirmation. Pre-existing entries are never removed by uninstall.

**Negative:** A version 3 receipt with `claudeSettings` or `claudeSettingsRestored` is not readable by harness versions before this change, which refuse its unknown fields. Once this version has installed or uninstalled a Claude Code target, an older harness cannot run install, update, or uninstall against that target's receipt chain. Its foreign-claim guard also reads that chain before OpenCode and Antigravity install and update, so those are refused too while the chain stays in the recovery directory. Uninstalling first does not clear it, because the restored marker receipt carries the refused fields. Downgrading is therefore not a plain reinstall of the older version (see Adoption). An uninstall that stops after `CLAUDE.md` is restored and keeps the user's edits can leave a rerun blocked on that file ("harness block edited or missing"); the documented recovery is manual, copying the harness blocks back from the backup (installation guide), because no restored marker covers instruction files. Installs still reformat `settings.json` with `JSON.stringify`, as before. When a user adds a rule identical to a harness rule after install, the two entries are indistinguishable in the file: uninstall removes one occurrence and keeps the other, and the ownership of the remaining one stays ambiguous. Install and update go further for `allow` rules: the repeated or padded copies of a desired or owned rule collapse into one clean copy, so a user's identical copy is merged into it, and if the rule is later retired every copy goes with it. The preview lists each tidied and retired copy before confirmation. A migrated receipt attributes only what the earliest settings evidence recorded (and the recorded MCP allow rules), so entries added by the user between the first install and the migration are kept but not attributed. A reinstall after an uninstall starts from the current file, so a rule the user wrote after uninstall is the user's, even when it matches a harness rule.

**Neutral:** Antigravity, OpenCode, and Codex keep their whole-file or current ownership rules. The `settings.local.json` file and `--adopt-existing` for Claude Code are out of scope.

## Adoption

Accepting this ADR does not by itself change any installed Claude Code file. The implementation for #295 covers the receipt field and its validation and lineage checks, the merge that records ownership, the migration, the uninstall planner, the preflight and confirmation flow, the install and uninstall tests, smoke case SMK-CC-08, and the documentation listed in #295. Rollback: revert the change. Before downgrading, resolve every Claude Code receipt chain that this version wrote: uninstall each Claude Code target with this version, then move the receipt files whose `host` is `claude-code` out of the recovery directory. Moving them back to use this version needs the same care: move the older version's receipts for that target aside first if it installed Claude Code there, because two unrelated heads stop discovery. A harness before this change refuses the `claudeSettings` and `claudeSettingsRestored` fields, so it cannot uninstall such a target. Older discovery filters receipts by target and host before it validates them, so a receipt for another target or host is validated only when a command asks for its chain. The procedure-skill foreign-claim guard (`assertNoForeignManagedFileClaims` in `src/procedure-deployment.ts`) is different: it discovers the chain of every other host's target, including the Claude Code target, before OpenCode and Antigravity install and update, so a Claude Code chain left in the recovery directory blocks those commands too. Receipts without these fields are read as before.

## Reconsideration

- Claude Code changes how it merges or validates `settings.json` (for example a managed settings scope or a rule-level provenance field), which would make the recorded ownership redundant or wrong.
- Users report that uninstall removes an identical rule they added by hand, showing that the identical-rule ambiguity matters in practice.
- Users report that migrated receipts leave entries they expected to see removed, or that the `not attributed` report is too noisy to be useful.

## References

- [#279](https://github.com/IkariMeister/advanced-harness/issues/279): Claude Code External MCP exposure.
- [#295](https://github.com/IkariMeister/advanced-harness/issues/295): Per-rule ownership for Claude Code `settings.json`.
- [ADR-013](0013-claude-code-external-mcp-exposure.md): Claude Code External MCP exposure; point 6 is refined here.
- [ADR-014](0014-self-contained-installed-preflight-runtime.md): Installed preflight runtime, which uses the same receipt-managed file evidence.
- Implementation: `src/claude-settings-ownership.ts` (types, validation, migration, uninstall planner); `src/claude-code-compiler.ts` (merge); `src/receipt-lineage.ts` (receipt version 3 fields, lineage checks, restored marker); `src/claude-code-adapter.ts` (prior evidence, reset, install); `src/uninstall-cli-flow.ts` (marker write order and failure handling).
