# PRD: ArchContext v0.21 — 全局单例守护进程、架构意图契约与增量漂移诊断重构

> **Slug**: archctx-singleton-intent-drift
> **Created**: 2026-12-10 08:15
> **Updated**: 2026-12-10 08:15
> **Baseline**: `origin/main@4732dc7`（`archcontext@0.20.0`）
> **Source Spec**: `docs/spec.md`
> **Tier**: standard

## AI Quick-Read Card

- **Problem**: `archctx@0.20.0` 已通过 ADR-0059 落地 `web-tree-sitter` + `blob_sha256` 代码事实引擎，但存在四大结构缺口：(1) `runtime-state-paths` 按每个 Worktree 独立启动 `archctxd`，多项目 × 多 Worktree 并发（如 3 仓库 × 6 Worktree = 18 进程）内存膨胀至 3GB+；(2) 缺少将用户业务/部署意图（如 Cloudflare Serverless 低成本部署）编译为静态红线与 Agent 护栏的 `IntentProfile` 层；(3) 违规输出偏架构师术语罗列，缺乏面向外部 Coding Agent 的行级 Git Diff 归因与修复后自动灭灯闭环；(4) 内部遗留 36 个碎片包、四态 SQLite Hybrid Ledger（2,908 行单文件）、`refactor` v1/v2 双轨与 `codegraph-adapter` 兼容壳。
- **Users**: 不具备专业软件架构背景的 Vibe/Web Coding 开发者（间接受益人）；代表用户执行编码与重构的外部 Coding Agent（Claude Code、Codex、Antigravity、Pi，直接消费者）；`repo-harness` 控制台（状态透传方）。
- **Platform**: TypeScript + Bun/Node（`>=22.22 <27`）+ `node:sqlite` WAL + `web-tree-sitter` WASM；本机全局单例守护进程（Unix Domain Socket / Windows Named Pipe）。
- **P0 surface**: 全局单例 `archctxd`（`stateRoot/daemon/`）、`IntentProfileV1`（`.archcontext/manifest.yaml#intent`）、`ContractDriftPacketV1`（契约微分与行级归因包）、Git YAML 唯一声明权威收敛与 36 子包整合。
- **Core metric**: 18 个并发活跃 Worktree 下全局仅 1 个 `archctxd` 进程，常驻 RSS `< 140 MB`；单次增量契约比对耗时 `< 50 ms` 且 LLM Token 消耗 `= 0`；Agent 修复并更新投影后红灯 `100%` 自动熄灭。
- **Hard constraint**: 后台持续比对严禁调用任何 LLM（零 Token）；云端代码内容上传数 `= 0`；`.archcontext/model/` YAML 为唯一声明态架构权威，SQLite 仅做可随时删库重建的派生缓存。
- **Key risk**: 从 Worktree 级守护进程切换为本机全局单例时，多仓库路径路由、工作树删除后的句柄回收与单写者文件锁需保持跨平台（macOS/Linux/Windows）隔离。
- **Unknowns**: 内置 `IntentProfile` 首发预设集合边界（建议首批冻结 4 个高频模板：`cloudflare-serverless-low-cost`、`vercel-edge-stateless`、`local-first-desktop`、`monolith-sqlite-simple`）。
- **Acceptance scenarios**: 切片 A1–A5 全部通过 `bun run verify`、`bun run pin:projection`、`bun run pin:cli` 及 18-worktree 并发内存基准测试。
- **Suggested next step**: 按本 PRD 拆解 Issue A1–A5，完成后发布 `archctx@0.21.0` 与 `archctx-contracts@0.21.0` 供 `repo-harness` 第二阶段重构接入。

## Problem

`archctx` 的初心是做开发者背后的“隐性架构师”：在开发过程中零手动介入地监测架构漂移、发现重构时机，并把诊断喂给 Coding Agent 完成代码解耦与架构文档更新闭环。审计 `main@4732dc7`（6.7 万行生产 TS 源码）发现当前实现与该目标之间存在四处核心断层：

