# Product Spec: ArchContext

> **Status**: Active
> **Last Updated**: 2026-12-10
> **Owner**: Planner
> **Code Facts Architecture**: `docs/adr/ADR-0059-builtin-blob-code-facts-engine.md`
> **State & Authority Contracts**: `docs/adr/ADR-0037-runtime-state-placement.md`, `docs/adr/ADR-0050-architecture-ledger-authority-matrix.md`

## Product Outcome

> **Code with an architect on standby.** —— 让 Coding Agent 背后随时有一位资深架构师待命。

ArchContext 是嵌入 Agentic Coding Runtime 的本地优先软件架构控制循环。它通过内置的 `web-tree-sitter` WASM 代码事实引擎与基于 `blob_sha256` 的内容寻址缓存感知代码结构，在任务前编译架构上下文，在开发中检测结构压力与债务，在必要时推动有证据的重构，并在任务完成前同步与验证系统状态——让开发者在零云端依赖的本地环境中持续把复杂系统维持在清晰边界之内。

文档、图表、ADR 与本地 SQLite 缓存都是这个控制循环的输入或缓存，只有 Git 中的 `.archcontext/` 结构化模型才是声明式真源。

## Product Modes

| Mode | Local install | Execution | Result |
|---|---:|---|---|
| Local Core | Required | Developer machine (`archctx` CLI + in-process runtime) | Local validation, code-facts indexing, context compilation, refactor radar, and projection rendering with zero cloud dependency |
| Personal Publish | Required | Developer machine (`gh` / local git publisher, opt-in) | User-authored rolling projection PRs or advisory issue drafts governed by `ARCHCONTEXT_EGRESS_MODE` |

## Success Criteria

- **Primary workflow**: 用户提出工程目标 → Agent 经 `prepare → checkpoint → plan / apply → verify → complete` 控制循环完成变更；ArchContext 基于确定性源码导入边、调用边与模块边界评估局部修改或结构重构需求，阻止无依据的兼容层与未声明跨边界依赖，并把模型变更原子写入 `.archcontext/` YAML 与生成文档。
- **Quality bar**: 长期迭代中 Agent 能在不累积结构性技术债的前提下完成演进。确定性内核（Schema / Policy / 路径安全 / Digest / ChangeSet 原子写入）100% 可复现；Stale Plan、路径逃逸拦截率 100%；工作区零代码事实污染（0 bytes `.codegraph/`）；删空 `<stateRoot>/repositories/` 下所有本地 SQLite 文件不丢失任何已声明节点、关系或重构决策。
- **Out of scope**: 外部代码图谱服务/进程（`@colbymchenry/codegraph` 已退役）、云端控制面/SaaS 账单/D1/队列、GitHub App 远程治理、ChatGPT Secure MCP Tunnel、通用代码向量 Embedding 服务、多人实时协同编辑、Agent 自动合并 PR。

## Constraints

