# archctx / archctx-contracts 0.24.0 preparation

The previous `v0.23.2` tag resolves to `7307aebd7e7a5656569262696c4c271bfbc21963`; both npm packages for that version are published and immutable. This minor release includes #761 (`a25dd666ff39c8edc8bad39977629c61fb12e9ff`) and #768 (`59a11feef41a291be8f5cf9b85ff3b74584e3227`).

## Release notes

- Add the optional `darwin-arm64` native Rust code-facts kernel pilot (`native/archctx-kernel`, ABI `archctx-kernel-v2`, bundled under `native/darwin-arm64/libarchctx_kernel.dylib`) loaded lazily via existing `koffi`, with automatic verified `@vscode/tree-sitter-wasm` fallback on Linux, Windows, and `darwin-x64` without requiring Rust or Bun on user machines (ADR-0059 §4.3).
- Preserve a single extraction and storage contract (`EXTRACTION_VERSION = 5`, SQLite schema `100`): byte-for-byte parity verified across all 6 languages (`ts`, `tsx`, `js`, `py`, `go`, `rs`), UTF-8 BOM handling, shared Git OID multi-language backfill, literal `oversize:<byteLength>` stamps, Unicode General Category FTS tokenization, `#` filenames, and UTF-16 code-unit L2 ordering.
- Isolate installed package loading strictly to package-owned `native/<platform>-<arch>/<lib>` artifacts, surface explicit extractor identity and integrity diagnostics in `archctx doctor` (`runtime.codeFactsExtractor`), and add source-bound locked `darwin-arm64` pilot build receipts and preflight verification in `scripts/fg6-npm-release-dry-run.ts` and `scripts/publish-archctx.mjs`.
- Add selective SQLite readers (`readBlobImportsOnly`, `readBlobDeclarationsOnly`), streaming native L2 queries (`structural_facts`, `selector_evidence`, `callees`), and remove eager read-only WASM preloading, cutting peak memory footprint from 330–455 MB to 95–196 MB under `--max-old-space-size=96` on multi-hundred-file repositories.
- Share canonical stateless sync reads and public package staging (#761).

## Compatibility

Upgrade `archctx` and `archctx-contracts` together to 0.24.0. No SQLite schema migration, cache invalidation, or model data migration is required (`EXTRACTION_VERSION = 5`, schema `100` unchanged). Non-`darwin-arm64` platforms automatically execute the verified WASM engine on the identical contract. The SDK workspace is not independently published.

## Verification and publication

- [x] Synchronize version authorities and regenerate the practice catalog digest `sha256:2a2af20b4713325494d3fcbfeb9fcaa6a1d5fa9e8bfcf3593ddec1e8f99e09d0`.
- [ ] Hosted Verify passes for the version candidate before its owner-approved merge.
- [ ] Owner approves the exact release merge SHA and full `workflow_dispatch` Verify passes for that SHA.
- [ ] Build and preflight both npm packages from that immutable commit on `darwin-arm64` (verifying `native/darwin-arm64/libarchctx_kernel.dylib` Mach-O arm64, ABI `archctx-kernel-v2`, and SHA-256); publish only after explicit owner authorization in an interactive terminal and compare the registry readback.
- [ ] Smoke-test the installed packages, tag that verified merge commit, and attach the two release tarballs and `SHA256SUMS` to the GitHub Release.

Follow the [npm release runbook](../../docs/runbooks/npm-release.md). Never overwrite a published version or move an existing version tag. The local preparation candidate is not a release commit.
