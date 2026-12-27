# archctx / archctx-contracts 0.22.0 preparation

This release covers the changes after 0.21.3 (`0a2847f9`). It removes published exports and changes two report contracts, with no alias or compatibility reader.

## Release notes

### Breaking changes

- The intent drift packet has a new required field `measurement`: `evaluated`, `unconfigured` or `unavailable`. A repository without an active intent is `unconfigured` and yellow, and `autoExtinguishReady` is false. A direct read of an unconfigured intent exits 2. A missing comparison base or unreadable evidence fails with `AC_PRECONDITION_FAILED` and no longer falls back to HEAD (#734).
- Runtime verification reports use `archcontext.runtime-verify/v2`. `RuntimeVerifyV1` is now `RuntimeVerifyV2`. Run verification again to replace stored v1 reports (#720).
- The ChangeSet journal contract is removed: `ChangeSetReceiptV1`, `changeset-recovery.ts`, `schemas/runtime/changeset-receipt.schema.json` and the failure reasons that had no producer (#719).
- An ADR whose `appliesTo` names a removed node is invalid. `archctx validate` lists each one, and every ChangeSet and docs apply is refused until the link is removed (#732).
- An unknown command returns `AC_SCHEMA_INVALID` and exits 1. It no longer prints help with exit 0 (#729).
- `--paths-from` accepts only regular files inside the repository, without symlinks. Send an external list through stdin (#731).

### Fixes and additions

- An interrupted ChangeSet stops later writes. `init`, `sync`, plan and apply refuse while a `*.archctx-backup` file remains, and name the backups (#719).
- Plan and apply name the model errors that stop a ChangeSet (#725).
- `projection run` and `docs adopt` return a classified error for an invalid repo-harness profile (#726).
- Refactor reads report missing ownership or caller evidence as unmeasured (#715, #716).
- Explorer compares the worktree with the committed HEAD, so a clean checkout no longer shows drift. Module documents list the ADRs that apply to them (#732).
- `docs.language` selects the text of generated module regions (#728).
- `init --infer` reads Cargo, Go and uv workspaces, and reports when it writes a placeholder (#727).
- SQLite ownership checks match the literal `sqlite_` prefix, so a database with a table such as `sqliteCache` is refused and stays unchanged (#721).
- Code facts find identifiers with non-ASCII letters (#722).
- A closed stdout pipe ends the command quietly (#730).

### Known limits

- In a search with very many matches, a non-ASCII exact name typed in a different case can be cut from the result.
- Names that differ only in combining marks can match each other.

## Compatibility

Upgrade `archctx` and `archctx-contracts` together. Before the upgrade, complete pending projection applies with the 0.21.3 CLI, because projection receipts pin the code-facts version.

Code facts move from `builtin-v4` to `builtin-v5`. The store schema stays at 100. The first index run extracts unchanged files again.

A 0.22.0 client stops an older daemon and starts its own. A 0.21.3 client refuses a 0.22.0 daemon with `daemon-version-newer`. Upgrade every client that shares a state directory.

Run `archctx projection freshness --json` after the upgrade and regenerate the documents that it lists.

## Verification and publication

- [x] Synchronize the version authorities and regenerate the practice catalog digest `sha256:e0fb280beaa83121ea899c16e57283bf6bab19da28766061d5b65de924e9d15f`.
- [x] Remove the 27 ADR links to removed nodes in this repository. `validate` and `docs apply` then pass with the packed 0.22.0.
- [ ] Merge the candidate after its hosted Verify passes.
- [ ] Run the full release validation on the approved merge SHA and confirm the Verify gate passed.
- [ ] Build and preflight both packages from that commit. Publish interactively and compare both registry tarballs with their local SHA-256 digests.
- [ ] Smoke-test the installed packages, then tag the verified merge commit and attach both tarballs and SHA256SUMS to the GitHub Release.

Follow the [npm release runbook](../../docs/runbooks/npm-release.md). Record the final evidence with the release.

## Rollback

Before publication, revert the release preparation commit to restore the 0.21.3 version declarations. After an upload is accepted, wait for registry visibility and never resend that version. If a correction is needed, release a new patch.