1. **进程模型错位导致多 Worktree 内存线性爆炸**：`packages/local-runtime/runtime-state-paths/src/index.ts` 将 `archctxd.json` 与 `archctxd.lock` 绑定在 `repositories/<repo>/worktrees/<ws>/` 下。尽管 `code-facts.sqlite` 已按仓库级 `blob_sha256` 共享，但每开一个 Worktree 仍会拉起独立 Node/Bun + WASM 守护进程（单进程约 150–250 MB），3 项目 × 6 Worktree 并发即突破 3 GB。
2. **缺少“业务/部署意图 $\rightarrow$ 架构硬约束”的翻译层**：`packages/core/practice-catalog` 仅覆盖通用工程洁癖（`no-new-cycle`、`dependency-direction` 等 13 项）。普通用户选择架构通常带着明确意图（例如“部署到 Cloudflare Serverless 省服务器成本”），但现有模型无法把这类平台意图自动编译为静态 import/运行时禁令与任务前 Agent 上下文护栏。
3. **全量债表缺乏契约微分、行级归因与双视角载荷**：`ArchitectureDebtReportV1` 罗列静态技术债，未将“本次改动新增的破损红灯（Blocker）”与“历史存量压力黄灯（Advisory）”彻底分离，也未直接绑定触发破损的 Git Diff 行号与白话后果说明，导致前端难以做“天气预报式”极简预警，Agent 修复也缺少精确靶向。
4. **演进期双轨与包碎片化严重**：
   - `packages/core/architecture-ledger/src/index.ts` 单文件 2,908 行维护 ADR-0040 四阶段（`yaml → dual → ledger-shadow → ledger-authoritative`）SQLite 混合权威，与 Git 多 Worktree 协作天然冲突；
   - `packages/local-runtime/runtime-daemon` 膨胀至 13,272 行（83 文件），内含 `refactor` v1/v2 双轨与 1,891 行的 `recommendations.ts`（同 `core/recommendation-engine` 1,938 行跨层割裂）；
   - `packages/local-runtime/codegraph-adapter` 仍保留 30 余个 `CodeGraph*` 重导出别名，`docs/spec.md` 仍停留在 2026-09 的 CodeGraph + Cloudflare SaaS 计费描述；
   - 全仓碎裂为 36 个子目录（15 个不足 200 行），同时 `packages/contracts/src`（12,273 行）包含逾 3,000 行手写命令式 `*-validators.ts`。

### Product Direction

- **Hard Constraints**:
  - 后台契约检测 100% 基于确定性静态分析（`web-tree-sitter` + Git Blob/Tree Diff + 声明式策略引擎），**LLM Token 消耗恒为 0**。
  - 整台宿主机全局仅运行 **1 个共享 `archctxd` 守护进程**，跨仓库、跨 Worktree 共享同一 WASM 语法树解析池与只读 SQLite 连接池。
  - `.archcontext/model/`（Nodes / Relations / Flows）与 Git 内决策文件是唯一声明态权威；删除整个 OS 用户数据目录后执行 `archctx sync` 必须无损重建全部本地状态。
- **Recommended Defaults**:
  - 空闲 15 分钟无 RPC 请求时，`archctxd` 自动优雅退出释放内存；下次 CLI / Hook / 控制台请求到达时毫秒级按需自启。
  - 默认只对 `base_sha..worktree` 新增违规亮红灯（exit non-zero / UI Blocker），存量债务降级为黄灯（Advisory）。
- **Freedoms**:
  - 具体 `schema-kit` 内部组合子 API 设计可在保持 JSON Schema 产物字节兼容的前提下自由简化。

### Feasibility Boundary

- **Confirmed**:
  - `packages/local-runtime/code-facts-store` 已按 `(blob_sha256, language, extractor_version)` 建表，同一仓库多个 Worktree 间未修改文件天然 100% 命中同一行集，无需引入重型 LSP（如 `tsserver`）。
  - `archctx export native` 已证明纯 Git Blob 无状态读取路径完全可行。
