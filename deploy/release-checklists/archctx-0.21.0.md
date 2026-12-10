# archctx / archctx-contracts 0.21.0 preparation

The release covers Slices A1–A5 on top of `v0.20.0` (`4732dc7`), delivering the machine-wide singleton `archctxd` daemon (`<= 140 MB` RSS across 18 worktrees), preset-driven `IntentProfileV1` (`web-coding`, `library-sdk`, `enterprise-strict`, `custom`), zero-LLM incremental `ContractDriftPacketV1` (`archctx debt --delta` and `archctx checkpoint --verify-green` routed through singleton host RPC), retirement of redundant v1 `refactor-verify` and legacy review/rollout commands, and internal workspace consolidation from 36 subpackages into 11 cohesive domain modules with unified `schema-kit` validation.

## Release notes

archctx 0.21.0 introduces the machine-wide singleton `archctxd` daemon, preset-driven architecture intent profiles (`IntentProfileV1`), and zero-LLM incremental contract drift diagnostics (`ContractDriftPacketV1`) for developer steward tools such as `repo-harness`.

- **Machine-wide singleton `archctxd` host (`singleton-host-v1`):**
  - Shared multi-worktree Unix domain socket / named pipe daemon (`SingletonHostServer` + `HostClient`) keyed by canonical git common directory and worktree path, keeping resident memory `<= 140 MB` across 18 active worktrees with automatic idle lease eviction and bounded SQLite handle pools. [#695](https://github.com/Ancienttwo/arch-context/pull/695)
- **Preset-driven intent profiles and incremental contract drift (`intent-profile-v1`, `contract-drift-v1`):**
  - Added `IntentProfileV1` (`archcontext.intent-profile/v1`) supporting `web-coding` (default progressive checks), `library-sdk`, `enterprise-strict`, and `custom` presets in `.archcontext/model/intent-profile.yaml`.
  - Added `ContractDriftPacketV1` (`archcontext.contract-drift-packet/v1`) carrying structured `whyBroken`, `minimalFix`, `impactIfFixed`, `visualLens` (`focusNodeIds`, `offendingEdges`, `blastRadiusNodeIds`, `muteHealthyNodes`), and `oarRepairBrief`, exposed via `archctx debt --delta --json` and `archctx checkpoint --verify-green --json` over singleton host RPC with zero background LLM calls. [#696](https://github.com/Ancienttwo/arch-context/pull/696)
- **Dead-surface retirement and module consolidation:**
  - Retired superseded v1 `refactor-verify` contracts and unused rollout/review command surfaces while fixing native Jieba tokenizer reuse in `evals/run.ts`. [#694](https://github.com/Ancienttwo/arch-context/pull/694)
  - Consolidated 36 internal subpackages into 11 domain modules under the 4 workspaces (`contracts`, `core`, `local-runtime`, `surfaces`) and unified contract validators onto `schema-kit` without altering public package exports or projection behavior (`pin:projection` 40/40 keys identical).

### Compatibility notes

Upgrade `archctx` and `archctx-contracts` together to `0.21.0`. The projection manifest (`archcontext.architecture-docs-projection-manifest/v5`), `archcontext.projection-result/v4`, `archcontext.runtime-rpc/v2`, and Node.js engine range (`>=22.22 <27`) remain compatible with `0.20.0` baselines (no manifest re-baseline required when upgrading from `0.20.0`).

- **New capability flags:** `contract-drift-v1`, `intent-profile-v1`, and `singleton-host-v1`.
- **New public contracts exports (`archctx-contracts`):** `IntentProfileV1`, `ContractDriftPacketV1`, `decodeIntentProfile`, `decodeContractDriftPacket`, `INTENT_PROFILE_PRESETS`, `CONTRACT_DRIFT_PACKET_SCHEMA_VERSION`, and `INTENT_PROFILE_SCHEMA_VERSION`.

## Evidence and remaining gates

- [x] Slices A1 (#694), A2 (#695), A3 (#696), and A4 module consolidation verified across unit, platform, practice-catalog, explorer, and behavior-pin suites.
- [x] Version authorities synchronized to `0.21.0`. The practice catalog digest is `sha256:67c5b0a415ff73cb9225a7c43e4db667a0ed6fcf53d1ee9f0738fc5c9619226d`.
- [x] Local tarball dry run (`fg6-npm-release-dry-run.ts`) and `archctx-contracts` staged tarball verification completed.
- [ ] Push branch chain (`A3` -> `A4` -> `A5`), merge PRs in order, and publish `archctx@0.21.0` and `archctx-contracts@0.21.0` interactively with npm web authentication.
- [ ] Create the `v0.21.0` tag and GitHub Release attaching `archctx-0.21.0.tgz`, `archctx-contracts-0.21.0.tgz`, and `SHA256SUMS`.

## Publication

Follow [the npm release runbook](../../docs/runbooks/npm-release.md) for the publication steps.

## Rollback

Before publication, run `git revert <squash-commit>` to restore the `0.20.0` version authorities. Published npm versions are immutable; any post-publication fix requires `0.21.1`.
