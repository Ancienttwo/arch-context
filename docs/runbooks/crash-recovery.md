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
2. List what the ChangeSet left, files that Git ignores included:

   ```sh
   find . -name node_modules -prune -o \( -name '*.archctx-backup' -o -name '*.archctx-tmp-[0-9]*-[0-9]*' \) -print
   git status --short -uall
   ```

3. Copy each listed backup, each file that it belongs to, and each untracked or changed file that the
   ChangeSet could have written to a directory outside the repository. Git cannot restore uncommitted
   content.
4. Compare every file in the operations of the ChangeSet plan with its backup and with `git diff`.
   `git status` shows only the files that changed, so it cannot show that the ChangeSet was complete. A
   file of the plan without a backup is one of these:
   - The ChangeSet created it.
   - The ChangeSet stopped before it reached the file, which still has the old content.
   - The ChangeSet stopped during cleanup, which removes the backups one at a time. Every write was
     complete, so each file already has the new content.
   - The ChangeSet stopped during a rollback, which had already put the old content back.
5. Choose one direction for the whole ChangeSet:
   - **Keep the new content** only when every file of the plan has it. This is the result of a stop
     during cleanup. Remove the backups. Without the plan, go back instead.
   - **Go back** when you have the old content of every file that the ChangeSet replaced: from its
     backup, from Git, or already in place. Run `mv <path>.archctx-backup <path>` for each backup and
     restore the other files. Move a file aside only when you are sure that the ChangeSet created it.
     Restoring the remaining backups alone can leave a mix of old and new content.
6. Remove the listed `<path>.archctx-tmp-<pid>-<n>` files whose `<path>` is a file of the ChangeSet.
7. Run `archctx validate` and review `git diff`. Plan the ChangeSet again if you went back. Then remove
   the copies from step 3.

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
