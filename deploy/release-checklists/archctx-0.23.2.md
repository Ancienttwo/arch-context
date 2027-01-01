# archctx / archctx-contracts 0.23.2 preparation

The previous `v0.23.1` tag resolves to `b58a4228cecf5a9f8981c7f397fb245e4749fd89`; both npm packages for that version are published and immutable. This patch release contains #766, merged as `d33531a099fa6c59effd83c94088acb5474f279e`. It does not include the architecture documentation retirement proposed in #764.

## Release notes

- Compare native context paths as lexicographic UTF-8 bytes using ordinary byte indexing instead of `Buffer.compare`, which is unavailable in the downstream NSH type environment.
- Preserve the exact comparison ordering and sign for equal paths, prefixes, non-ASCII paths, supplementary code points, and replacement encoding. The comparator remains shared by native context, Git tree ordering, source globs, and architecture history.
- Retain the generated-module declarations and build observations released in 0.23.1. No dependency, schema, digest protocol, runtime RPC, or code-facts version changes are introduced.

## Compatibility

Upgrade `archctx` and `archctx-contracts` together to 0.23.2. No model data migration or new runtime capability is required. The SDK workspace is not independently published. Downstream Repo Harness Desktop must re-run its actual NSH typecheck with the published contracts.

## Verification and publication

- [x] Synchronize version authorities and regenerate the practice catalog digest `sha256:ca0c5b07c77a4423e20ad6c3ffd7ce599b5b2b62a57f4d754c62abfdffd5a042`.
- [ ] Hosted Verify passes for the version candidate before its owner-approved merge.
- [ ] Owner approves the exact release merge SHA and full `workflow_dispatch` Verify passes for that SHA.
- [ ] Build and preflight both npm packages from that immutable commit; publish only after explicit owner authorization and compare the registry readback.
- [ ] Smoke-test the installed packages, tag that verified merge commit, and attach the two release tarballs and SHA256SUMS to the GitHub Release.

Follow the [npm release runbook](../../docs/runbooks/npm-release.md). Never overwrite a published version or move an existing version tag. The local preparation candidate is not a release commit.