- **Technical**:
  - **Runtime & Workspaces**: TypeScript + Node.js `>=22.22 <27` + Bun (`1.5.0`) workspaces，收口为 4 个包边界：`@archcontext/contracts`（纯契约与 JSON Schema）、`@archcontext/core`（纯领域逻辑，禁止依赖 runtime/surfaces）、`@archcontext/local-runtime`（进程内运行宿与适配器）、`@archcontext/surfaces`（CLI 入口与分发表面）。单一公开 CLI 包交付：`archctx`（及同版本公共契约包 `archctx-contracts`）。
  - **Built-In Content-Addressed Code Facts Engine (ADR-0059)**: 内置 `@archcontext/local-runtime/code-facts-extractor`、`code-facts-store` 与 `builtin-code-facts`，使用 `web-tree-sitter` WASM 语法（`@vscode/tree-sitter-wasm`）覆盖 TypeScript、TSX、JavaScript、Python、Go 与 Rust。单文件 AST 事实以 `(blob_sha256, language, extractor_version)` 为键去重存储在仓库级 `<stateRoot>/repositories/<storage-repository-id>/code-facts.sqlite`（`git_oid_map`、`blob_facts`、`blob_declarations`、`blob_imports`、`blob_occurrences`、`blob_decl_fts`），跨工作树共享且工作区零写入（禁止产生 `.codegraph/` 或 `$TMPDIR` 数据库克隆）。
  - **Git YAML Sole Declarative Authority**: `.archcontext/model/`（节点、关系、约束、流、状态机）、`.archcontext/manifest.yaml`、`.archcontext/policies/`、`.archcontext/refactor-decisions/` 与 `docs/adr/` 是唯一声明式事实真源。本地工作树缓存 `<stateRoot>/repositories/<storage-repository-id>/worktrees/<storage-workspace-id>/local-cache-v2.sqlite` 仅保存可丢弃的架构债务基准缓存、外置文档缓存及 `kv_cache` 运行记录；ADR-0040 的四阶段 SQLite 混合账本晋级状态机（`yaml → dual → ledger-shadow → ledger-authoritative`）已退役，所有变更通过 `ChangeSetEngine` 落盘到 Git YAML 文件：逐文件原子替换，进程内失败会回滚。进程被终止时留下的 `.archctx-backup` 会让后续 ChangeSet 以 `changeset-interrupted` 拒绝写入，由操作者按[手册](runbooks/crash-recovery.md#interrupted-changesets)处理。
  - **Stateless Read Paths**: `resolve`、`docs anchors`、`flows check`、`deps`、普通 `checkpoint`、`freshness`、`verify` 与 `export native` 均在进程内以只读方式运行（不启动后台守护进程，不向工作树写入临时状态）。
- **Privacy & Security**:
  - 零源码上传与零秘密泄漏：SQLite 缓存、事件记录、证据绑定与公开错误信封（`FailureError` / `archcontext.envelope/v1`）严禁持久化源码正文、原始 diff/patch、Prompt/Completion 或凭证；越界与敏感字段在持久化边界和公开信封边界 fail-closed 拦截。
  - 本地离线默认安全：除显式开启的可选 `context7` 外置文档查询或用户主动调用 `archctx projection publish` 外，Local Core 全流程无网络出站。
- **Delivery**: 全部核心能力随开源本地包 `archctx` 交付，无分层订阅或付费门控。

## Acceptance Scenarios

### Native Context Export

`archctx export native --worktree` and `archctx export native --ref <commit-ish>` return
`archcontext.native-context-export/v2` under the default `repo-harness/v1` profile.
The `native-context-export-v2` feature advertises complete canonical nodes, relations and
flows, declared capability metadata, explicit contract presence, ADR references and input digests.
Human architecture projection files are not native inputs; neither their content nor derived module
paths appear in the wire payload. Missing optional metadata stays null; a declared missing contract stays missing.

The fixed-ref selector resolves once and reads only selected Git blobs from its immutable tree.
The worktree selector reads the complete input closure twice and verifies membership, bytes,
identity and HEAD; observed drift fails with a retryable error. Lock-free transient ABA edits
remain outside that guarantee. Both paths bypass local SQLite cache, code-facts indexing, and
network. There is no model adoption, document rewrite or fallback to another selector.

The existing projection ownership scanner (not the native reader) accepts the current v6
marker and the one frozen four-attribute v5 shape. Both require strict pairing, target identity and body checksum validation. Historical
v5 `sourceDigest` is syntax-checked metadata, never a freshness proof. BOM, CRLF, Unicode,
comments, whitespace and fenced code outside generated regions retain their exact UTF-8 bytes.
See [Native context export](runbooks/native-context-export.md) for limits and failure handling.

### Evidence-bound Prepare and Refactor Authoring

Legacy pressure/context/prepare treats task wording as advisory. File names, symbol names,
generic verified summaries and ordinary data-access edges do not establish structural facts.
When measured pressure exists, advisory text does not raise its score. This detector observes
bidirectional imports and explicit overdue migration dates; it does not prove arbitrary semantic
duplication or optimal module boundaries.

Caller coverage, test availability and rollback availability are supplied evidence. Missing values
remain unknown, contribute no confidence score and are exposed in context `unknowns`; explicit
zero/false remain distinct from unknown. Context retrieval never supplies these measurements.
Readiness booleans do not establish a specific rollback mechanism.

`prepare` does not author a target architecture or kill list. High pressure in the legacy decision
path requires proof even with high readiness. Accountable agent-authored proposals use the existing
RF2 assessment path. Target required relations must not overlap migration-only temporary relations;
invalid proposals fail through the existing `AC_SCHEMA_INVALID` boundary.

### Projection Engine Floors

Manifest v3+ may declare optional `minimumRendererVersion` (`archcontext.docs-renderer/vN`) and
`minimumProtocolVersion` (`archcontext.projection-request/vN`). The engine compares these floors
with its supported versions before rendering and at the ChangeSet write boundary, including
pre-rendered projection files and implicit generated rebuilds. A floor raised after planning is
checked again immediately before file mutation. The manifest is written after other supplied or
implicit files so a later floor refusal cannot roll it back over a concurrently raised floor.
Unsupported floors or a future manifest format
return `AC_PRECONDITION_FAILED` / `projection-manifest-incompatible`; a future format is never
reinterpreted as a missing manifest or re-baselined by an older engine. Existing v1/v2 re-baselining
keeps its explicit `docs apply` route. Missing floors retain the existing behavior and byte
layout; renders preserve declared floors.

### Accepted Projection Delivery Recovery

**Compatibility scope for 0.21.x** — The following guarantees apply to historical receipt
producers and their recovery tooling. The current CLI exposes neither `projection recover`
nor `projection readback`. The published recovery schemas remain available to read older
records. A lost response requires operator reconciliation with the original compatible
producer. Current snapshot and drift checks alone cannot establish delivery.

Committed projection failures preserve `AC_PROJECTION_APPLY_COMMITTED`, severity `error`,
`retryable: false` and action `readback-committed-projection-apply`. Their dedicated closed
`details` contract permits at most 262144 compact UTF-8 JSON bytes, including complete IDs and
`readbackRequest`; ordinary summary failures retain the 8192-byte budget. New accepted apply/adopt
receipts are measured after final expansion, including the longest `written` branch, before
business planning/writes. Direct `applyUpdate` checks again under the writer before ChangeSet
apply. Existing session/snapshot administrative writes are distinct from
projection file and receipt writes.

A historical committed receipt whose complete recovery details exceed that limit remains stored
unchanged. It returns `projection-apply-committed-manual-only`, `manualRecoveryRequired: true` and
`readbackUnavailable: details-budget-exceeded`, with complete `lookupKey` and `applyId`; automatic
restore and replay stop before proof or mutation. The original request ID is retained whole when
it fits, otherwise omitted with `requestIdUnavailable: true`. A known `written` value is preserved;
an absent value stays absent. This failure reports a committed outcome, never an uncommitted one.
An operator can inspect the full original receipt and prove it through the existing source
maintenance client; [the runbook](runbooks/crash-recovery.md#committed-projection-metadata-over-budget)
describes that path. Inspection/readback does not consume delivery checkpoints.

已提交的 accepted projection apply 若在写入后因并发非 owned 变更返回
`applied-reconcile-required`，其 refresh signal 保持在原始 receipt 中且不被普通
`projection run apply` 重试消费。交付恢复入口是 `projection recover --request-json`：客户端只提交
receipt identity intent；runtime 在 writer 临界区以不消费的方式读取 receipt，再重建当前无
accepted-change 的 projection fixed point，并严格比对
原 approval、model/source/flow-proof/projection digest、renderer/layout、内置代码事实（`code-facts.sqlite`）ready
provenance 与 owned output bytes。所有绑定一致后，runtime 才在同一个 store transaction 中复检
其权威 snapshot 并原子消费原 signal；重复请求只返回 `already-delivered` proof，不写 projection。

若 consumer 在 provider 完成交付后未能写出自身 receipt，使用
`projection readback --request-json <原始 accepted apply request>`。公开 feature 为
`projection-apply-readback-v1`；runtime 每次在 writer 临界区重新验证当前 fixed point，
返回原始完整 receipt/result/signals、当前证明和绑定整个响应的 readbackDigest。
该读取既不消费 pending signal，也不改变 delivered checkpoint；consumer 使用自身原有幂等
refresh checkpoints 完成剩余动作。请求、批准、snapshot 或输出任何绑定不一致均拒绝，
缺失 immutable recovery binding 也拒绝。若准确请求尚无 committed receipt，则返回绑定
该请求与当前 snapshot 的 `projection-apply-absence/v1`；consumer 只有未记录原结果的
intent 才能据此重试 apply，显式 recover 不得写入。apply 在 writer 临界区再次检查 committed
receipt，防止缺席读取与写入之间的并发重复。此接口仅支持 accepted apply，不将 adopt 请求转换为 apply。

### Refactor Suggestion Decisions and Limits

Refactor recommendation ids are scoped by the manifest `product.id`, not by the worktree path, so
one subject has one id in every worktree, branch and clone (ADR-0046). A missing `product.id` fails
with `AC_MODEL_ADOPTION_REQUIRED`; a blank or malformed one with `AC_SCHEMA_INVALID`. Every human
decision on a refactor recommendation (`acknowledge`, `accept`, `reject`, `defer`, `waive`,
`resolve`) writes `.archcontext/refactor-decisions/<recommendationId>.json` through the
`write_refactor_decision` ChangeSet operation. The one-shot `archctx recommendations <verb> --id --reason`
command (or `archctx decide`) is the approval for that one write. Human status comes only from those
Git-visible files in the current checkout; local SQLite `refactor_events` entries are discardable
operational cache/audit. Decisions become visible to other worktrees and branches once committed; an
uncommitted decision stays in its own worktree and changes the global worktree digest. Decision files
are the Git-visible ones in `.archcontext/refactor-decisions/` (tracked or untracked, not ignored);
a malformed, conflicted or non-canonical decision file, a symlink, or any other Git-visible file there
fails refactor reads closed. Decision files are compared to canonical serialization after rewriting
CRLF pairs to LF so Windows `core.autocrlf` checkouts read cleanly; writes always emit LF.

A decision that reached a worktree through Git without a local cache record is directly usable there.
`recommendations show` answers it from the decision file with `source: "git-decision"`,
`statusAuthority: "git-decision"`. Any decision verb (`acknowledge`, `accept`, `reject`, `defer`, `waive`)
records the current scan's generation of that subject in local cache and updates the decision file in
one writer-held ChangeSet; a subject the current scan no longer observes is refused with
`AC_REFACTOR_STALE` (`git-decision-subject-not-observed`).

A refactor fingerprint whose decision file says `rejected` or `waived` is suppressed on re-detection
(`decided-fingerprint`); `accepted`, `deferred` and `acknowledged` are suppressed as active
(`duplicate-active-fingerprint`); `resolved` is eligible again as a new generation with
`relations.regressesFrom`. Active and decided suppression run before `maxRecommendationsPerRun`, so a
suppressed fingerprint never takes a slot from a new candidate and `omittedCandidateCount` counts only
what the cap cut. A rejected or waived structural observation reopens when a severity metric of its
kind exceeds the decided record's `payload.metrics` in the same scope: `cycle`
`thinDirectionEdgeCount`, `residual-cycle` `cycleEdgeCount`, `direction-violation`
`directionViolationCount`, `unowned-paths` `unownedFileCount`.

A `cycle` observation names one bidirectional module pair: subject `pair:A|B`, affected nodes
`[A, B]`, `forwardEdgeCount` (A to B), `backwardEdgeCount`, `thinDirectionEdgeCount` and
`totalEdgeCount`, counted as distinct file-level import edges. Cycles that remain after removing the
thin direction of every pair are reported as `residual-cycle` observations (`subject: cycle:<component id>`,
`memberCount` and `cycleEdgeCount`).

`refactor scan` is read-only and reads code facts strictly through the built-in `code-facts.sqlite`
store (zero-copy read-only `node:sqlite` handle, keyed by `blob_sha256` + `git_oid_map`). The
request field `importNodeLimit` (CLI `--import-node-limit`, default 64000) caps the import nodes
kept. The scan measures the `HEAD` tree only; `untrackedExcludedCount` counts non-ignored worktree
files absent from `HEAD`. Pass `snapshotDigest` to `recommendations accept|defer|reject --snapshot-digest`
to reuse the measured assessment while verifying HEAD, source, and model files did not drift.

`refactor verify` measures the repository with `--import-node-limit` or the recorded baseline limit.
`recommendations list --status <status>` returns the latest record of every recommendation in that
status with no item or byte budget.

### Read-Only PR Verification and Batch Impact

- `archctx verify --base <ref> --json` returns `archcontext.runtime-verify/v2` with resolved base
  and HEAD and seven check results under `checks` (`validate`, `flows`, `state-machines`,
  `constraints`, `docs`, `projection`, `debt`). The command loads the native worktree model once and
  shares one zero-copy read-only `code-facts.sqlite` handle under `<stateRoot>/repositories/`.
  `checks.validate` always validates worktree YAML. Verify performs no store sync, and its Git
  cleanliness check honors configured clean and process filters with index refresh disabled.
- `archctx impact --batch-file <json-path> --json` reads `archcontext.ref-impact-batch-request/v1`
  (`items: [{ id, paths }]`) and returns `archcontext.ref-impact-batch/v1` within an 8 MiB UTF-8
  envelope cap, plus `--base <ref> --head <ref>` checkout-free Git ref impact backed directly by
  `git_oid_map` and `blob_facts` in `code-facts.sqlite` (ADR-0059).

### Read-Only Ownership and Dependency Queries

These queries use the parent-chain owner rule of `refactor scan` (`resolveOwnership`) over the
`HEAD` tree and write nothing.

- `archctx plan` adds `preview.ownershipDelta` (`archcontext.changeset-ownership-delta/v1`) when a
  planned ChangeSet writes a node file (`becameOwned`, `becameContested`, `ownerChanged`,
  `becameUnowned`, up to 50 files each).
- `archctx deps [--from <node>] [--into <node>] [--import-node-limit <n>] [--edge-limit <n>]`
  returns `archcontext.capability-dependencies/v1`. Each owner rolls up to the nearest
  `kind: capability` node on its parent chain. Imports and bounded cross-file `calls`/`references`
  edges (up to 128000 edges) come from the built-in `code-facts.sqlite` store (`web-tree-sitter`
  extraction). Each cell carries `declared` and `relationIds`. When `code-facts.sqlite` is missing,
  stale, or unreadable, `deps` fails closed with `AC_CODE_FACTS_UNAVAILABLE`.
- `projection run` in `check` and `plan` mode adds `architectureDebt` (`undeclared-dependency`
  entries computed from the same import read over the worktree with no extra store sync).
- `debt [--changed-path <path>]...` returns `archcontext.architecture-debt/v1` in process.
  Edit-time reads measure source ownership, prose anchors (`docs anchors`), and state machine anchors;
  `complete` adds repository-wide dependency, flow, and practice enforcement evidence. See
  `docs/runbooks/architecture-debt.md`.

### Pull Request Architecture Slice

`archctx projection slice --base <ref> [--changed-path <path>...] [--format json|markdown]`
compares capability diagrams and declared entrypoint rows from the committed merge base and HEAD.
The default JSON envelope carries `archcontext.projection-slice/v1` (`baseSha`, `mergeBase`,
`headSha`, `changed`, affected capability excerpts, and combined `## Architecture slice` Markdown).
Equivalent slices report `Architecture slice unchanged`. The command requires a clean tracked
checkout and a ready built-in `code-facts.sqlite` store (`AC_CODE_FACTS_UNAVAILABLE` when missing
or stale) and runs in process without writing the worktree, model, or store.

### Public Failure Boundaries

Runtime operation failures carry registered `code`, `action`, `reasonCode`, and bounded own-data
`details`. Explicit refusals select their policy at the producer; diagnostic messages never select a
reason. Unknown exceptions normalize to `AC_UNCLASSIFIED_FAILURE`.

A killed ChangeSet has no automatic recovery. While a `.archctx-backup` file is in the worktree,
`init`, `sync` and every ChangeSet plan and apply refuse with `changeset-interrupted` and name the
backups; an operator resolves them by hand.

Stateless read commands (`resolve`, `docs anchors`, `flows check`, `deps`, `checkpoint`, `freshness`,
`verify`, `export native`) execute in process against Git YAML and read-only `code-facts.sqlite`.
`flows check` and `projection freshness` may refresh `code-facts.sqlite` when invoked for freshness
checks (ADR-0056); `verify` and `docs anchors` never mutate `code-facts.sqlite`.

The ordinary `checkpoint` reads debt in process. The CLI routes `checkpoint --verify-green`
and `debt --delta` through the singleton host. When a projection manifest exists, green
verification requires a successful sync check carrying explicit freshness evidence.
A failed check propagates its error. Without a baseline, intent verification still works.

## Release State

- **Current Workspace Version**: `0.25.0` (`archctx` CLI package and staged `archctx-contracts` schema/contract package; `@archcontext/contracts` remains `private: true` source authority, staged via `scripts/contracts-release-stage.mjs` per ADR-0034).
- **Code Facts Engine**: `provider: "builtin"`, `extractionVersion: 5`, grammars `@vscode/tree-sitter-wasm@0.3.1` (`tree-sitter-{typescript,tsx,javascript,python,go,rust}.wasm`) with optional platform-scoped native Rust kernel pilot (`native/darwin-arm64/libarchctx_kernel.dylib`, ABI `archctx-kernel-v2`, verified WASM fallback on other platforms per ADR-0059 §4.3), content-addressed `blob_sha256` L1 store (`code-facts.sqlite`) + Git-blob `git_oid_map`.
- **Retired Surfaces & Legacy Paths**:
  - `@colbymchenry/codegraph` and `packages/local-runtime/codegraph-adapter/` deleted (ADR-0059 S5).
  - 4-stage SQLite Hybrid Ledger promotion state machine (`yaml -> dual -> ledger-shadow -> ledger-authoritative`) retired; `.archcontext/` YAML is sole declarative authority and `<stateRoot>/repositories/` SQLite files (`local-cache-v2.sqlite`, `code-facts.sqlite`) are discardable local caches/indexes.
  - GitHub App Governance Bridge, Cloudflare Workers/D1 cloud control plane, SaaS entitlement/billing, and ChatGPT Secure MCP Tunnel retired (`ADR-0053`, cloud snapshots archived under `docs/verification/archive/cloud-v1/`).

## Acceptance Examples (Given / When / Then)

- **Given** 一个从单体演进到含多边界模块的仓库，**When** 开发者执行 `archctx index seed` 与 `archctx refactor scan`，**Then** 内置 `web-tree-sitter` 引擎基于 `blob_sha256` 提取导入/调用边并在工作区零写入的前提下识别循环依赖、越界依赖与未归属路径。
- **Given** 任务中某迁移完成、旧路径仅剩内部调用方，**When** Agent 执行 `archctx refactor decide` 并提交 `.archcontext/refactor-decisions/*.json`，**Then** 即使删除 `<stateRoot>/repositories/` 下全部 SQLite 缓存文件，仓库中声明的节点、关系与决策仍完整保留并在新 worktree 中 100% 复现。
- **Given** 多 worktree 并发修改不同模块，**When** 各 worktree 只读查询 `code-facts.sqlite` 或提交各自的 `.archcontext/` YAML 变更，**Then** 相同内容的文件共享同一 `blob_sha256` AST 行集，无锁竞争、无 B-tree 页复制、无工作区脏文件。
