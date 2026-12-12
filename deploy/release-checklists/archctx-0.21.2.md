# archctx / archctx-contracts 0.21.2 preparation

The release covers the fixes after `0.21.1` (`cdcd6aa`, the merge of #700) on `main`.
This patch release stops the daemon from pinning its caller's directory on Windows, and restores flow-proof call sites that the built-in code facts engine stopped recording after the CodeGraph retirement in `0.20` (#701), and advances the code facts extraction version to `4`.

## Release notes

archctx 0.21.2 restores `flows check` call sites through TypeScript class fields, imported values and re-export lists.

- **Built-in TS/JS call sites (`extractionVersion: 4`, `builtin-v4`):**
  - Calls through a class field receiver (`this.calc.calculate()`) resolve again. The extractor indexes class fields before it visits methods and reuses the variable type and initializer inference for them. A field whose type stays unknown reports incomplete evidence for the matching method and proves no edge.
  - Calls on an imported value (`schema.parse()`) bind to the resolved value when no declared member of that name exists. A same-named export that is unrelated stays out of TS/JS member lookup.
  - Named imports that a file re-exports through a local export list (`export { a, b as c }`), aliases included, keep their binding, so calls inside callbacks and call arguments follow the chain to the declaring file.
- **The daemon no longer pins its caller's directory on Windows:** `archctxd` now starts at the filesystem root instead of the directory of the command that spawned it. On Windows, a running daemon no longer stops you from deleting or renaming the repository or worktree it was started from.
- **The daemon serves concurrent worktrees in parallel:** `archctxd` reads each worktree's Git state (HEAD, index, status, repository root and common directory) without blocking its event loop, so the Git processes of concurrent requests overlap. On a Windows test machine, 18 concurrent worktrees went from about 40 s to 18-20 s.
- On the downstream checkout that reported #701, `flows check` went from 59/63 to 63/63 proven selectors, and both affected capabilities regained P2 proof, with no source or model edits.

### Compatibility notes

Upgrade `archctx` and `archctx-contracts` together. The Node.js engine range (`>=22.22 <27`), `archcontext.runtime-rpc/v2`, `archcontext.product-version-manifest/v2`, the local-cache SQLite schema and the capability flags are unchanged from `0.21.1`.

- **Re-index on upgrade from `0.21.1`:** `runtime.codeFacts.extractionVersion` advances from `3` to `4` and `codeFactsVersion` from `builtin-v3` to `builtin-v4`. Existing stores report `extraction-version-mismatch` until you run `archctx index seed --json` (or `archctx sync`) once.
- **Pending projection applies:** the projection result, apply readback and apply recovery schemas pin `codeFactsVersion` to `builtin-v4`. Finish any pending `docs apply` with the `0.21.1` CLI before the upgrade.
- **Daemon:** stop the `0.21.1` daemon with `archctx daemon stop` before you install `0.21.2`.

### Known residuals

- The direct Bun source CLI seeded the full downstream index but refused the read-only reopen on the base commit; the packaged-style Node CLI completed both the baseline and candidate checks. The published package runs under Node, so the release path is the Node one.

## Evidence and remaining gates

- [x] Version authorities synchronized to `0.21.2`. The practice catalog digest is `sha256:1070a4612d648ce97e498851d4424db0481a538d2774f14068c0329d7e5b9997`.
- [ ] Merge the release PR on green `verify`.
- [ ] Run release validation on the merge commit (`gh workflow run verify.yml --ref main -f sha=<merge-sha>`).
- [ ] Publish `archctx@0.21.2` and `archctx-contracts@0.21.2` interactively with npm web authentication.
- [ ] Create the `v0.21.2` tag and GitHub Release attaching `archctx-0.21.2.tgz`, `archctx-contracts-0.21.2.tgz`, and `SHA256SUMS`.

## Publication

Follow [the npm release runbook](../../docs/runbooks/npm-release.md) for the publication steps.

## Rollback

Before publication, run `git revert <squash-commit>` to restore the `0.21.1` version authorities. Once an upload is accepted, wait for registry visibility. Published versions are immutable, so a fix after publication needs a new version.
