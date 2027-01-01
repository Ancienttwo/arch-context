# archctx / archctx-contracts 0.23.1 preparation

The previous `v0.23.0` release points to `04845336364c9e6b0d0db6f3dfe8e6d330fd68bb`. Both npm artifacts for that version are already published and immutable. This patch release includes the generated-module dependency evidence introduced by #763, merged as `4cfd1d8ee5af5b1d237d106d40a22488cc49ca84`. It does not include the architecture documentation retirement proposed in #764.

## Release notes

- Declare exact generated JavaScript modules and tracked build producers in the architecture model without adding ignored build outputs to Git-visible source indexing.
- Capture the source digest before a caller-controlled build, then observe the actual output with `archctx constraints generated-build`; dependency checks verify local build receipts against the current source and output digests.
- Resolve the actual generated module owner through existing dependency constraints, expose verified `generatedModuleObservations` in the existing evaluation contract, and preserve unresolved results for absent, stale, invalid or ambiguous evidence. No builder is executed by ArchContext; local receipt observation is not signed supply-chain provenance.

## Compatibility

Upgrade `archctx` and `archctx-contracts` together to 0.23.1. Existing node declarations need no generated-module field. The Node.js runtime range, runtime RPC protocol, SQLite store schema and built-in code-facts version are unchanged. The SDK workspace is not independently published.

## Verification and publication

- [x] Synchronize the version authorities and regenerate the practice catalog digest `sha256:5d24ae06f7296d8b1ca29cecd4c27ee0406cbf8b4eeda2fecb01904ecd62b909`.
- [ ] Hosted Verify passes for the version candidate before its owner-approved merge.
- [ ] Owner approves the exact release merge SHA, and the full `workflow_dispatch` Verify gate passes for that SHA.
- [ ] Build and preflight both npm packages from that same immutable commit; compare their registry tarball digests after interactive publication.
- [ ] Smoke-test the installed packages, then tag that verified merge commit and attach the two tarballs and SHA256SUMS to the GitHub release.

Follow the [npm release runbook](../../docs/runbooks/npm-release.md). Do not overwrite `v0.23.0` or republish accepted versions. The local pack of the already-published version from a newer source revision is not a release artifact.
