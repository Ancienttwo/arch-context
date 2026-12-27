# Crash Recovery Runbook

## Scope

ArchContext local state is rebuildable. Git `.archcontext/` files remain the source of truth; local SQLite stores derived sessions, evidence, verification, and reviews.

## Drill

1. Stop `archctxd`.
2. Resolve any [interrupted ChangeSet](#interrupted-changesets) first. A missing model file can be one that a killed ChangeSet moved to its backup.
3. Run `archctx paths` and move the reported `runtime.sqlite*` files aside, or move the reported workspace runtime state directory aside if daemon connection, lock, log, or review-run state is suspect.
4. Run `archctx init` if `.archcontext/manifest.yaml` is absent.
5. Run `archctx sync`.
6. Run `archctx validate`.
7. Run `archctx context --task "recovery smoke"`.

Expected result: model digest is restored from Git files and built-in code facts state is regenerated.


## Committed projection metadata over budget

`AC_PROJECTION_APPLY_COMMITTED` with reason `projection-apply-committed-manual-only` means the apply
already committed. Its stored receipt is retained, while the failure's details omit the complete
readback request because it exceeds 256 KiB. Automatic restore/replay refuses this receipt. Keep
both full `lookupKey` and `applyId`; `requestIdUnavailable: true` means the original request ID did
not fit the bounded failure, not that it was deleted from the receipt.

Preserve the checkout and complete receipt identities. Use the original compatible
producer with operator review. The 0.21 CLI cannot read back or recover historical
projection receipts. A current snapshot or a fresh render cannot prove delivery.
Do not reconstruct or truncate the request, or replay a write.
See [lost apply responses](architecture-documentation-projections.md#lost-apply-responses).

## Interrupted ChangeSets

A ChangeSet moves each file that it replaces or deletes to `<path>.archctx-backup`, writes the new
content to `<path>.archctx-tmp-<pid>-<n>` and renames that into place. It removes the backups after
the last write. A failure inside the process rolls the files back. A killed process does not: its
backups stay in the worktree, and archctx does not recover them automatically.

While a backup is present, `archctx init`, `archctx sync` and every ChangeSet plan and apply refuse
with `changeset-interrupted`. `details.paths` names up to eight backups and
`details.omittedPathCount` counts the rest. The files cannot show whether the ChangeSet stopped
before its last write or during cleanup, so an operator decides which content to keep:

1. Make sure that no other archctx write is running. If one was, retry after it finishes. Stop the
   daemon with `archctx daemon stop`.
2. List everything that the ChangeSet left, files that Git ignores included:

   ```sh
   find . -name node_modules -prune -o \( -name '*.archctx-backup' -o -name '*.archctx-tmp-*' \) -print
   git status --short
   ```

3. Choose one direction for the whole ChangeSet. Compare each `<path>.archctx-backup` with `<path>`:
   - **Go back to the content before the ChangeSet.** Run `mv <path>.archctx-backup <path>` for each
     backup. A file that the ChangeSet created has no backup, so remove each such untracked file that
     `git status` shows.
   - **Keep the new content.** Use this only when every `<path>` has the content that you want. Remove
     each `<path>.archctx-backup`.
4. Remove the `*.archctx-tmp-*` files.
5. Run `archctx validate`, review `git diff`, then plan the ChangeSet again if you went back.

A killed ChangeSet that only created files leaves no backup, so archctx cannot refuse the next write.
`git status` shows those files.

### Manifest rollback conflict

`changeset-rollback-conflict` means that another writer replaced the projection manifest after this
ChangeSet published it. The rollback restored the other files, kept the external manifest and kept the
original manifest as `docs/architecture/.projection-manifest.json.archctx-backup`. The next ChangeSet
refuses with `changeset-interrupted` until you resolve that backup.

Do not move this backup over the manifest without a comparison: the external manifest can carry a
raised `minimumRendererVersion` or `minimumProtocolVersion` that must stay. Keep the correct manifest,
remove the backup, then run `archctx docs drift`.

The conflict check reads the manifest and then replaces it. It is not an atomic transaction against
other processes, so stop other writers during a manual repair.
