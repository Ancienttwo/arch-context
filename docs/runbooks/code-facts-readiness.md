# Code facts readiness

`archctx doctor --json` inspects the built-in content-addressed code facts store
([ADR-0059](../adr/ADR-0059-builtin-blob-code-facts-engine.md)) through a strictly read-only
in-process SQLite open (`node:sqlite`, `readOnly: true`). It never spawns an external indexer
process, syncs or rebuilds the store, or writes any file into the repository worktree.

The built-in engine extracts AST facts with bundled `web-tree-sitter` WASM grammars (TypeScript,
TSX, JavaScript, Python, Go, and Rust) and stores them in one repository-scoped SQLite database
under the OS user-data directory ([ADR-0037](../adr/ADR-0037-runtime-state-placement.md)):

```text
<OS-user-data>/repositories/<storage-repository-id>/code-facts.sqlite
```

where `<storage-repository-id>` is derived from the canonical Git common directory. No
`.codegraph/`, `.gitignore`, lock, WAL/SHM sidecar, or scratch copy is created inside any worktree
or inside `.git`.

`complete`, `prepare`, and `projection run` check store compatibility before syncing.
`CodeFactsPort.prepareSync` validates compatibility before a runtime session is stored, even when
`prepare` requests no symbols. Pending source changes alone may use incremental sync, which parses
only newly introduced or modified blobs and leaves unchanged blobs untouched. Projection reads also
require fresh code facts and check freshness again after reading; changes during the read fail
closed with no automatic retry. Each operation opens and closes its own read-only handle rather
than holding a cached snapshot across requests. An absent store keeps its existing
`AC_CODE_FACTS_UNAVAILABLE` contract.

CLI and MCP `checkpoint` check a present store read-only before reading debt. Pending edits do not
block stateless or practice checkpoints. Without a store, `checkpoint` keeps its partial ownership
and anchor report and lists the checks deferred to `complete`.

## Reading facts while a sync runs

Sync-owning commands (`archctx sync`, `archctx index seed`, `prepare`, `complete`, projection build
commands, and `flows check` without `--no-sync`) serialize writes through the `archctxd`
single-writer boundary or the OS lock on the repository-scoped `code-facts.sqlite.writer.lockdb`
file in the user-data partition, and commit extracted blobs in a single transaction.

Read-only commands (`archctx doctor --json`, `checkpoint`, `debt`, `constraints check`,
`flows check --no-sync`, `state-machines check`, `refactor scan`, and `impact`) open
`code-facts.sqlite` read-only and never create or mutate the database. If the store reports
`index_state = indexing` or `pending_refs > 0`, `doctor` reports `not-ready` with the
`index-incomplete` issue and sets `reindexRecommended: true`. Wait for the writer to finish or
re-run `archctx sync`, then inspect again.

## Populating the store in primary and linked worktrees

Because `code-facts.sqlite` is keyed by the canonical Git common directory and content-addressed by
`(blob_sha256, language, extractor_version)`, the primary checkout and every linked worktree
(`git worktree add`) share the same blob table with zero worktree disk footprint:

- Run `archctx sync` or `archctx index seed` in the primary checkout to populate or refresh
  `code-facts.sqlite` for the current worktree.
- Run `archctx index seed` (or `archctx sync`) in a linked worktree to verify or incrementally
  extract only blobs not already present in the shared store. When all current worktree blobs are
  already indexed, `archctx index seed --json` returns `mode: "already-present"` without rewriting
  the store.
- Read-only commands (`doctor`, `checkpoint`, `debt`, `constraints check`, `flows check --no-sync`,
  `state-machines check`, `refactor scan`, `impact`) never populate or mutate the store.

Retired CodeGraph configuration (`ARCHCONTEXT_CODE_FACTS_PROVIDER=codegraph` or
`codeFacts.provider: codegraph` in `.archcontext/manifest.yaml`) is ignored and surfaced as a
warning by `archctx doctor`. Remove the retired setting and run `archctx index seed` or
`archctx sync`.

## Public failure contract

A store with a version, extraction-version, or index-state issue returns:

- Code: `AC_CODE_FACTS_NOT_READY`.
- Reason: `code-facts-not-ready`.
- Severity: `error`.
- Retryable: `false`.
- Details: `issues`, with the same code/message pairs as `doctor.codeFacts.issues`.

Each issue has exactly `code` and `message`. The registered messages are fixed and contain no paths
or raw process output. The details allow at most 32 issues and retain the public 8192-byte budget.
Invalid diagnostics are refused through the existing failure-metadata boundary.

| Action | Operator step |
| --- | --- |
| `rebuild-code-facts` | Run `archctx sync` in the primary checkout, or `archctx index seed` in a linked worktree, to rebuild the builtin code facts store. |
| `sync-code-facts` | Run `archctx sync` so the builtin code facts store attests to the current source population. |

No command retries or rebuilds an incompatible store automatically. `doctor` sets
`reindexRecommended: true` for version, extraction-version, or index-state issues. Pending source
changes alone remain visible as freshness issues and do not block a pre-sync compatibility check.
`doctor.codeFacts` (`archcontext.repository-code-facts/v2`) reports `provider: "builtin"` and
`codeFactsVersion: "builtin-v5"`.

Before upgrading from `builtin-v4` or earlier, finish pending projection applies with the old CLI. The
projection receipt schemas pin the engine version. Upgrade `archctx` and `archctx-contracts`
together, then run `archctx index seed --json`. Extraction version 5 rebuilds the Unicode
identifier tokens for unchanged files in the existing store.
Run `archctx flows check --json` to verify selector evidence. A call through an unresolved
`this` field can report `evidence-truncated` when the method name matches a selector but the
receiver cannot identify a target. Only a resolved call can prove the selector.

`AC_CODE_FACTS_UNAVAILABLE` covers a missing or unreadable store when code facts are required:

- `index-missing`: no `code-facts.sqlite` store exists yet; run `archctx sync` or
  `archctx index seed`.
- `index-open-failed`: the store path exists but could not be opened and read read-only; action is
  `inspect-diagnostics` (`retryable: false`).
- `code-facts-read-not-ready`: the store does not attest to the current source population; action
  is `sync-code-facts` (`retryable: false`).
- `code-facts-unavailable`: the code facts provider could not be loaded (`doctor` reports
  `reasonCode: "code-facts-unavailable"`); action is `inspect-diagnostics` (`retryable: false`).

Raw internal errors are not copied into the public response. `AC_UNCLASSIFIED_FAILURE` keeps its
code, reason, action, and details shape, naming `archctx doctor --json` as the inspection command.