- **[UNKNOWN]**:
  - Windows Named Pipe 在高并发多仓库同时触发 `index seed` 时的连接排队上限（需在 `verify:platform` 中补充 18 并发客户端压测确认）。

## Users

### Primary Users

- **外部 Coding Agent（Claude Code / Codex / Antigravity / Pi）**:
  - Need: 在 `prepare` 阶段拿到平台意图硬边界，在 `checkpoint` / 修复阶段拿到精确到文件行号的破损归因、一跳影响面与确定性复验命令。
  - Success signal: 单轮修复即可消除架构红灯并同步更新 `.archcontext/model` 与架构投影文档，无需人类手动指路。

### Secondary Users

- **Vibe / Web Coding 开发者（经 `repo-harness` 控制台）**:
  - Need: 不看复杂电路板图，3 秒内通过“晴天/红灯”与一句白话解释判断项目架构是否健康，出问题时一键交给 Agent 修。
  - Success signal: 零架构配置手写操作，红灯在 Agent 提交修复并通过复验后自动熄灭。

## Success Criteria

| Metric | Target | Measurement Method | Degradation Threshold |
|---|---:|---|---:|
| 18 并发 Worktree 常驻总内存 (RSS) | `<= 140 MB` | 3 仓库 × 6 Worktree 并发请求后采集唯一 `archctxd` RSS | `180 MB` |
| 单文件变更增量契约微分延迟 (P95) | `<= 50 ms` | `architecture-debt-read-benchmark.ts` 增量单脏文件基准 | `120 ms` |
| 后台监测 LLM Token 消耗 | `0 tokens` | `egress-admission` 网络零出站断言 + 进程零模型调用 | `> 0 tokens` |
| `arch-context` 生产源码总行数 | `<= 46,000 LOC` | 统计 `packages/*/src` 非测试 TS 行数（基线 ~67,000 LOC） | `52,000 LOC` |
| 子包目录数量 | `<= 14 个` | `packages/{contracts,core,local-runtime,surfaces}` 二级模块数（基线 36 个） | `16 个` |

## Acceptance Scenarios

### Scenario 1: 18 Worktree 全局单例共享与内存收敛

- **Given**: 本机注册 3 个代码仓库，每个仓库检出 6 个活跃 Git Worktree（共 18 个 Worktree）。
- **When**: 18 个 Worktree 并发执行 `archctx checkpoint --json` 与 `archctx debt --delta --json`。
- **Then**: 系统仅存在唯一一个 `archctxd` PID（控制文件位于 `<stateRoot>/daemon/archctxd.json`），所有未改动文件命中共享 `blob_sha256` 事实缓存，进程峰值 RSS `<= 140 MB`。
- **Machine-checkable evidence**: 新增 `packages/local-runtime/host/test/singleton-multi-worktree.test.ts` 断言 `uniqueDaemonPids.size === 1` 且 `rssBytes <= 140 * 1024 * 1024`。

### Scenario 2: 平台意图（Cloudflare Serverless）编译拦截与自动灭灯闭环

- **Given**: 仓库 `.archcontext/manifest.yaml` 声明 `intent.profiles: ["cloudflare-serverless-low-cost"]`。
- **When**: Agent 在 Edge 节点新增 `import { readFileSync } from "node:fs"` 并运行 `archctx checkpoint --json`。
- **Then**: `archctx` 在 50ms 内返回 `status: "red"` 的 `ContractDriftPacketV1`，准确标注新增 import 所在文件与行号、`humanSummary`（“Edge 无服务器节点引入了 Node 本地文件系统依赖，将导致 Cloudflare Workers 部署失败”）及 `agentRepairDirective`；当 Agent 改用 KV/R2 Port 并复跑 `checkpoint` 后，返回 `status: "green"`，红灯自动熄灭。
- **Machine-checkable evidence**: `packages/core/analysis/test/intent-profile-drift.test.ts` 覆盖 `red -> repair -> green` 全链路快照。

### Scenario 3 (negative): 严禁后台 LLM 调用、严禁双权威漂移与严禁残留 CodeGraph 兼容层

