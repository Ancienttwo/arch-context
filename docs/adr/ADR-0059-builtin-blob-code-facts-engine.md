---
schemaVersion: archcontext.adr/v1
id: adr.0059.builtin-blob-code-facts-engine
title: Built-In Content-Addressed Code Facts Engine with web-tree-sitter
decidedAt: 2026-12-05
appliesTo:
  - module.architecture-context.local-runtime
  - component.architecture-context.local-runtime.runtime-daemon
  - component.architecture-context.local-runtime.local-store-sqlite
  - component.architecture-context.local-runtime.runtime-state-paths
  - module.architecture-context.contracts
  - component.architecture-context.surfaces.cli
supersedes:
  - adr.0002.codegraph-required-code-facts-engine
  - adr.0058.codegraph-reads-in-process-read-only
---

# ADR-0059: Built-In Content-Addressed Code Facts Engine with web-tree-sitter

> **Supersedes**: ADR-0002 and ADR-0058 (both removed from `docs/adr/`), retiring `@colbymchenry/codegraph` as an external dependency.

## 1. Context

ArchContext originally adopted `@colbymchenry/codegraph` (ADR-0002) to avoid maintaining a general-purpose code intelligence index. Over production multi-agent operation (`repo-harness` seat worktrees, rolling projection writers, and batch PR impact checks), four structural mismatches between CodeGraph's storage model and ArchContext's workload have become acute:

