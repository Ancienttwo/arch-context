# Code facts readiness

`archctx doctor --json` reads the loaded CodeGraph bundle version and the index through
an in-process read-only session ([ADR-0058](../adr/ADR-0058-codegraph-reads-in-process-read-only.md)).
It does not start a CodeGraph process, sync or rebuild the index. The same pinned
package supplies the SDK reader and the CLI used for index builds.

`complete`, `prepare` and `projection run` check compatibility before CodeGraph sync.
The `CodeFactsPort.prepareSync` hook checks them before a runtime session is stored,
even when prepare requests no symbols. It first seeds a missing index from the
repository's base index (see below).
Pending source changes alone may use the existing one incremental sync.
The index must remain compatible after that sync. Projection reads also require fresh
code facts and check freshness again after reading; changes during the read fail closed.
There is no automatic retry. Each operation opens and closes its own read-only session;
there is no cached index snapshot.
`projection run` reads compatibility and code facts through these sessions.
An absent index keeps its existing `AC_CODE_FACTS_UNAVAILABLE` contract.
CLI and MCP `checkpoint` check a present index before they read debt.
Pending edits do not block stateless or practice checkpoints.
Without an index, checkpoint keeps its partial ownership and anchor report.
It still lists the checks deferred to complete.

## Reading facts while an index build runs

