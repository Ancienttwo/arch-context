# archctx / archctx-contracts 0.21.1 preparation

The release covers the fixes after `v0.21.0` (`4269ef0`) on `main`.
This patch release makes archctx the single authority for local store admission (#699) and adds a public way to stop the singleton daemon.

## Release notes

archctx 0.21.1 binds SQLite sidecars to the writer that created them, fails closed on writer locks it cannot prove, and adds `archctx daemon stop`.

- **Writer locks name their holder and their store (`store-admission-v1`):**
  - A store writer lock (`<store>.cache.lock`, `code-facts.sqlite.write.lock`) now carries `archcontext.store-writer-lock/v1`: the holder pid and process start identity, the canonical store path, and, once the store is open, the device and inode of the database, `-wal` and `-shm`. The lock file appears atomically with its complete record.
  - A holder is live only while its pid runs with the same start identity, so a recycled pid is never taken for the holder. A holder is dead only when `kill(pid, 0)` gives `ESRCH`, or a readable record shows that the process with its pid exited or has another start identity. When the pid exists but its start time cannot be read (Linux `/proc` mounted `hidepid=2` for another account's process, `/proc` access denied, a failed `ps`, Windows denying the start time, or a probe timeout), the state is unknown: the acquisition fails with `runtime-writer-holder-unverified` and the lock stays. The rule is the same on every platform.
  - Each process keeps its own start identity once a probe reads it. After an inconclusive probe it probes again only after 5 s. On Windows a probe gets 60 s, the measured PowerShell cold-start budget.
  - A takeover of a dead holder's lock replaces the record in one rename under the `.reap` guard; no acquisition takes the lock while a live guard exists. Right before the rename the guard must still be the caller's and the lock must still hold the exact dead record that was judged; otherwise the caller retries. A dead guard is renamed aside and unlinked only when its bytes are the dead guard that was judged; a guard that changed in the meantime stays aside and is not put back, and the next acquisition removes it once its holder is dead. The new record keeps the dead holder's file bindings until the store opens and binds its own. If the open fails first (for example, the staged probe cannot write to the temp directory), the dead holder's record goes back in place byte for byte, so the next open can still admit its WAL. If that restore fails (for example, `ENOSPC`), release fails with `runtime-writer-lock-release-failed` and the process keeps the lock, so a later `close()` retries the restore.
  - Staging files that a crash left beside a lock (`<lock>.<pid>.<uuid>.tmp`) are removed only when their record names this store and the same dead pid. Any other file stays.
  - archctx takes over a lock only when it is a conforming record for this store whose holder is provably dead. Any other file at the lock path (unparseable, foreign, a directory, a 0.21.0 record without a start identity, or a record that names another store) fails with `runtime-writer-lock-unrecognized`, which names the file in `details.lockPath`, and stays in place. The "unreadable for 5 s means stale" removal is gone.
- **Sidecar provenance:** on a cold open, residual `-wal` and `-shm` files are admitted only when the dead holder's lock recorded exactly those files beside exactly this database. SQLite then replays the WAL, after a staged copy proves the replayed store is a v2 cache. Every other residual sidecar (no lock, a foreign lock, a lock that names another file, a replaced `-wal`) is refused with `local-store-unproven-file`, and the database, sidecars and lock stay byte-for-byte unchanged. `-journal` is always refused. Every file-backed local cache connection now runs under the writer lock.
- **Clean shutdown leaves no sidecars:** a clean close of the local cache store removes `-wal` and `-shm`, also under Bun on macOS, whose system SQLite otherwise keeps them.
- **`archctx daemon stop` (`daemon-stop-v1`):** stops the singleton `archctxd` of the current state root (`ARCHCONTEXT_STATE_DIR` or the OS user-data root) through the `host.shutdown` drain. It reports `data.outcome: "stopped"` only after the daemon released the state root through its graceful path and no cache store has residual files. The stores checked are the ones the daemon lists in its `host.shutdown` reply (every store it opened, also through an `ARCHCONTEXT_LOCAL_STORE_PATH` override) plus the workspace stores of the state root. `details.leftovers` names at most 8 paths that the failure contract accepts (absolute, at most 1,024 UTF-8 bytes); `leftoverCount` counts all of them. It reports and `"not-running"` (exit 0) when no daemon held it. It fails with `daemon-stop-timeout` when the daemon still held the state root at the deadline, and with `daemon-stop-unclean` when the daemon exited but left its lock, its connection file or cache store sidecars; `details.leftovers` names them and the command removes none of them. It never starts a daemon.
- **`debt --delta` takes the cache writer lock:** `archctx debt --delta` opens the local cache only under its writer lock, for the base read and for the save. A concurrent run, or any other process that holds the cache store, makes it fail with `runtime-writer-owned`; retry it after the other run ends.
- **`ARCHCONTEXT_LOCAL_STORE_PATH` resolves to an absolute path** against the current directory once, where archctx reads it.

### Compatibility notes

Upgrade `archctx` and `archctx-contracts` together. The Node.js engine range (`>=22.22 <27`), `archcontext.runtime-rpc/v2`, the projection manifest and the local-cache SQLite schema are unchanged from `0.21.0`.

- **A 0.21.0 lock is not recognised.** A `.cache.lock` or `.write.lock` left by a crashed `0.21.0` process has no start identity, so `0.21.1` refuses it with `runtime-writer-lock-unrecognized` instead of removing it. Stop every `0.21.0` daemon before the upgrade (`archctx daemon stop` from `0.21.1`, or let it idle out). If a crash left such a lock, check that no archctx process runs, then remove the file named in `details.lockPath`.
- **The local store needs a filesystem with hard links.** The writer lock appears through `link(2)`. On a filesystem without hard links (FAT, exFAT, some SMB shares) the acquisition fails with `runtime-writer-lock-filesystem-unsupported`. This includes `EISDIR`, which Node 24 reports for `link()` on exFAT. There is no fallback: move the state directory, or set `ARCHCONTEXT_LOCAL_STORE_PATH`, to a filesystem with hard-link support.
- **Real daemon commands only:** the `rpc-version-mismatch` message and its `upgradeCommand` fact now name `archctx daemon stop` (was `archctx daemon upgrade`, which does not exist). The product-version manifest names the daemon entrypoint `archctx` (was `archctx daemon start`). A consumer that matches the old `upgradeCommand` value must accept the new one.
- **New failure reasons:** `runtime-writer-lock-release-failed` (`AC_PRECONDITION_FAILED`, retryable, fact `lockPath`), `runtime-writer-lock-unrecognized` (`AC_PRECONDITION_FAILED`, not retryable, fact `lockPath`), `runtime-writer-holder-unverified` (`AC_PRECONDITION_FAILED`, retryable, fact `lockPath`), `runtime-writer-lock-filesystem-unsupported` (`AC_PRECONDITION_FAILED`, not retryable, fact `lockPath`), `daemon-stop-timeout` (`AC_RUNTIME_UNAVAILABLE`, retryable, fact `pid`) and `daemon-stop-unclean` (`AC_PRECONDITION_FAILED`, not retryable, facts `pid`, `leftovers`, `leftoverCount`).
- **New capability flags:** `daemon-stop-v1` and `store-admission-v1`.
- **Downstream store checks:** callers that probe the local cache before launch (sidecar blacklists, writer-lock parsers, staged v2-schema copies) can rely on archctx instead once they require `store-admission-v1`.

### Known residuals

The provenance check binds sidecars by device and inode. It does not cover these cases, and 0.21.1 adds no machinery for them:

- An actor that ignores the writer lock (for example, a restore tool) overwrites `-wal` in place, so the inode stays the same.
- A `-wal` is deleted and the filesystem gives its inode number to a new file at the same path.
- A path component changes between the provenance check and the SQLite open, so the open resolves the path again to other files.
- The takeover checks the guard and the lock record, then renames. A competing recovery that acts between that check and the rename is not excluded; portable filesystems offer no conditional rename. Reaching it needs a stolen guard plus a second takeover inside a two-syscall window.
- A `daemon stop` that does not receive the shutdown reply (another stop already started the drain) checks only the workspace stores of the state root. The stop that started the drain checks every store the daemon opened.

## Evidence and remaining gates

- [x] Version authorities synchronized to `0.21.1`. The practice catalog digest is `sha256:8d6c1869865135ac7a47925ae8a464a10d5a01ad4442a943255003bf121d6015`.
- [ ] Merge the release PR on green `verify`.
- [ ] Publish `archctx@0.21.1` and `archctx-contracts@0.21.1` interactively with npm web authentication.
- [ ] Create the `v0.21.1` tag and GitHub Release attaching `archctx-0.21.1.tgz`, `archctx-contracts-0.21.1.tgz`, and `SHA256SUMS`.

## Publication

Follow [the npm release runbook](../../docs/runbooks/npm-release.md) for the publication steps.

## Rollback

Before publication, run `git revert <squash-commit>` to restore the `0.21.0` version authorities. Once an upload is accepted, wait for registry visibility. Published versions are immutable, so a fix after publication needs a new version.