- **Given**: 生产构建后的 `archctx` tarball 安装在无外网环境，且手动删除 `<stateRoot>/repositories/` 下全部 SQLite 文件。
- **When**: 执行 `archctx projection check`、`archctx debt` 与 `archctx export native --worktree`。
- **Then (must NOT)**: 不得发起任何网络/LLM 请求，不得因 SQLite 重建丢失任何已声明架构节点/关系/决策，代码库中不得再存在 `codegraph-adapter` 或 `CodeGraph*` 导出符号。
- **Machine-checkable evidence**: `node scripts/packaged-cli-smoke.mjs` 与 `rg "CodeGraphAdapter|codegraph-adapter" packages/` 返回空集。

## Non-goals

- 不引入 `tsserver` / Rust Analyzer 等重型全项目类型检查 LSP 常驻进程。
- 不将 `archctx` 用 Rust 或 Go 重写（保留现有 TypeScript + `web-tree-sitter` WASM 单包分发优势）。
- 不提供任何 Web/GUI 架构配置文件编辑器（一切声明变更仅经代码库 ChangeSet 与 Git PR 完成）。
- 不恢复任何 Cloud Control Plane、GitHub App Check 发布或 SaaS 计费逻辑。

## Module Behaviors (P0)

### Module 1: 全局单例宿主与共享代码事实池（`@archcontext/local-runtime/host` & `code-facts`）

- **Purpose**: 以机器级单进程承载多仓库、多 Worktree 的增量 AST 提取与契约比对请求。
- **Hard Constraints**: `daemonControlPaths` 固定在 `<stateRoot>/daemon/`；请求体显式携带 `(repositoryAnchor, workspaceRoot)`；每个仓库仍保持独立的 `<stateRoot>/repositories/<repoId>/code-facts.sqlite`，由单例进程按 LRU 池化只读/单写句柄。
- **Recommended Defaults**: 最大同时打开 SQLite 句柄数 `16`，WASM Grammar 单例常驻复用，空闲超时 `900_000 ms`（15 分钟）自动退出。
- **Normal path**: CLI / Hook / `repo-harness` 连接全局 Socket $\rightarrow$ 命中内存/SQLite `git_oid_map` $\rightarrow$ 仅对工作树脏文件做内存 `web-tree-sitter` 提取 $\rightarrow$ 返回微分结果。
- **Failure path 1**: Socket 陈旧或守护进程已休眠退出 $\rightarrow$ 客户端抢占 `archctxd.lock` 原子拉起新单例并重连。
- **Failure path 2**: 某个 Worktree 目录已被 `git worktree remove` 删除 $\rightarrow$ 守护进程检测到路径不存在后立即释放对应内存游标，不阻塞其他仓库。
- **States**: `Hibernated` | `Starting` | `Ready` | `Draining`。
- **Dependencies**: `@archcontext/contracts`, `node:sqlite`, `web-tree-sitter`。
- **Open decisions**: None。

### Module 2: 架构意图配置清单编译器（`IntentProfile` in `@archcontext/core/domain`）

- **Purpose**: 将非架构师用户的部署/成本/形态意图编译为静态语法约束和 Agent 上下文提示词。
- **Hard Constraints**: Profile 资产必须是纯静态带版本 YAML（随 npm 包分发，支持 `.archcontext/practices/` 覆盖），严禁包含可执行脚本或网络拉取。
- **Recommended Defaults**: 首批内置 4 套 Profile：
  1. `cloudflare-serverless-low-cost`：禁止 `node:fs`、`node:net`、`node:child_process`、原生 `.node` 插件及进程级可变单例导出；强制无状态入口契约。
  2. `vercel-edge-stateless`：Edge 路由层禁止 Node 专属模块与重型 ORM 直连。
  3. `local-first-desktop`：禁止未显式经 `egress-admission` 声明的外网遥测/上传调用；核心逻辑与平台壳分离。
  4. `monolith-sqlite-simple`：禁止跨层循环引用与在 UI/路由层直接拼接 SQL，保持 `routes -> domain -> store` 单向分层。