`codegraph init`, `index` and `sync` hold `.codegraph/codegraph.lock` (the writer's PID) for
the whole build. Readiness does not open the index while that lock names a live process.
Once the lock is released, the session opens it read-only, without migrations, repair
or WAL maintenance. The permitted provider side effects are SQLite WAL/SHM sidecar
creation and rewriting `.codegraph/.gitignore` to its default when the file is missing or
unreadable, or holds a stale CodeGraph-generated default; a user-authored file is left
untouched (ADR-0058 Decision 4).

While a build holds the lock, `doctor` reports `not-ready` with the `index-incomplete` issue and
`null` index fields (`indexState`, `pendingRefs`, `pendingChanges`, `reindexRecommended`), because a
mid-build reading is a guess. The loaded bundle manifest still supplies the provider version
without opening the database or spawning a version command. Wait for the build to finish,
then inspect again. A stale lock (its PID is gone) or a malformed lock does not suppress
the read-only inspection.

## Seeding a linked worktree from the base index

A fresh linked worktree (`git worktree add`) has no `.codegraph/codegraph.db`. The commands that
run `codegraph sync` themselves first try to seed it from the repository's base index: `archctx
sync`, `prepare`, `complete`, every projection command that builds a projection snapshot
(`projection check`, `plan`, `run`, `apply`, `freshness`, `snapshot`, `readback`, `adopt` and
`docs apply`), and `flows check` without `--no-sync`. Read-only commands (`doctor`, `checkpoint`,
`flows check --no-sync`, `refactor-scan`, `architecture-debt`) never seed.

The seed syncs a private copy in `<root>/.codegraph-seed-<pid>-<uuid>/` (it ignores itself, and
CodeGraph skips it), checks that the result is complete and fresh by full content hash, and only
then hard-links `codegraph.db` into `.codegraph/`. It never touches an existing database. It declines,
and the command answers `index-missing` as without a seed, when:

- the platform is Windows, `CODEGRAPH_DIR` is set, a CodeGraph binary is named, or the packaged
  CodeGraph is not the pinned version;
- `.codegraph/` holds anything but an ignore file CodeGraph keeps (an old `-wal`, `-shm` or journal,
  `codegraph.lock`, `daemon.pid`, a link), or its database paths are not ignored or are tracked;
- the staged sync fails or exceeds its deadline, or the staged index is not fresh, for example after
  a same-size edit that kept its mtime.

A retry starts again from the base; no partial seed is reused. If a seed is killed (`SIGKILL` or
timeout) before cleanup, the next seed/sync sweep automatically reaps `.codegraph-seed-*` folders
whose owner PID and `codegraph.lock` are no longer live, provided the folder's creation identity
matches its `records/` marker and it holds only regular user-owned CodeGraph staging files. Any
unproven or modified `.codegraph-seed-*` folder stays and is listed in `codeGraphKept` for hand
cleanup.

The base lives in `<git-common-dir>/archcontext/codegraph/<CodeGraph version>/`:

- `current.json` names the published snapshot and the `HEAD` it was taken at.
- `base-<uuid>.db` files are snapshots. A published one is never rewritten.
- `refresh.lock` serializes refreshers.
- `records/` holds creation-identity markers (`<name>@<identity>`) for `current.json`, published
  `base-<uuid>.db` snapshots, and active `.codegraph-seed-*` folders. Superseded
  `current.json@<identity>` markers are pruned after rename; archctx replaces `current.json` only
  when its creation identity (device, inode, birth time) has a record, so a restored or re-created
  `current.json` stays in place.

Only the primary checkout publishes, after its own successful sync, when there is no base or it
names another `HEAD`. `archctx sync` in the primary checkout is the explicit command that creates or
refreshes it, and its result reports `codeGraphBase`: `published`, `current`, `skipped-busy`,
`skipped-moved`, `skipped-unborn`, `skipped-unverifiable` (the SDK resolves another database than
`.codegraph/codegraph.db`), `skipped-unproven` (`current.json` without a record, or a stale
`refresh.lock`; delete it by hand to let a refresh publish), `not-primary` or `failed`. A refresh
never fails the sync. `codeGraphKept` lists each path archctx left for hand cleanup, with its kind
(`abandoned-staging`, `staging-not-removed`, `unreferenced-snapshot`, `snapshot-not-removed`,
`stale-refresh-lock`, `refresh-lock-not-removed`, `unproven-pointer`, `pointer-temp-not-removed`)
and a cleanup hint. Stale refresh locks and old unreferenced snapshots are also reported when the
base is already `current`.

The snapshot is `VACUUM INTO` on a read-only handle (the ADR-0058 exception). It is published only
when no provider build ran during it and neither the index revision nor `HEAD` moved; otherwise it
is discarded. Unreferenced snapshots whose creation identity matches a `records/` marker are reaped
automatically along with their marker ten minutes after being superseded
([ADR-0059](../adr/ADR-0059-builtin-blob-code-facts-engine.md) Slice S0); unproven snapshots stay
untouched and are listed in `codeGraphKept` for hand cleanup. Snapshots and seed folders created
before S0 have no `records/` marker and are never auto-reaped; delete them once by hand after
upgrading.

With no base published, a sync-owning command keeps the `index-missing` answer, whose message names
`archctx sync` in the primary checkout. While the first base is still being written, it returns
`AC_CODE_FACTS_UNAVAILABLE` with reason `index-base-building`, retryable. The staged sync keeps the
command's sync deadline (30 seconds by default); a worktree too far from the base commit for that
deadline gets no seed and needs `codegraph init`.

## Public failure contract

An index with a version, project-path, index-state or extraction issue returns:

- Code: `AC_CODE_FACTS_NOT_READY`.
- Reason: `code-facts-not-ready`.
- Severity: `error`.
- Retryable: `false`.
- Details: `issues`, with the same code/message pairs as `doctor.codeFacts.issues`.

Each issue has exactly `code` and `message`.
The registered messages are fixed. They contain no paths or raw process output.
The details allow at most 32 issues and retain the public 8192-byte budget.
Invalid diagnostics are refused through the existing failure-metadata boundary.

| Action | Operator step |
| --- | --- |
| `rebuild-code-facts` | Run `archctx sync` in the primary checkout, or `archctx index seed` in a linked worktree, to rebuild the builtin code facts store. |
| `sync-code-facts` | Run `archctx sync` so the builtin code facts store attests to the current source population. |

No command retries or rebuilds an incompatible index automatically.
Repair an incompatible binary before following a reindex recommendation.
Doctor sets `reindexRecommended: true` for version, extraction, project-path or
index-state issues. Pending source changes alone remain visible as freshness issues.
They do not block a pre-sync compatibility check. A live build or an index revision
that changes during the read is retryable, unless the loaded provider also has the wrong
version; its index fields remain unknown.

The existing `AC_CODE_FACTS_UNAVAILABLE` code still covers a missing index when
code facts are required. Failure to load the provider uses the same code with reason
`code-facts-unavailable`; failure to open or read the index uses `index-open-failed`.
The doctor's internal readiness diagnostic for a provider load failure is
`codegraph-unavailable`; consumers of CLI/MCP failure envelopes match the public reason above.
Both use action `inspect-diagnostics` and `retryable: false`. Raw provider errors are
not copied into the public response.

`AC_UNCLASSIFIED_FAILURE` keeps its code, reason, action, and details shape.
Its message now names `archctx doctor --json` as the inspection command.