1. **Per-worktree full-index duplication and WAL amplification.** CodeGraph stores a monolithic SQLite database (`<worktree>/.codegraph/codegraph.db`) containing every AST node, edge, source summary, and FTS5 posting list per checkout, allowing `codegraph.db-wal` to grow to 256 MiB–2 GiB during indexing (~64 MiB at rest). Even with shared-base seeding (#608), running `codegraph sync` inside a linked worktree mutates B-tree and FTS pages in place, breaking APFS `FICLONE` block sharing and consuming a full physical database copy per active seat worktree on non-CoW filesystems (such as Linux `ext4`).
2. **Snapshot and scratch-copy churn.** Refreshing the primary checkout writes a full `VACUUM INTO` `base-<uuid>.db` under `<git-common-dir>/archcontext/codegraph/<version>/` on every `HEAD` advance, and because `CodeGraph.openSync(root, { readOnly: true })` creates `-wal`/`-shm` sidecars and rewrites `.codegraph/.gitignore`, every read-only verification session (`openScratchReadOnlyCodeGraph`) clones `codegraph.db` into `$TMPDIR/archctx-verify-*` (#664 recorded 433 orphaned clones consuming 76 GiB on one host in three days before PID-based reaping).
3. **Platform-binary coupling and checkout-bound ref limits.** `@colbymchenry/codegraph` ships six OS/CPU platform bundles (~50 MiB each with an embedded Node runtime) and private internal modules (`extraction/index.js`, `file-limits.js`) pinned by contract tests. Moreover, `readRefImpactFacts` (#409) can resolve flow-step symbols for `--ref <commit>` only when every indexed file in the live worktree happens to match the target commit's Git tree blobs.
4. **Narrow actual fact surface.** Across the entire repository, `packages/core/*` has zero direct dependency on CodeGraph, and `packages/local-runtime/codegraph-adapter` consumes only five deterministic fact families:
   - Module `import` specifiers (`import-population.ts`; relative specifier resolution against `listGitVisibleFiles` is already implemented inside ArchContext).
   - File symbol declarations, line/column spans, export flags, `contains` nesting, and stateless single-file `extractFromSource(path, content)` (`selector-index.ts`, `ref-impact-facts.ts`).
   - Intra-file and cross-file static `calls` / `references` edges bounded by `CAPABILITY_DEPENDENCIES_CALL_EDGE_LIMIT`, plus `verifySymbolKillList` (`structural-facts.ts`).
   - Lexical symbol and task-context lookup (`findSymbols`, `buildTaskContext` in `sdk-provider.ts`), for which ArchContext already ships `@archcontext/local-runtime/search-tokenizer` (`@node-rs/jieba` + English normalization) and SQLite FTS5.
   - Bounded UTF-8 source scanning and SHA-256 freshness counting (`read-session.ts`).

ArchContext does not use CodeGraph's source-snippet storage, 17-framework HTTP route synthesis, background file watcher, or MCP server.

## 2. Decision

ArchContext will replace `@colbymchenry/codegraph` with a built-in, content-addressed code facts engine (`@archcontext/local-runtime/code-facts-engine`) backed by `web-tree-sitter` WASM grammars and a single repository-scoped SQLite store under the OS user-data directory ([ADR-0037](ADR-0037-runtime-state-placement.md)).

### 2.1 Zero Worktree Footprint and Storage Placement

1. **Zero files in worktrees or `.git`.** The built-in engine never creates `.codegraph/`, `.gitignore`, lock files, WAL/SHM sidecars, staging directories, or `$TMPDIR` database copies in any Git worktree or `<git-common-dir>`.
2. **One repository-scoped database under user data.** Per [ADR-0037](ADR-0037-runtime-state-placement.md), all extracted facts for a repository (across its primary checkout, every linked worktree, and historical commit refs) live in one shared SQLite database (`node:sqlite`, WAL mode):
   ```text
   <OS-user-data>/repositories/<storage-repository-id>/code-facts.sqlite
   ```
   where `<storage-repository-id>` is derived from the canonical Git common directory.
3. **Single-writer, zero-copy concurrent readers.** Writes (`sync`, `prepare`, lazy blob population) serialize through the `archctxd` single-writer boundary ([ADR-0005](ADR-0005-single-writer-runtime-daemon.md)) or the OS file lock on a repository-scoped `code-facts.sqlite.writer.lockdb` under the user-data partition when running daemonless. In-process readers open `code-facts.sqlite` directly via `new DatabaseSync(dbPath, { readOnly: true })` with zero file copying; WAL sidecars live lawfully in the mutable user-data partition rather than inside user checkouts.

### 2.2 Content-Addressed SQLite Schema (L1 Blob Store)

Single-file AST facts depend solely on `(blob_sha256, language, extractor_version)`. Across $W$ linked worktrees, unchanged files share one row set:

```sql
CREATE TABLE IF NOT EXISTS engine_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

-- Maps immutable Git blob OIDs (from `git ls-files --stage` / `git ls-tree`) to content SHA-256
-- so clean tracked files never need to be read from the worktree filesystem during freshness/sync.
CREATE TABLE IF NOT EXISTS git_oid_map (
  git_oid TEXT PRIMARY KEY,
  blob_sha256 TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  utf8_valid INTEGER NOT NULL CHECK (utf8_valid IN (0, 1))
) STRICT;

CREATE INDEX IF NOT EXISTS idx_git_oid_map_blob ON git_oid_map(blob_sha256);

-- One row per unique (content hash, language, extractor version).
CREATE TABLE IF NOT EXISTS blob_facts (
  blob_sha256 TEXT NOT NULL,
  language TEXT NOT NULL,
  extractor_version INTEGER NOT NULL,
  byte_length INTEGER NOT NULL,
  line_count INTEGER NOT NULL,
  oversize INTEGER NOT NULL CHECK (oversize IN (0, 1)),
  parse_errors INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (blob_sha256, language, extractor_version)
) STRICT;

-- Declarations within a blob; `decl_ord` is deterministic pre-order index (0..N-1).
-- `parent_decl_ord` encodes `contains` edges without string ID bloat.
CREATE TABLE IF NOT EXISTS blob_declarations (
  blob_sha256 TEXT NOT NULL,
  language TEXT NOT NULL,
  extractor_version INTEGER NOT NULL,
  decl_ord INTEGER NOT NULL,
  parent_decl_ord INTEGER,
  name TEXT NOT NULL,
  qualified_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  start_col INTEGER NOT NULL,
  end_col INTEGER NOT NULL,
  is_exported INTEGER NOT NULL CHECK (is_exported IN (0, 1)),
  PRIMARY KEY (blob_sha256, language, extractor_version, decl_ord),
  FOREIGN KEY (blob_sha256, language, extractor_version)
    REFERENCES blob_facts(blob_sha256, language, extractor_version) ON DELETE CASCADE
) STRICT;

CREATE INDEX IF NOT EXISTS idx_blob_decl_name
  ON blob_declarations(name, language, extractor_version);

-- Module-level and scoped import/re-export records within a blob.
CREATE TABLE IF NOT EXISTS blob_imports (
  blob_sha256 TEXT NOT NULL,
  language TEXT NOT NULL,
  extractor_version INTEGER NOT NULL,
  imp_ord INTEGER NOT NULL,
  specifier TEXT NOT NULL,
  imported_name TEXT,      -- NULL for side-effect or namespace import; '*' for wildcard re-export
  local_name TEXT,         -- Bound local identifier or exported alias
  is_reexport INTEGER NOT NULL CHECK (is_reexport IN (0, 1)),
  is_namespace INTEGER NOT NULL CHECK (is_namespace IN (0, 1)),
  is_type_only INTEGER NOT NULL CHECK (is_type_only IN (0, 1)),
  line INTEGER NOT NULL,
  PRIMARY KEY (blob_sha256, language, extractor_version, imp_ord),
  FOREIGN KEY (blob_sha256, language, extractor_version)
    REFERENCES blob_facts(blob_sha256, language, extractor_version) ON DELETE CASCADE
) STRICT;

-- Static call and symbol-reference sites within a blob, before cross-file path binding.
CREATE TABLE IF NOT EXISTS blob_occurrences (
  blob_sha256 TEXT NOT NULL,
  language TEXT NOT NULL,
  extractor_version INTEGER NOT NULL,
  occ_ord INTEGER NOT NULL,
  enclosing_decl_ord INTEGER, -- NULL for module top-level expressions
  callee_name TEXT NOT NULL,
  receiver_name TEXT,         -- Optional identifier before `.` / `::` (e.g. namespace or imported alias)
  kind TEXT NOT NULL CHECK (kind IN ('calls', 'references')),
  line INTEGER NOT NULL,
  col INTEGER NOT NULL,
  PRIMARY KEY (blob_sha256, language, extractor_version, occ_ord),
  FOREIGN KEY (blob_sha256, language, extractor_version)
    REFERENCES blob_facts(blob_sha256, language, extractor_version) ON DELETE CASCADE
) STRICT;

-- Tokenized lexical search index over unique declarations for `findSymbols` and `buildTaskContext`.
CREATE VIRTUAL TABLE IF NOT EXISTS blob_decl_fts USING fts5(
  blob_sha256 UNINDEXED,
  language UNINDEXED,
  extractor_version UNINDEXED,
  decl_ord UNINDEXED,
  name_tokens,
  qualified_tokens,
  tokenize = 'unicode61'
);
```

No raw source bodies are stored in SQLite, preserving ArchContext's privacy and minimal-retention invariants. Bounded LRU/mark-and-sweep maintenance prunes `blob_facts` rows whose `extractor_version` is superseded or whose `last_seen_at` exceeds the retention window (default 30 days) when database size exceeds 256 MiB.

## 3. Incremental Tree Overlay and Cross-File Binding Algorithm

### 3.1 Tree Manifest Construction (`O(files)` metadata)

Given either a **worktree root** or an immutable **Git ref (`--ref <commit-ish>`)**:

1. **Commit ref mode (`archctx impact`)**, which opens the store read-only and writes nothing:
   - Read `(path, mode, git_oid)` via `git ls-tree -r -z <tree-oid>`.
   - Look up `git_oid` in `git_oid_map`. For cache misses on supported-language blobs `<= 1 MiB` (`1048576` bytes), stream bodies in one batch via `readGitBlobs` (`git cat-file --batch`), validate strict UTF-8, compute `sha256(utf8Text)` (or deterministic `oversize:<byteLength>` stamp above 1 MiB), and parse them in memory.
2. **Worktree mode (`sync`, `verify`, `checkpoint`, `projection`)**:
   - Run `git ls-files --stage -z` and `GIT_OPTIONAL_LOCKS=0 git status --porcelain=v1 -z --untracked-files=all` (never mutating `.git/index`, preserving #547).
   - Clean staged entries reuse `git_oid_map` directly with **zero worktree file reads**.
   - Modified worktree files and non-ignored untracked files read bounded bytes from disk (`<= 1 MiB` UTF-8 text or `oversize:<size>` stamp) to produce `(path -> blob_sha256)`.
3. **Incremental L1 Extraction (worktree mode)**:
   - Query `blob_facts` for the distinct `(blob_sha256, language, EXTRACTION_VERSION)` keys of the tree manifest.
   - Parse only missing blobs with `web-tree-sitter` and commit `blob_facts`, `blob_declarations`, `blob_imports`, `blob_occurrences`, and `blob_decl_fts` in a single `BEGIN IMMEDIATE` transaction (updating `last_seen_at` on referenced blobs).
   - Compute deterministic `treeFactsDigest = digestJson(sorted([path, blob_sha256, language, EXTRACTION_VERSION]))`, replacing machine-dependent `indexedWorktreeDigest` / `lastIndexed` timestamps (#277).

### 3.2 Deterministic Cross-File Symbol and Edge Resolution (Fail-Closed)

Cross-file edges are materialized in memory over the active tree manifest `(path -> blob_sha256)` so two worktrees or refs never contaminate each other's resolved graph:

1. **Module Specifier Resolution (`imports`)**:
   Resolved strictly against the tree manifest's `visiblePaths` set (never probing untracked-and-ignored filesystem paths):
   - **TypeScript / JavaScript (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`)**:
     - Relative specifiers (`./`, `../`), including TypeScript ESM `.js`/`.mjs`/`.cjs` → `.ts`/`.tsx`/`.mts`/`.cts` extension mapping and `/index.*` directory resolution.
     - Repository-internal workspace package specifiers (e.g. `@archcontext/contracts`, `@archcontext/local-runtime/codegraph-adapter`) resolved strictly from tracked workspace `package.json` `name` and `exports` maps within the same repository.
     - Explicit re-exports (`export { a as b } from "./x"`) and cycle-guarded wildcard re-exports (`export * from "./y"`, max hop depth `8`). If two wildcard chains expose the same symbol name, resolution yields `ambiguous` (`unresolved`), never a guess.
   - **Python (`.py`)**: relative imports (`from .pkg import sym`, leading-dot level count) and repository-root / `src/*` dotted module paths (`pkg/mod.py` or `pkg/__init__.py`).
   - **Go (`.go`)**: `go.mod` `module` path prefix mapped to repository-relative package directories; non-`_test.go` files in the same directory share package-level declarations.
   - **Rust (`.rs`)**: `Cargo.toml` crate roots (`src/lib.rs`, `src/main.rs`) plus explicit `mod foo;` file tree (`foo.rs` / `foo/mod.rs`) and `use crate::...` / `super::...` / `self::...` paths.
2. **Call and Reference Binding (`structural-facts`, `selector-index`)**:
   For each occurrence `(enclosing_decl_ord, callee_name, receiver_name, kind)` in `path`:
   - **Intra-file (`intraFileEdges`)**: if `receiver_name` is null (or `this`/`self`/`cls` enclosing class) and `callee_name` matches a unique top-level declaration in `path`, emit an intra-file edge from the root enclosing declaration to that target.
   - **Cross-file (`calls` / `references`)**:
     - Direct imported binding: `receiver_name IS NULL` and `callee_name` matches `local_name` of a resolved `blob_imports` row → follow export/re-export chain to the unique target `(toPath, toDecl)`.
     - Namespace / module receiver: `receiver_name` matches an `is_namespace = 1` import's `local_name`, and `callee_name` matches an exported declaration of the target module.
   - **Fail-closed refusal**: dynamic property dispatch, unresolved bare third-party packages, syntax-error blobs (`parse_errors > 0`), oversize files (`oversize = 1`), and multi-candidate collisions produce **no** fabricated edge (`unresolved` / `unknown`), honoring `CAPABILITY_DEPENDENCIES_CALL_EDGE_LIMIT`.

## 4. `web-tree-sitter` Multi-Language Extraction Contract

### 4.1 Runtime and Grammar Bundle

- **Baseline Runtime**: `web-tree-sitter` (WASM), compatible with both Node (`>=22.22 <27`) and Bun (`1.4.x`) with identical parse trees across macOS, Linux, and Windows and zero end-user Rust/Bun toolchain requirements.
- **Bundled Grammars (v1)**:
  - `tree-sitter-typescript.wasm` (`.ts`, `.mts`, `.cts`)
  - `tree-sitter-tsx.wasm` (`.tsx`)
  - `tree-sitter-javascript.wasm` (`.js`, `.jsx`, `.mjs`, `.cjs`)
  - `tree-sitter-python.wasm` (`.py`, `.pyi`)
  - `tree-sitter-go.wasm` (`.go`)
  - `tree-sitter-rust.wasm` (`.rs`)
- **Pinned Integrity**: `productVersionManifest()` records `EXTRACTION_VERSION` and the SHA-256 of every bundled `.wasm` grammar. Any grammar or query change increments `EXTRACTION_VERSION`, automatically invalidating stale `blob_facts` keys without manual re-init.
- **Stateless `extractFromSource(path, content)`**: `docs anchors` and edit-time checks parse `content` directly in memory through the cached `Parser` instance without opening SQLite.

### 4.2 Language Capture Rules

| Language Family | Canonical Declaration Kinds | `qualifiedName` Rule | `isExported` Rule | Import & Call Captures |
| --- | --- | --- | --- | --- |
| **TS / TSX / JS** | `function`, `class`, `method`, `interface`, `type_alias`, `enum`, `namespace`, `variable` | `Parent.member` via lexical `class` / `namespace` chain; top-level uses `name` | `export` statement wrapper, `export default`, or `export` member in exported `namespace` | `import_statement`, `export_statement` (`source`), dynamic `import("lit")`; `call_expression`, `new_expression`, type `type_identifier` refs |
| **Python** | `function`, `class`, `method`, `variable` | `ClassName.method` / nested `outer.inner` | Top-level name not starting with `_` (or listed in literal `__all__` when present) | `import_statement`, `import_from_statement`; `call` (`identifier` and `attribute` `obj.fn`) |
| **Go** | `function`, `method`, `struct`, `interface`, `type_alias`, `constant`, `variable` | Receiver `TypeName.Method` for `method_declaration`; top-level uses `name` | ASCII uppercase leading rune (`/^[A-Z]/`) at package scope | `import_spec` string literal; `call_expression` (`identifier` and `selector_expression` `pkg.Fn`) |
| **Rust** | `function`, `method`, `struct`, `enum`, `trait`, `impl`, `type_alias`, `module`, `constant` | `Type::method` inside `impl` / `trait` / inline `mod`; top-level uses `name` | `visibility_modifier` (`pub`, `pub(crate)`, `pub(super)`) | `use_declaration`, `mod_item`; `call_expression` (`identifier`, `scoped_identifier` `path::fn`) |

Line numbers are 1-based inclusive (`row + 1`); columns are 0-based UTF-16/byte offsets normalized deterministically per grammar. Wrapper/non-declaration kinds (`file`, `import`, `export`, `parameter`) remain excluded from `selector-index` and `verifySymbolKillList` declaration sets, preserving exact behavioral parity with existing contract fixtures.

### 4.3 Amendment (2027-01): Optional Platform-Scoped Native Rust Kernel Pilot (`native/archctx-kernel`)

To cut cold-index latency and peak RSS under bounded memory budgets (<200 MB peak footprint on multi-hundred-file repositories) without splitting the public SDK, SQLite schema, or extraction semantics, ArchContext permits an optional platform-scoped native Rust kernel (`native/archctx-kernel`, ABI `archctx-kernel-v2`) loaded lazily through the existing `koffi` dependency:

1. **Single Contract and Byte-for-Byte Parity**: The native kernel executes the exact same `EXTRACTION_VERSION = 5` L1 extraction rules (including byte-array UTF-8 BOM stripping vs string preservation, UTF-16 column coordinates, Unicode general-category FTS tokenization, and canonical blob identity verification), the exact same SQLite schema (`CODE_FACTS_STORE_SCHEMA_VERSION = 100`), and the exact same §3.2 L2 resolution semantics (exact declaration ID resolution and UTF-16 code-unit ordering) as the WASM/TS engine. Any behavioral divergence is a defect (or requires bumping `EXTRACTION_VERSION` for both engines together); steady-state dual authorities or divergent caches are forbidden.
2. **Platform-Scoped Artifact, Package Isolation, and Verified WASM Fallback**: Packaged npm artifacts place each prebuilt dynamic library under `native/<platform>-<arch>/<lib>` (beginning with the `darwin-arm64` pilot: `native/darwin-arm64/libarchctx_kernel.dylib`, built via a fresh locked `aarch64-apple-darwin` release build with Mach-O arm64, ABI, source commit SHA, and SHA-256 verification). Installed `archctx` packages load only their package-owned `native/<platform>-<arch>/<lib>` artifact (never scanning ancestor source-build directories; an explicit `ARCHCONTEXT_NATIVE_KERNEL_PATH` user override is resolved separately). Hosts without a matching `<platform>-<arch>` library automatically run the verified `web-tree-sitter` WASM engine without requiring Rust or Bun. Engine identity, load source, ABI version, and any load/integrity error are explicitly reported via `inspectNativeKernelStatus()` and `archctx doctor` (`runtime.codeFactsExtractor`), and selectable via `ARCHCONTEXT_EXTRACTOR_ENGINE=auto|native|wasm` (`native` fails closed when unavailable or incompatible).
3. **Single-`libsqlite3` WAL Safety & Streaming L2 Reads**: Because `node:sqlite` and bundled `rusqlite` are distinct `libsqlite3` instances, `CodeFactsBlobStore.withSuspendedConnection` closes the `node:sqlite` handle while keeping the OS writer lock held during chunked native SQLite writes, preventing concurrent WAL descriptor sharing in the same process. Read-only L2 queries (`structural_facts`, `selector_evidence`, `callees`) stream `blob_occurrences` one file at a time in native memory rather than hydrating full-repository occurrences into V8 heap, while import-only and declaration-only TS paths use selective SQLite reads (`readBlobImportsOnly`, `readBlobDeclarationsOnly`).

## 5. Rollout Slices and Interim Containment

### Slice S0 — Immediate Disk-Space Containment (Shipped with This ADR)

While Slices S1–S5 are implemented, `packages/local-runtime/codegraph-adapter/src/index-base.ts` stops unbounded disk accumulation under the existing CodeGraph adapter without weakening provenance safety:

1. **Snapshot provenance & auto-GC**: `refreshCodeGraphBase` records `records/<snapshot>@<creationIdentity>` before publishing `current.json`, prunes superseded `records/current.json@*` records after atomic rename, and automatically unlinks unreferenced `base-<uuid>.db` snapshots older than `SNAPSHOT_REPORT_AGE_MS` (10 minutes) whose creation identity matches their provenance record (unproven foreign or backup-restored files remain untouched and reported as `unreferenced-snapshot`).
2. **Killed-seed worktree staging auto-GC**: `seedCodeGraphIndexFromBase` records `records/<stagingName>@<folderIdentity>` when creating `.codegraph-seed-<pid>-<uuid>/` and removes that record on clean exit. When a prior seed was terminated (`SIGKILL`/`SIGTERM`) and neither the owner PID nor `codegraph.lock` is live, the next seed/sync sweep automatically reaps the folder **iff** its directory identity matches its provenance record and it holds only regular user-owned `STAGING_ENTRIES` files.

### Slices S1–S5 — Engine Implementation and CodeGraph Retirement

1. **Slice S1 (Contracts & SQLite Store)**: Extend `CodeFactsSnapshot.provider`, `PracticeEvidenceBindingProvenance`, `DoctorCodeFactsBodySchema`, and `.archcontext/manifest.yaml` `codeFacts.provider` to accept `"builtin"` alongside `"codegraph"`. Create `packages/local-runtime/code-facts-engine` with the §2.2 SQLite schema under the ADR-0037 state partition.
2. **Slice S2 (`web-tree-sitter` Extractor & Stateless Reader)**: Vendor pinned `web-tree-sitter` + the 6 `.wasm` grammars; implement §4 extraction queries, `extractFromSource`, and `blob_facts` population with parity tests across TS/TSX/JS, Python, Go, and Rust fixtures.
3. **Slice S3 (Overlay Manifest, Imports, Selectors & Ref-Impact)**: Implement `git_oid_map`, worktree/ref tree manifests, §3.2 module resolution (`import-population`), `selector-index`, and checkout-free `readRefImpactFacts` (#409).
4. **Slice S4 (Structural Facts, Lexical Context & Default Switch)**: Implement `readRepositoryStructuralFacts`, `verifySymbolKillList`, FTS5 `findSymbols` / `buildTaskContext`, and `doctor` diagnostics; switch default `codeFacts.provider` to `"builtin"`.
5. **Slice S5 (Retire `@colbymchenry/codegraph`)**: Remove `@colbymchenry/codegraph` from `package.json` and `bun.lock`, delete `packages/local-runtime/codegraph-adapter` CLI/base-seed/scratch shims and `"codegraph-telemetry"` egress channel, and retire ADR-0002 and ADR-0058 from `docs/adr/`.

## 6. Consequences

- **Worktree disk usage drops to 0 bytes** from S4 onward; S0 immediately stops accumulation of historical `base-*.db` snapshots and killed `.codegraph-seed-*` worktree folders.
- **Deterministic cross-machine digests**: `treeFactsDigest` depends only on tracked/visible paths, content SHA-256, and `EXTRACTION_VERSION`—never on checkout path, `lastIndexed` wall-clock timestamps, or OS platform binary digests (#277).
- **Checkout-free historical `archctx impact`**: Any two Git refs in the object database resolve flow-step symbol ranges directly through `git_oid_map` + `blob_facts`.
- **Bounded scope**: Language coverage narrows from CodeGraph's 20+ languages to the 6 core grammars in v1 (TS, TSX, JS, Python, Go, Rust); unsupported extensions fail closed (`supportsPath(path) === false` → `unknown` coverage) until additional `.wasm` grammars are added.