- **Normal path**: 读取 `manifest.yaml#intent` $\rightarrow$ 展开为 `ForbiddenImports`、`LayerRules`、`TopologyConstraints` 与 `PrepareGuidanceBullets`。
- **Failure path 1**: 声明了未知 Profile ID $\rightarrow$ fail-closed 返回 `UNKNOWN_INTENT_PROFILE` 及可选列表。
- **Failure path 2**: Repo Overlay 试图放宽安全隔离键（如执行 shell） $\rightarrow$ 校验拒绝。

### Module 3: 增量契约微分与自动灭灯引擎（`ContractDriftPacketV1` in `@archcontext/core/analysis`）

- **Purpose**: 合并原 `pressure-engine`、`practice-engine`、`refactor-assessment`（仅保留 v2）、`recommendation-engine` 与 `runtime-daemon/src/recommendations.ts`，产出统一微分诊断包。
- **Hard Constraints**: 必须基于 `baseRef`（默认 merge-base with `main`）与当前 Worktree 的结构事实做差集；仅新增违规标记为 `severity: "blocker"`（亮红灯）。
- **Normal path**: 计算 `base..head` 变更文件与符号差集 $\rightarrow$ 归因到具体 Git Diff 行区间 $\rightarrow$ 附带一跳 `ref-impact` $\rightarrow$ 生成 `humanSummary` + `agentRepairDirective` $\rightarrow$ 当 `blockers.length === 0 && projectionFresh` 时输出 `light: "green"`。
- **Failure path 1**: `baseRef` 在浅克隆中不可达 $\rightarrow$ 退回 `HEAD` 与当前未提交工作树做增量比对，并在 `provenance.comparisonScope` 显式标注 `head-to-worktree`。
- **Failure path 2**: `.archcontext/model` 语法损坏 $\rightarrow$ 直接亮红灯 `MODEL_PARSE_FAILURE` 并指向损坏 YAML 行号。

### Module 4: 单一权威存储与契约包整合（`@archcontext/core` & `@archcontext/contracts`）

- **Purpose**: 移除历史双轨、碎片子包与手写校验器膨胀。
- **Hard Constraints**:
  - 彻底删除 `packages/local-runtime/codegraph-adapter` 及所有 `CodeGraph*` 类型别名；
  - 移除 `packages/core/architecture-ledger` 四阶段晋级状态机，仅保留轻量 `changeset-journal`；
  - 移除 `runtime-daemon/src/refactor-verify.ts`（v1），统一至单一重构验证管线；
  - 将 36 个子包合并为 4 个 Workspace 下的 12 个模块，并用 `schema-kit.ts` 声明式生成校验器与 JSON Schema。

## Data Model

```jsonc
{
  "schemaVersion": "archcontext.contract-drift-packet/v1",
  "repositoryId": "repo_8f3a...",
  "worktreePath": "/tmp/app-wt-feat-pay",
  "baseSha": "4732dc7...",
  "headSha": "working-tree",
  "light": "red", // "green" | "yellow" | "red"
  "autoExtinguishReady": false,
  "activeIntents": [
    {
      "id": "cloudflare-serverless-low-cost",
      "title": "Cloudflare Serverless 低成本无状态架构"
    }
  ],
  "blockers": [
    {
      "id": "drift_01",
      "kind": "intent-forbidden-runtime-import", // | "layer-direction" | "new-cycle" | "flow-contract-break" | "projection-stale"
      "visualLens": "topology", // 指导 repo-harness 自动打开哪张局部图: "topology" | "layers" | "sequence"
      "affectedNodes": ["component.edge.checkout-worker"],
      "diffAttribution": {
        "file": "src/workers/checkout.ts",
        "addedLines": [4, 42],
        "offendingSpecifier": "node:fs"
      },
      "blastRadius": {
        "upstreamCallers": ["flow.checkout.submit"],
        "downstreamTargets": []
      },
      "humanSummary": "Checkout 边缘节点引入了本地文件系统模块 (node:fs)，违反 Cloudflare 无服务器低成本部署约束，会导致构建与运行失败。",
      "agentRepairDirective": {
        "why": "Intent profile 'cloudflare-serverless-low-cost' forbids Node filesystem APIs inside runtime-topology edge nodes.",
        "howToFix": "Replace direct node:fs reads in src/workers/checkout.ts with the declared StoragePort (R2/KV adapter), update .archcontext/model if a new binding relation is introduced, and refresh projections.",
        "verifyCommand": "archctx checkpoint --verify-green --json"
      }
    }
  ],
  "advisories": [] // 存量结构压力（黄灯），不阻塞提交，供空闲重构参考
}
```

