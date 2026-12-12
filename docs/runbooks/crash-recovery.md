# Crash Recovery Runbook

## Scope

ArchContext local state is rebuildable. Git `.archcontext/` files remain the source of truth; local SQLite stores derived sessions, evidence, verification, and reviews.

## Drill

1. Stop `archctxd`.
2. Run `archctx paths` and move the reported `runtime.sqlite*` files aside, or move the reported workspace runtime state directory aside if daemon connection, lock, log, or review-run state is suspect.
3. Run `archctx init` if `.archcontext/manifest.yaml` is absent.
4. Run `archctx sync`.
5. Run `archctx validate`.
6. Run `archctx context --task "recovery smoke"`.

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
Do not reconstruct or truncate the request, replay a write, or clear the journal.
See [lost apply responses](architecture-documentation-projections.md#lost-apply-responses).

## Unresolved journals and a manifest rollback conflict

`changeset-recovery-unresolved` keeps each original journalId, changeSetId, root and reason.
If `authorityReadbackRequired` is true, read the complete list through the existing authenticated
`runtimeStatus` RPC or `/health` and compare its count and `digestJson(unresolvedJournals)` with
`journalCount` and `authorityDigest`. The failure is not a partial list or an authorization to
reconstruct/truncate recovery bindings. Repair the original cause before restarting to retry.

`changeset-rollback-conflict` means another writer replaced a projection manifest after this
ChangeSet published it, and rollback could not safely restore all files. Existing conflicting bytes,
including raised engine floors, are preserved; the original backup and pending journal are kept.
Other safely reversible files are restored. Do not report this outcome as a complete rollback or
retry the write as if it were uncommitted and harmless. Inspect the original journal and backup.
Before the failed writer releases its lock, the daemon publishes the complete pending-journal
list to status/health and refuses later writes with `changeset-recovery-unresolved`, including
writes in another repository served by the same daemon. It does not automatically recover while
an operation is active. If the journal snapshot cannot be read, status and later writes require
a successful read before proceeding; the original failure or committed result is retained.
Startup recovery refuses the same conflicting existing bytes, including a first-created manifest.
Historical journals may record a manifest destination more than once. Recovery checks that
normalized destination against its final journal postimage, then uses the existing reverse
rollback to unwind the entries. If a later existing-file entry has no backup, its earlier
rollback-relevant postimage remains eligible for an unpublished intent or interrupted unwind;
arbitrary external bytes still require manual recovery.

A missing destination has no external bytes to protect, so existing recovery may restore its
complete backup. The current journal cannot distinguish a crash before publication from an
external deletion after publication; absence follows that existing recovery rule. No new persistent
publication state or automatic reconstruction is introduced. A non-regular/unreadable replacement
or non-UTF8 bytes cannot be mistaken for a missing or matching manifest.

Manifest conflict checks protect the bytes observed at rollback/recovery boundaries under the
existing cooperative single-writer ownership contract. The lstat/read/hash/remove/rename sequence
is not an atomic filesystem transaction against arbitrary external processes racing those checks.
Quiesce other writers during manual repair; no unconditional cross-process isolation is promised.
