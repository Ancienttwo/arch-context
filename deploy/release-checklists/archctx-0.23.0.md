# archctx / archctx-contracts 0.23.0 preparation

This release covers the changes after `v0.22.0` (`7812d6a4`) through #758.

## Release notes

### Additions

- **Browser-safe contracts entry (`archctx-contracts/browser`)**: Publishes pure protocol constants and type-only native export shapes without Node APIs, TypeBox, validators, or transport code. Existing root exports retain identical values (#754).
- **Authoritative model validation and ownership snapshot (`archctx model snapshot`)**: Adds the stateless JSON command `archctx model snapshot --worktree|--ref <full commit SHA> [--path <repo-relative path>]... | --paths-from - --json`. Evaluates the complete canonical model validation inventory and committed projection profile under the two-observation worktree fence or immutable commit reader, returning `valid: false` on rejected models and error envelopes on unreadable/unstable observations without launching a daemon (#756).
- **Official thin SDK workspace (`@archcontext/sdk`)**: Adds the private workspace SDK (`packages/sdk`) for stateless native-context and model-snapshot reads over a replaceable transport, registered in `.archcontext/model/` and `docs/architecture/archimap.html`. Public npm publication of `archctx-sdk` remains out of scope for 0.23.0 (#755, #756, #758).
- **Process node inference at init**: `archctx init --infer` now infers process nodes from declared entry points (#749).

### Contract tightenings and fixes

- **`ResolvePathResultSchema` exclusive arms**: `resolve-path` and `path-context` runtime schemas now model `matched`, `ambiguous`, and `no-match` as three mutually exclusive `oneOf` branches (#756).
- **Committed projection profile validation & init contracts**: `archctx validate` checks the committed projection profile, and `archctx init` writes its contract files (#748).
- **Code facts fixes and cleanup**:
  - Ranks and matches Unicode identifiers by their full spelling (#746).
  - Refuses ordinary SQLite tables that carry an FTS shadow table name (#750).
  - Reports a stale callee when a linked worktree has no sync record of its own (#752).
  - Simplifies built-in code facts to a single index writer with shared readiness results (#751, #753).

## Compatibility

Upgrade `archctx` and `archctx-contracts` together. Stop a running 0.22.0 daemon with `archctx daemon stop` before installing.

Node.js `>=22.22 <27`, `archcontext.runtime-rpc/v2`, `archcontext.product-version-manifest/v2`, the SQLite store schema (100), and `builtin-v5` code facts are unchanged from `0.22.0`. No index migration is required when upgrading from `0.22.0`.

## Verification and publication

- [x] Synchronize the version authorities and regenerate the practice catalog digest `sha256:8d15becd7334aa3566f559f29711b078ab6f5b0dfaaa1c17582ab6b01a6b4ad7`.
- [ ] Merge the candidate after its hosted Verify passes.
- [ ] Run the full release validation on the approved merge SHA and confirm the Verify gate passed.
- [ ] Build and preflight both packages from that commit. Publish interactively and compare both registry tarballs with their local SHA-256 digests.
- [ ] Smoke-test the installed packages, then tag the verified merge commit and attach both tarballs and SHA256SUMS to the GitHub Release.

Follow the [npm release runbook](../../docs/runbooks/npm-release.md). Record the final evidence with the release.

## Rollback

Before publication, revert the release preparation commit to restore the 0.22.0 version declarations. After an upload is accepted, wait for registry visibility and never resend that version. If a correction is needed, release a new patch.