## Performance Targets

| Target | Number | Measurement Method | Degradation Threshold |
|---|---:|---|---:|
| 全局单例 `archctxd` 冷启动就绪时间 | `<= 180 ms` | Unix Socket / Named Pipe 首次 ping 往返计时 | `350 ms` |
| 单脏文件契约微分（热缓存） | `<= 50 ms` | 修改 1 个 1,000 行 TS 文件后调用 `checkpoint --json` | `120 ms` |
| 18 Worktree 共享守护常驻内存 | `<= 140 MB` | `process.memoryUsage().rss` 压测读数 | `180 MB` |
| 注入 Agent 的 Context Packet 体积 | `<= 12,288 Bytes` | `contextBudgetBytes` 硬上限断言 | `12,288 Bytes` |

## Known Unknowns

| Item | Impact | Resolution Path | Owner |
|---|---|---|---|
| [UNKNOWN] Windows Named Pipe 18 Worktree 并发锁竞争耗时 | 影响 Windows 宿主超时阈值设定 | 在 Slice A1 的 `verify:platform` 矩阵跑 Windows CI 实测并标定退避参数 | Maintainer |

## Developer Handoff

You are implementing this PRD across five ordered slices (`A1` → `A5`):

- **Build first**:
  - **Slice A1（清理遗留与单一事实源收敛）**：删除 `packages/local-runtime/codegraph-adapter` 及全仓 `CodeGraph*` 别名；重写 `docs/spec.md` 对齐本地优先现状并归档 `docs/verification/` 过期云端快照；移除 `architecture-ledger` 四态晋级逻辑，固化 Git `.archcontext/model/` 唯一权威。
  - **Slice A2（本机全局单例 `archctxd` 与共享缓存池）**：改造 `runtime-state-paths` 将守护进程控制文件上移至 `<stateRoot>/daemon/`，实现多仓库/多 Worktree 路由、LRU SQLite 连接池与 15 分钟空闲休眠。
  - **Slice A3（`IntentProfileV1` 与 `ContractDriftPacketV1`）**：在 `core/domain` 实现意图配置清单编译器（内置首批 4 套 Profile），合并 `refactor` v1/v2 与跨层 `recommendations.ts`，输出带行级 Git Diff 归因、`visualLens` 与双视角载荷的 `ContractDriftPacketV1`。
  - **Slice A4（36 子包合并与声明式 `schema-kit` 收敛）**：将 36 个碎片包合并为 `contracts / core / local-runtime / surfaces` 下 12 个模块，用 `schema-kit` 替换手写 `*-validators.ts`。
  - **Slice A5（契约冻结与发版）**：更新 golden pins，发布 `archctx@0.21.0` 与 `archctx-contracts@0.21.0`。
- **Do not reinterpret**: 严禁在 `archctx` 后台进程引入任何 LLM 调用；严禁回退到每 Worktree 一进程。
- **You may improve**: 单例守护进程的内部 RPC 批处理协议与 SQLite 预编译语句缓存策略。
- **Verify with**: `bun run verify`、`bun run pin:projection`、`bun run pin:cli`、`bun run e2e:local-product-tarball`。

### Acceptance Scripts

1. `bun run typecheck && node scripts/package-boundary-audit.mjs`
2. `bun run verify:platform && bun test packages/local-runtime/host/test/singleton-multi-worktree.test.ts`
3. `bun run verify && bun run preflight:contracts:npm && bun run preflight:archctx:npm`
