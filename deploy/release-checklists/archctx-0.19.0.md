# archctx / archctx-contracts 0.19.0 preparation

The release covers the commits after `v0.18.6` (`87af2b7`) through `0f38c06` on `main`.
The minor bump replaces `@colbymchenry/codegraph` with the built-in code facts engine from [ADR-0059](../../docs/adr/ADR-0059-builtin-blob-code-facts-engine.md) and changes the product version manifest contract. It also ships fixes for #659 to #663.

## Release notes

archctx 0.19.0 no longer depends on CodeGraph. Code facts come from a built-in engine that parses Git blobs with `web-tree-sitter` WASM grammars and stores them in one SQLite store per repository, outside every worktree.

- **Built-in code facts engine (ADR-0059):** declarations, imports, re-exports and call/reference occurrences are extracted with `@vscode/tree-sitter-wasm` 0.3.1 (SHA-256-verified grammars for TypeScript, TSX, JavaScript, Python, Go and Rust) and stored content-addressed in `code-facts.sqlite`. The primary checkout and its linked worktrees share the store and write no files inside a worktree. Every code-facts producer (`doctor`, `index seed`, `deps`, `docs anchors`, `flows check`, `scan`, `refactor`, `constraints check`, `projection`, `verify`, `prepare`, `complete`, `context`) uses the `builtin` provider, and `archctx init` writes `codeFacts.provider: "builtin"`. The CodeGraph CLI, base seed and scratch-copy code is removed. [PR #666](https://github.com/Ancienttwo/arch-context/pull/666) [PR #667](https://github.com/Ancienttwo/arch-context/pull/667) [PR #668](https://github.com/Ancienttwo/arch-context/pull/668) [PR #672](https://github.com/Ancienttwo/arch-context/pull/672) [PR #673](https://github.com/Ancienttwo/arch-context/pull/673) [PR #675](https://github.com/Ancienttwo/arch-context/pull/675)
- **No stale evidence after HEAD moves:** a long-lived code facts adapter re-reads the worktree on every `ensureReady`. It reuses its cached snapshot only while the tree facts and HEAD are unchanged. If the store lacks the new blobs, it reports `AC_CODE_FACTS_NOT_READY` and asks for a sync. Before this fix it returned the previous commit's SHA and line ranges as observed evidence. [PR #680](https://github.com/Ancienttwo/arch-context/pull/680)
- **Checkout-free ref impact:** `archctx impact` reads `--base` and `--head` symbols straight from Git objects, so the worktree no longer has to match the compared commits. [#409](https://github.com/Ancienttwo/arch-context/issues/409) [PR #672](https://github.com/Ancienttwo/arch-context/pull/672)
- **Product version manifest v2:** `runtime.codeGraph` (CodeGraph 1.6.4) is replaced by `runtime.codeFacts` (`provider: "builtin"`, `extractionVersion`, grammar package and version). Doctor drops its `codeGraph` pin and `hardening.codeGraphVersion`. The failure actions `codegraph-index` and `codegraph-sync` are now `rebuild-code-facts` and `sync-code-facts`. [#676](https://github.com/Ancienttwo/arch-context/issues/676) [PR #678](https://github.com/Ancienttwo/arch-context/pull/678)
- **Refactor radar V2 scan cap:** non-V2 observations are filtered out before ranking, so they no longer use up the 25-recommendation cap. `archctx scan --json` reports `limits` and `suppressed`, and `archctx decide` accepts every reported recommendation ID. [#659](https://github.com/Ancienttwo/arch-context/issues/659) [PR #670](https://github.com/Ancienttwo/arch-context/pull/670)
- **Workspace and Markdown parsing:** `projection run` accepts the object form `workspaces: { packages: [...] }` and reports `workspace-manifest-invalid` for a malformed one. An unmatched backtick run is read as literal text instead of throwing. [#662](https://github.com/Ancienttwo/arch-context/issues/662) [#663](https://github.com/Ancienttwo/arch-context/issues/663) [PR #669](https://github.com/Ancienttwo/arch-context/pull/669)
- **Writer locks and directory modes:** stale writer-lock cleanup is bounded and fails with `AC_PRECONDITION_FAILED` (`runtime-writer-lock-stale-cleanup-failed`) instead of spinning. archctx sets mode `0700` only on directories it creates. Code facts search ranks and filters in SQL before `LIMIT`. [#660](https://github.com/Ancienttwo/arch-context/issues/660) [#661](https://github.com/Ancienttwo/arch-context/issues/661) [PR #674](https://github.com/Ancienttwo/arch-context/pull/674)

### Compatibility notes

Upgrade `archctx` and `archctx-contracts` together. The Node.js engine range (`>=22.22 <27`), the runtime RPC schema (`archcontext.runtime-rpc/v2`) and the local-cache SQLite migrations are unchanged from 0.18.6.

- **Contract changes:** `product-version-manifest` is now `archcontext.product-version-manifest/v2`. A consumer that reads `runtime.codeGraph` or doctor's `codeGraph`, or matches the `codegraph-index` / `codegraph-sync` / `install-compatible-codegraph` actions, must update. `archctx-capabilities`, `architecture-event`, `doctor-code-facts`, `evidence-item`, `runtime-recommendation-show` and `runtime-refactor-scan` accept the `builtin` provider; `refactor-scan-v2` gains optional `limits`. Failure reason `runtime-writer-lock-stale-cleanup-failed` is new, and the `codegraph-telemetry` egress channel is removed.
- **Unchanged provenance values:** committed projection manifests and results keep `generatedFrom.codeGraphPackage: "@colbymchenry/codegraph"` and `codeGraphVersion: "1.6.4"`, so existing projections do not change. These fields are tracked in [#679](https://github.com/Ancienttwo/arch-context/issues/679).
- **CodeGraph is no longer installed or used:** archctx neither installs nor runs a `codegraph` binary and no longer reads `.codegraph/` or the CodeGraph base snapshots under the Git common dir. Remove leftover `.codegraph/` and `<git-common-dir>/archcontext/codegraph/` directories by hand once no older archctx or codegraph process runs.
- **Retired settings:** `codeFacts.provider: codegraph` in `.archcontext/manifest.yaml` and `ARCHCONTEXT_CODE_FACTS_PROVIDER=codegraph` are ignored. `archctx doctor` warns about each one.
- **Store location:** `<state-root>/repositories/<storageRepositoryId>/code-facts.sqlite`, keyed by the canonical Git common dir. `<state-root>` follows the OS user-data directory (ADR-0037) or `ARCHCONTEXT_STATE_DIR`. `ARCHCONTEXT_CODE_FACTS_STORE_PATH` overrides the file path.
- **First run:** an upgraded repository starts with no store, and doctor reports `index-missing`. Run `archctx sync` in the primary checkout (or `archctx index seed`) once. Linked worktrees then extract only the blobs the store lacks.

## Evidence and remaining gates

- [x] PRs #666, #667, #668, #669, #670, #671, #672, #673, #674, #675, #677 and #678 merged. Release notes checked against the merged changes. #671 and #677 are internal (CodeGraph snapshot cleanup that S5 later removed, and verification pin scripts).
- [x] Version authorities synchronized to 0.19.0. The practice catalog digest is `sha256:a25a1d56bdd921e4f9393f6a44ec5fff2417d69f3d1841535455946d67dd0d93`, generated by `loadPracticeCatalog`.
- [ ] Obtain the required review and a hosted Verify pass on the release-candidate PR head before merging.
- [ ] With the owner's approval, dispatch release validation for the merged SHA and wait for its Verify gate.
- [ ] Build in a detached worktree at the merged SHA. Complete the tarball dry run and both npm preflights, and regenerate `docs/verification/fg6-npm-release-dry-run.json`.
- [ ] Publish `archctx`, then `archctx-contracts`, interactively with npm web authentication. Wait for registry visibility, then check both versions, dist-tags, tarball SHA-256 digests, and the clean install's `--version` output.
- [ ] Create the tag and GitHub Release for the published commit. Use the Release notes section above and attach the registry tarballs and `SHA256SUMS`.

Follow [the npm release runbook](../../docs/runbooks/npm-release.md) for the publication steps.

## Rollback

Before publication, run `git revert <squash-commit>` to restore the 0.18.6 version authorities. Once an upload is accepted, wait for registry visibility. Published versions are immutable, so a fix after publication needs a new version.
