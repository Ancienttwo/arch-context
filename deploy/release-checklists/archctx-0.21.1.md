# archctx / archctx-contracts 0.21.1 preparation

The release covers the fixes after `v0.21.0` (`4269ef0`) on `main`.
This patch release makes archctx the single authority for local store admission (#699) and adds a public way to stop the singleton daemon.

## Release notes

archctx 0.21.1 takes every writer lock from the operating system, admits SQLite sidecars only under that lock, and adds `archctx daemon stop`.

- **Writer locks are OS locks (`store-admission-v1`):**
  - Exclusive ownership of a local cache store, the code-facts store and the singleton daemon comes from a lock that the kernel holds for the process and releases when the process exits, however it exits. archctx uses SQLite's own file lock (`fcntl` on POSIX, `LockFileEx` on Windows) on a small lock database beside the guarded file: `<store>.writer.lockdb`, `code-facts.sqlite.writer.lockdb` and `daemon/archctxd.lockdb`. The holder keeps the lock database open in exclusive locking mode for as long as it owns the store.
  - A holder is live exactly while it holds the OS lock. archctx records no pid and no process start time, and it never probes a process. A second writer fails with `runtime-writer-owned` within 250 ms (1 s for code facts). After a crash, `kill -9` or a power loss, the next writer takes the lock at once.
  - A lock database appears atomically as a complete, empty SQLite file (written in a private staging file and published with `link(2)`). No acquisition writes to it, and archctx never deletes it, so every writer locks the same file. A file at the lock path that is not a lock database (a 0.21.0 JSON record, any other file, a directory) fails with `runtime-writer-lock-unrecognized`, which names the file in `details.lockPath`, and stays in place.
  - The daemon takes its OS lock before it touches its connection record or socket, and only the lock holder writes or removes them. A client attaches to a daemon whose socket answers, and starts a daemon only while the daemon lock is free; a daemon that loses the lock to another exits.
- **Sidecar admission:** a store opener takes the OS lock first. A free lock means that the last writer closed or died, so a residual `-wal`/`-shm` beside the database is that writer's: SQLite replays it, after a staged copy proves the replayed store is a v2 cache. A replay that is not a v2 cache, a sidecar without its database, and any `-journal` are refused with `local-store-unproven-file`, and the database and sidecars stay byte-for-byte unchanged. Every file-backed local cache connection runs under the writer lock.
- **Clean shutdown leaves no sidecars:** a clean close of the local cache store removes `-wal` and `-shm`, also under Bun on macOS, whose system SQLite otherwise keeps them. The lock databases stay; they hold no data.
- **`archctx daemon stop` (`daemon-stop-v1`):** stops the singleton `archctxd` of the current state root (`ARCHCONTEXT_STATE_DIR` or the OS user-data root) through the `host.shutdown` drain. The daemon answers `host.shutdown` after the drain: in-flight requests have finished and its stores are closed, so the reply lists every store it opened, also through an `ARCHCONTEXT_LOCAL_STORE_PATH` override. The command reports `data.outcome: "stopped"` only when the daemon lock is free and none of those stores, nor a workspace store of the state root, has a residual `-wal`, `-shm` or `-journal`. It reports `"not-running"` (exit 0) when no process holds the daemon lock. It fails with `daemon-stop-timeout` when the lock is still held at the deadline, and with `daemon-stop-unclean` when the lock is free but the daemon left its connection record or store sidecars; `details.leftovers` names at most 8 paths that the failure contract accepts (absolute, at most 1,024 UTF-8 bytes), `leftoverCount` counts all of them, and the command removes none of them. `pid` comes from the connection record and is absent when the daemon had not written one. It never starts a daemon.
- **`debt --delta` takes the cache writer lock:** `archctx debt --delta` opens the local cache only under its writer lock, for the base read and for the save. A concurrent run, or any other process that holds the cache store, makes it fail with `runtime-writer-owned`; retry it after the other run ends.
- **`ARCHCONTEXT_LOCAL_STORE_PATH` resolves to an absolute path** against the current directory once, where archctx reads it.

### Compatibility notes

Upgrade `archctx` and `archctx-contracts` together. The Node.js engine range (`>=22.22 <27`), `archcontext.runtime-rpc/v2`, the projection manifest and the local-cache SQLite schema are unchanged from `0.21.0`.

- **0.21.0 lock files are ignored.** `.cache.lock`, `.write.lock` and `daemon/archctxd.lock` prove nothing to 0.21.1, which neither reads nor removes them. Stop every `0.21.0` daemon before the upgrade (let it idle out, or end the process): a 0.21.0 daemon does not take the new OS locks, so 0.21.1 cannot see it as a writer. You may delete the old lock files once no 0.21.0 process runs.
- **The lock needs hard links and working file locks.** The lock database appears through `link(2)`. On a filesystem without hard links (FAT, exFAT, some SMB shares) the acquisition fails with `runtime-writer-lock-filesystem-unsupported`, including `EISDIR`, which Node 24 reports for `link()` on exFAT. A network filesystem whose file locks do not work (NFS without a lock daemon) gives no exclusion; keep the state directory on a local disk.
- **Real daemon commands only:** the `rpc-version-mismatch` message and its `upgradeCommand` fact now name `archctx daemon stop` (was `archctx daemon upgrade`, which does not exist). The product-version manifest names the daemon entrypoint `archctx` (was `archctx daemon start`). A consumer that matches the old `upgradeCommand` value must accept the new one.
- **Daemon connection record:** `archcontext.daemon-connection/v1` keeps its fields; the daemon no longer reads `ARCHCONTEXT_DAEMON_BOOT_TOKEN`.
- **Failure reasons:** new `runtime-writer-lock-unrecognized` (`AC_PRECONDITION_FAILED`, not retryable, fact `lockPath`), `runtime-writer-lock-filesystem-unsupported` (`AC_PRECONDITION_FAILED`, not retryable, fact `lockPath`), `daemon-stop-timeout` (`AC_RUNTIME_UNAVAILABLE`, retryable, optional fact `pid`) and `daemon-stop-unclean` (`AC_PRECONDITION_FAILED`, not retryable, facts `leftovers`, `leftoverCount` and optional `pid`). `runtime-writer-lock-stale-cleanup-failed` is removed: no lock is ever stale or cleaned up.
- **New capability flags:** `daemon-stop-v1` and `store-admission-v1`.
- **Downstream store checks:** callers that probe the local cache before launch (sidecar blacklists, writer-lock parsers, staged v2-schema copies, pid liveness checks) can rely on archctx instead once they require `store-admission-v1`.

### Known residuals

- A process that ignores the writer lock (for example, a restore tool or a copy) can put a `-wal` beside a store while no writer holds it. archctx replays it when the replayed store is still a v2 cache.
- `daemon stop` that does not receive the shutdown reply (another stop already started the drain, or the daemon is still starting) checks only the workspace stores of the state root.
- A store writer does not watch its lock path. If someone replaces a store's lock database while a writer holds it, a second writer can lock the new file. The daemon watches its own lock path and drains when it changes.

## Evidence and remaining gates

- [x] Version authorities synchronized to `0.21.1`. The practice catalog digest is `sha256:8d6c1869865135ac7a47925ae8a464a10d5a01ad4442a943255003bf121d6015`.
- [ ] Merge the release PR on green `verify`.
- [ ] Publish `archctx@0.21.1` and `archctx-contracts@0.21.1` interactively with npm web authentication.
- [ ] Create the `v0.21.1` tag and GitHub Release attaching `archctx-0.21.1.tgz`, `archctx-contracts-0.21.1.tgz`, and `SHA256SUMS`.

## Publication

Follow [the npm release runbook](../../docs/runbooks/npm-release.md) for the publication steps.

## Rollback

Before publication, run `git revert <squash-commit>` to restore the `0.21.0` version authorities. Once an upload is accepted, wait for registry visibility. Published versions are immutable, so a fix after publication needs a new version.
