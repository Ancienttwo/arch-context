# archctx / archctx-contracts 0.21.1 preparation

The release covers the fixes after `v0.21.0` (`4269ef0`) on `main`.
This patch release makes archctx the single authority for local store admission (#699) and adds a public way to stop the singleton daemon.

## Release notes

archctx 0.21.1 binds SQLite sidecars to the writer that created them, fails closed on writer locks it cannot prove, and adds `archctx daemon stop`.

- **Writer locks name their holder and their store (`store-admission-v1`):**
  - A store writer lock (`<store>.cache.lock`, `code-facts.sqlite.write.lock`) now carries `archcontext.store-writer-lock/v1`: the holder pid and process start identity, the canonical store path, and, once the store is open, the device and inode of the database, `-wal` and `-shm`. The lock file appears atomically with its complete record.
  - A holder is live only while its pid runs with the same start identity, so a recycled pid is never taken for the holder.
  - archctx removes a lock only when it is a conforming record for this store whose holder is provably dead. Any other file at the lock path (unparseable, foreign, a directory, a 0.21.0 record without a start identity, or a record that names another store) fails with `runtime-writer-lock-unrecognized`, which names the file in `details.lockPath`, and stays in place. The "unreadable for 5 s means stale" removal is gone.
- **Sidecar provenance:** on a cold open, residual `-wal` and `-shm` files are admitted only when the dead holder's lock recorded exactly those files beside exactly this database. SQLite then replays the WAL, after a staged copy proves the replayed store is a v2 cache. Every other residual sidecar (no lock, a foreign lock, a lock that names another file, a replaced `-wal`) is refused with `local-store-unproven-file`, and the database, sidecars and lock stay byte-for-byte unchanged. `-journal` is always refused. Every file-backed local cache connection now runs under the writer lock.
- **Clean shutdown leaves no sidecars:** a clean close of the local cache store removes `-wal` and `-shm`, also under Bun on macOS, whose system SQLite otherwise keeps them.
- **`archctx daemon stop` (`daemon-stop-v1`):** stops the singleton `archctxd` of the current state root (`ARCHCONTEXT_STATE_DIR` or the OS user-data root) through the `host.shutdown` drain. It reports `data.outcome: "stopped"` after the daemon released the state root, `"not-running"` (exit 0) when no daemon held it, and fails with `daemon-stop-timeout` when the daemon still held it at the deadline. It never starts a daemon.

### Compatibility notes

Upgrade `archctx` and `archctx-contracts` together. The Node.js engine range (`>=22.22 <27`), `archcontext.runtime-rpc/v2`, the projection manifest and the local-cache SQLite schema are unchanged from `0.21.0`.

- **A 0.21.0 lock is not recognised.** A `.cache.lock` or `.write.lock` left by a crashed `0.21.0` process has no start identity, so `0.21.1` refuses it with `runtime-writer-lock-unrecognized` instead of removing it. Stop every `0.21.0` daemon before the upgrade (`archctx daemon stop` from `0.21.1`, or let it idle out). If a crash left such a lock, check that no archctx process runs, then remove the file named in `details.lockPath`.
- **New failure reasons:** `runtime-writer-lock-unrecognized` (`AC_PRECONDITION_FAILED`, not retryable, fact `lockPath`) and `daemon-stop-timeout` (`AC_RUNTIME_UNAVAILABLE`, retryable, fact `pid`).
- **New capability flags:** `daemon-stop-v1` and `store-admission-v1`.
- **Downstream store checks:** callers that probe the local cache before launch (sidecar blacklists, writer-lock parsers, staged v2-schema copies) can rely on archctx instead once they require `store-admission-v1`.

## Evidence and remaining gates

- [x] Version authorities synchronized to `0.21.1`. The practice catalog digest is `sha256:8d6c1869865135ac7a47925ae8a464a10d5a01ad4442a943255003bf121d6015`.
- [ ] Merge the release PR on green `verify`.
- [ ] Publish `archctx@0.21.1` and `archctx-contracts@0.21.1` interactively with npm web authentication.
- [ ] Create the `v0.21.1` tag and GitHub Release attaching `archctx-0.21.1.tgz`, `archctx-contracts-0.21.1.tgz`, and `SHA256SUMS`.

## Publication

Follow [the npm release runbook](../../docs/runbooks/npm-release.md) for the publication steps.

## Rollback

Before publication, run `git revert <squash-commit>` to restore the `0.21.0` version authorities. Once an upload is accepted, wait for registry visibility. Published versions are immutable, so a fix after publication needs a new version.
