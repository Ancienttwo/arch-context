# archctx / archctx-contracts 0.20.0 preparation

The release covers the commits after `v0.19.1` (`22a78016`) through `e862ad5b` on `main`.
This minor bump completes the [ADR-0059](../../docs/adr/ADR-0059-builtin-blob-code-facts-engine.md) follow-up ([#679](https://github.com/Ancienttwo/arch-context/issues/679)) by retiring all remaining `codeGraph`-named public wire fields and frozen `@colbymchenry/codegraph` / `1.6.4` provenance tokens across the projection, diagnostics, and check contracts, hardens canonical checkout containment for worktree digests ([#685](https://github.com/Ancienttwo/arch-context/issues/685)), brings `docs/adr` into full `AdrContract` compliance ([#684](https://github.com/Ancienttwo/arch-context/issues/684)), and pins Bun `1.4.5`.

## Release notes

archctx 0.20.0 retires every remaining `codeGraph`-named public contract field and frozen `@colbymchenry/codegraph` / `1.6.4` provenance token with no compatibility aliases or dual fields, hardens worktree checkout containment, and updates the development runtime to Bun 1.4.5.

- **Retire `codeGraph` wire fields and provenance tokens (breaking contract bump):**
  - Projection manifest advances to `archcontext.architecture-docs-projection-manifest/v5` (`ArchitectureDocsProjectionManifestV5`, capability `projection-manifest-contract-v5`) and provenance to `v4`, replacing `generatedFrom.{codeGraphPackage,codeGraphVersion}` with `generatedFrom.{codeFactsProvider: "builtin", codeFactsVersion: "builtin-v3"}`. Manifest `v4` is added to the superseded list and fails closed with `projection-manifest-upgrade-required`.
  - Projection results advance to `archcontext.projection-result/v4` (`ProjectionResultV4`) and snapshots to `ProjectionSnapshotV2`, replacing `codeGraphDigest` with `codeFactsDigest` and `generatedFrom.codeGraph*` with `generatedFrom.{codeFactsProvider, codeFactsVersion, codeFactsStatus}`.
  - Apply readback and recovery contracts advance to `v3` (`projection-apply-recovery-binding/v3`, `projection-apply-recovery-proof/v3`, `projection-apply-recovery-result/v3`, `projection-apply-readback-result/v3`), failing closed on legacy `0.19.1` `v3`/`v2` receipts while preserving complete `lookupKey` and `applyId` in committed/manual-only failure details.
  - `archcontext.flow-selector-check/v2` (`flow-selector-check-v2`) replaces `codeGraph` with `codeFacts`.
  - `archcontext.docs-anchors/v2` (`docs-anchors-v2`) replaces `codeGraph` with `codeFacts` and replaces `"codegraph-unavailable"` with `"code-facts-unavailable"`.
  - `archcontext.repository-code-facts/v2` (`doctor.codeFacts`, `DoctorCodeFactsV2`) replaces `codeGraphVersion` / `requiredVersion` with `codeFactsVersion: "builtin-v3"` and narrows `reasonCode` to `"code-facts-unavailable" | "index-open-failed"`.
  - `doctor.egress.codeFacts` (`{ provider: "builtin", telemetry: "disabled" }`) replaces `egress.codeGraph`; `doctor.paths.codeFactsStorePath` replaces `paths.codeGraphIndexDir`.
  - Built-in `code-facts.sqlite` engine metadata `built_with_version` moves from `"1.6.4"` to `"builtin-v3"`, and `REQUIRED_CODEGRAPH_PACKAGE` / `REQUIRED_CODEGRAPH_VERSION` are removed.
  - Retired stale CodeGraph operational prose across runbooks and added the `v5` upgrade guide in `docs/runbooks/architecture-documentation-projections.md`. [#679](https://github.com/Ancienttwo/arch-context/issues/679) [PR #688](https://github.com/Ancienttwo/arch-context/pull/688) [PR #690](https://github.com/Ancienttwo/arch-context/pull/690)
- **Canonical checkout boundary for worktree digests:** `computeWorktreeDigest`, `listGitVisibleFiles`, and projection file reads verify canonical checkout containment across every parent directory without following symlinks, refusing symlinked or redirected files with `WorktreeCheckoutBoundaryError`. [#685](https://github.com/Ancienttwo/arch-context/issues/685) [PR #686](https://github.com/Ancienttwo/arch-context/pull/686)
- **ADR contract compliance and toolchain pin:** brought `docs/adr/` into full `AdrContract` compliance and pinned the repository toolchain to `bun@1.4.5`. [#684](https://github.com/Ancienttwo/arch-context/issues/684) [PR #687](https://github.com/Ancienttwo/arch-context/pull/687) [PR #689](https://github.com/Ancienttwo/arch-context/pull/689)

### Compatibility notes

Upgrade `archctx` and `archctx-contracts` together on every installation that projects a repository. The Node.js engine range (`>=22.22 <27`), the runtime RPC schema (`archcontext.runtime-rpc/v2`), `archcontext.product-version-manifest/v2`, and the local-cache SQLite migrations are unchanged from `0.19.1`.

- **One-time upgrade from `0.19.x` (`v4` manifest & `1.6.4` store metadata):**
  1. Before upgrading, reach clean `archctx docs drift`, `projection run` `check` = `noop`, close any open rolling projection PR, and drain any pending apply receipts.
  2. Upgrade `archctx` and `archctx-contracts` to `0.20.0`.
  3. Refresh the built-in store once: `archctx index seed --json` (or `archctx sync`). This updates `built_with_version` from `"1.6.4"` to `"builtin-v3"` while preserving already-extracted `extractor_version=3` blobs.
  4. Re-baseline once: `archctx docs apply --approved --profile <default|repo-harness/v1>` using the profile the `v4` manifest recorded. (If `projection-ambiguous-ownership` names whole-file outputs, run the returned `git rm` command and re-run `docs apply` once.)
  5. Confirm `archctx docs drift` is clean, `archctx projection freshness --json` reports `ok: true`, and `projection run` `check` returns `status: "noop"`, then commit the `v5` manifest.
- **Legacy `0.19.1` committed apply receipts:** receipts recorded under `0.19.1` (`projection-result/v3` + `projection-apply-recovery-binding/v2`) fail closed on automated readback/recovery while preserving complete `lookupKey` and `applyId` for explicit legacy inspection. Do not conflate an ordinary `v4`-to-`v5` manifest re-baseline with incomplete-apply recovery.
- **Capability flags:** `projection-manifest-contract-v5`, `docs-anchors-v2`, and `flow-selector-check-v2` replace `projection-manifest-contract-v4`, `docs-anchors-v1`, and `flow-selector-check-v1`.

## Evidence and remaining gates

- [x] PRs #686, #687, #688, #689, and #690 merged. Release notes checked against the merged changes.
- [x] Version authorities synchronized to `0.20.0`. The practice catalog digest is `sha256:3ecfdaf4e9c4439b5c208399049a9650112ad81c3e975f8c63ded33ead8b04bc`.
- [ ] Obtain the required review and a hosted Verify pass on the release-candidate PR head before merging.
- [ ] With the owner's approval, dispatch release validation for the merged SHA and wait for its `Verify gate`.
- [ ] Build in a detached worktree at the merged SHA. Complete the tarball dry run and both npm preflights (`preflight:archctx:npm`, `preflight:contracts:npm`).
- [ ] Publish `archctx`, then `archctx-contracts`, interactively with npm web authentication. Wait for registry visibility, then check both versions, dist-tags, tarball SHA-256 digests, and the clean install's `--version` output.
- [ ] Create the `v0.20.0` tag and GitHub Release for the published commit. Use the Release notes section above and attach the registry tarballs and `SHA256SUMS`.

## Publication

Follow [the npm release runbook](../../docs/runbooks/npm-release.md) for the publication steps.

## Rollback

Before publication, run `git revert <squash-commit>` to restore the `0.19.1` version authorities. Once an upload is accepted, wait for registry visibility. Published versions are immutable, so a fix after publication needs a new version.
