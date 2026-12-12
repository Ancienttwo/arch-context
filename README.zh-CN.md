# ArchContext

[English](README.md) | [简体中文](README.zh-CN.md)

> 写代码，架构师随时待命。

ArchContext 是面向 Coding Agent 的本地优先架构控制循环。任务开始前，它编译架构上下文。任务进行中，它度量结构压力与架构债务。证据足够时，它要求重构。任务完成前，它核对代码、架构模型与生成文档是否一致。

全部在本机运行。ArchContext 不需要云账号、订阅或 LLM provider。

## 安装

```bash
npm install -g archctx@latest
archctx doctor
```

- Node.js `>=22.22 <27`。
- 一个包，一个命令：`archctx`。包内含 CLI 与 `archctxd` 守护进程。
- 必须在 Git worktree 内运行。在 worktree 之外，命令以 `AC_REPO_NOT_FOUND`（`git-worktree-required`）失败。

## 快速开始

```bash
cd /path/to/my-repo
archctx init --name "My App"     # 在 .archcontext/ 下写入模型
archctx index seed               # 建立本地 code-facts 存储
archctx sync                     # 渲染生成的架构文档
archctx prepare --task "Add CSV export"
# ... 修改代码 ...
archctx check --changed src/export.ts
archctx complete
archctx daemon stop
```

请提交 `.archcontext/`。它是架构模型本身，任何缓存都无法重建它。

## Agent 控制循环

| 阶段 | 命令 | 结果 |
|---|---|---|
| 修改前 | `archctx prepare --task "<task>"`、`archctx context --path <file>` | 任务上下文：posture、相关节点、约束、压力 |
| 修改中 | `archctx check --changed <paths...>`、`archctx checkpoint --changed-path <path>` | 变更路径的归属、债务与 practice 发现 |
| 模型变更 | `archctx plan` → `archctx apply --approved` | 对 `.archcontext/` 与生成文档的一次原子 ChangeSet |
| 提 PR 前 | `archctx check --base origin/main --slice`、`archctx verify --base origin/main` | 组合检查，以及该 diff 的架构切片 |
| 完成前 | `archctx complete` | 基于 HEAD、模型与 code facts 的最终审查 |

Agent 可以通过 [`skills/`](skills/) 中的 skill 走同一个循环。`archctx hooks install --host codex|claude|generic` 输出一份 host hook 配置，每次编辑后运行 `archctx hook checkpoint`。它不写任何文件，需要你自己把配置加到 host 中。

## 命令地图

`archctx help` 列出全部命令。`archctx <command> --help` 只显示用法，没有副作用。输出为 JSON envelope（`archcontext.envelope/v1`）。

| 领域 | 命令 |
|---|---|
| 模型 | `init`、`validate`、`model validate\|resolve\|export\|history\|show`、`resolve`、`hash`、`plan`、`apply`、`manifest` |
| Code facts | `index seed`、`deps`、`flows check`、`state-machines check`、`constraints check` |
| 重构雷达 | `scan`、`decide`、`refactor scan\|simulate\|verify`、`recommendations`、`debt`、`impact`、`history` |
| 文档投影 | `sync`、`docs drift\|plan\|apply\|anchors`、`projection freshness\|snapshot\|publish\|publish-status\|verify-pr` |
| Practices | `practices list\|show\|validate\|sources\|waive\|waivers\|checkpoint` |
| Agent host | `hooks install\|status\|remove\|doctor`、`hook checkpoint`、`export native` |
| 运行时 | `doctor`、`paths`、`status`、`daemon stop`、`update --check`、`explore start --foreground`、`capabilities` |

## 工作原理

- **唯一真源。** `.archcontext/` 下的 YAML（模型、manifest、policies、重构决策）与 `docs/adr/` 是唯一的声明式真源。所有写入都经过 ChangeSet：fail-closed 的 plan、显式批准、digest 校验与原子 apply。
- **内置 code facts。** `web-tree-sitter` 引擎为 TypeScript、TSX、JavaScript、Python、Go 与 Rust 提取导入、调用与声明。事实以 blob SHA-256 为键，存于每个仓库一份、所有 worktree 共享的 `code-facts.sqlite`。工作区不写入任何文件。
- **可丢弃的缓存。** state root（`archctx paths` 可查看）下的 SQLite 文件都是缓存。删除它们不会丢失任何节点、关系或决策。
- **只读路径。** `resolve`、`deps`、`flows check`、`checkpoint`、`verify`、`docs anchors`、`projection freshness` 与 `export native` 在进程内运行，不启动守护进程。
- **单一守护进程。** 需要运行时状态的命令会按需为每个 state root 启动一个 `archctxd`。空闲 15 分钟或执行 `archctx daemon stop` 时它会退出。

## 生成的架构文档

ArchContext 从模型把文档渲染到 `docs/architecture/`。profile 决定输出内容：模块页、Mermaid、Structurizr 与 LikeC4 图、架构历史以及 agent-context 区块。`docs/architecture/.projection-manifest.json` 记录每个输出的 digest。

- `ARCHCONTEXT:generated` 标记内的文本由生成器拥有。标记外的文本属于人类，会被保留。
- 两个 profile：`default`（每个节点一页）与 `repo-harness/v1`（每个 capability 一页，供 [repo-harness](https://github.com/aimpact-inc/repo-harness) 使用）。
- `archctx projection publish` 是 writer 模式。它在远端 base 上渲染，并维护一个滚动更新的 `archctx/projection` pull request。`archctx projection verify-pr` 证明这类 PR 只改动了生成内容。

## 隐私与网络

- 默认不出网。ArchContext 不会在缓存、账本或错误 envelope 中保存源码正文、原始 diff、prompt、模型输出或 secret。
- 只有三个出站通道：Context7 文档查询（`archctx docs resolve|pin|fetch --allow-network`）、npm 更新检查，以及 `archctx projection publish`。
- `ARCHCONTEXT_EGRESS_MODE=local-only` 会封锁这三个通道。
- Practice 资产随包发布，可离线使用。仓库级 overlay 位于 `.archcontext/practices/`。

## 开发本仓库

```bash
bun install
bun test
bun run verify
```

| 包 | 职责 |
|---|---|
| `packages/contracts` | 契约类型与 JSON Schema（以 `archctx-contracts` 发布） |
| `packages/core` | 纯领域逻辑：模型、changeset、分析、投影 |
| `packages/local-runtime` | Code facts、存储、守护进程宿主、出站准入 |
| `packages/surfaces` | `archctx` CLI |

## 文档

- [`docs/spec.md`](docs/spec.md)：产品规格与发布状态。
- [`docs/runbooks/`](docs/runbooks/)：运维手册，例如 [投影](docs/runbooks/architecture-documentation-projections.md)、[projection writer](docs/runbooks/projection-writer.md)、[code facts 就绪](docs/runbooks/code-facts-readiness.md)、[practice 资产](docs/runbooks/practice-assets-v1.md)、[故障排查](docs/runbooks/troubleshooting.md)。
- [`docs/adr-index.md`](docs/adr-index.md)：架构决策。
- [`docs/architecture/archimap.html`](docs/architecture/archimap.html)：本仓库自身的架构地图。
