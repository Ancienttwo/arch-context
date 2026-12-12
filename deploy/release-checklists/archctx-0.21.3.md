# archctx / archctx-contracts 0.21.3 preparation

This patch covers the changes after `v0.21.2` (`2df72eb3`) through #713.

## Release notes

- `archctx checkpoint --verify-green` now requires explicit freshness evidence when a projection manifest exists. A failed check returns its error. A validation response without a freshness result also stops verification. A stale projection still produces a red result. Repositories without a projection baseline can continue checking intent.
- Drift reads return independent reports. Changing one report can no longer remove a blocker from the next read. Parsed Git hunks and code facts remain cached.
- Architecture debt comparisons use resolved revisions. A comparison with an explicit base preserves the standalone head report.
- Refactor decisions and verification share the same outcome, dependency count and model digest calculations. The CLI keeps its existing commands and evidence formats.

## Compatibility

Upgrade `archctx` and `archctx-contracts` together. Stop a running 0.21.2 daemon with `archctx daemon stop` before installing. Node.js `>=22.22 <27`, the RPC protocol, the published schemas and `builtin-v4` code facts are unchanged. This patch requires no index migration from 0.21.2.

## Verification and publication

- [x] Synchronize the version authorities and regenerate the practice catalog digest `sha256:2074dff0484cdc8aec4881cf9af42caec883e5f1c8edaf18630066b1e957ed8e`.
- [x] Verify both projection failure paths against the previous implementation and check the repaired and stale cases. See [#710](https://github.com/Ancienttwo/arch-context/issues/710#issuecomment-7653115443) for the measured trade-off in repeated reads.
- [ ] Merge the candidate after its hosted Verify passes.
- [ ] Run the full release validation on the approved merge SHA and confirm the Verify gate passed.
- [ ] Build and preflight both packages from that commit. Publish interactively and compare both registry tarballs with their local SHA-256 digests.
- [ ] Smoke-test the installed packages, then tag the verified merge commit and attach both tarballs and SHA256SUMS to the GitHub Release.

Follow the [npm release runbook](../../docs/runbooks/npm-release.md). Record the final evidence with the release.

## Rollback

Before publication, revert the release preparation commit to restore the 0.21.2 version declarations. After an upload is accepted, wait for registry visibility and never resend that version. If a correction is needed, release a new patch.
