# architecture/context 架構文檔

<!-- BEGIN ARCHCONTEXT:generated target="projection_target.entity.capability-architecture-context" rendererVersion="archcontext.docs-renderer/v6" outputDigest="sha256:fe0a90a306818ac178205be5d8b45be08368b010a152b1cc51f83df6ecf2d950" -->
> **狀態**:`active`
> **Capability ID**:`capability.architecture.context`(kind `capability`)
> **Matched Prefixes**:`packages/**/src/**`
> **Local Contracts**:`AGENTS.md`、`CLAUDE.md`
> **事實優先級**:倉庫當前狀態 > 本文檔機器區 > 本文檔人工區。機器區(引言、§1、§2)由 ArchContext 從架構模型與源碼度量投影生成,手改會在下次投影被覆蓋。本文檔不記錄出處;本次投影所驗證的 commit 見 `docs/architecture/.projection-manifest.json`。

Keeps product and architecture intent available to coding agents.

## 1. P1:能力架構地圖

### 1.1 架構圖

```mermaid
flowchart LR
  p1_capability_architecture_context_d82fe06a["Architecture Context"]:::component
  p1_component_architecture_context_core_application_8edab11b["Application Control Loop"]:::component
  p1_component_architecture_context_core_architecture_delta_4d719c08["Architecture Delta"]:::component
  p1_component_architecture_context_core_architecture_domain_29cf2d22["Architecture Domain"]:::component
  p1_component_architecture_context_core_architecture_ledger_248e87de["Architecture Ledger"]:::component
  p1_component_architecture_context_core_changeset_engine_2bed514f["ChangeSet Engine"]:::component
  p1_component_architecture_context_core_context_compiler_95b39da0["Context Compiler"]:::component
  p1_component_architecture_context_core_module_statistics_8c73f017["Module Statistics"]:::component
  p1_component_architecture_context_core_policy_engine_9bd2938f["Policy Engine"]:::component
  p1_component_architecture_context_core_practice_catalog_8597299c["Practice Catalog"]:::component
  p1_component_architecture_context_core_practice_engine_d354078b["Practice Engine"]:::component
  p1_component_architecture_context_core_pressure_engine_5893cda8["Pressure Engine"]:::component
  p1_component_architecture_context_core_recommendation_engine_bb326e86["Recommendation Engine"]:::component
  p1_component_architecture_context_core_refactor_assessment_3ccf5012["Refactor Assessment"]:::component
  p1_component_architecture_context_core_refactor_decision_d3de1854["Refactor Decision"]:::component
  p1_component_architecture_context_core_retrieval_3cb3b2c1["Retrieval"]:::component
  p1_component_architecture_context_core_review_engine_f590debf["Review Engine"]:::component
  p1_component_architecture_context_core_state_machine_engine_34cf32ca["State Machine Engine"]:::component
  p1_component_architecture_context_local_runtime_egress_admission_279f8a51["Egress Admission"]:::component
  p1_component_architecture_context_local_runtime_explorer_server_52082528["Explorer Server and Session"]:::component
  p1_component_architecture_context_local_runtime_external_documentation_cb71400c["External Documentation Service"]:::component
  p1_component_architecture_context_local_runtime_local_store_sqlite_cd341e9b["SQLite Local Store"]:::component
  p1_component_architecture_context_local_runtime_projection_paths_f737d52b["Projection Paths"]:::component
  p1_component_architecture_context_local_runtime_projection_service_5fe94894["Architecture Projection Service"]:::component
  p1_component_architecture_context_local_runtime_public_entrypoints_cc659d30["Local Runtime Public Entrypoints"]:::component
  p1_component_architecture_context_local_runtime_recommendations_0ebeafe6["Recommendations and Refactor Service"]:::component
  p1_component_architecture_context_local_runtime_rpc_client_4a0f2fbb["Singleton Host Client"]:::component
  p1_component_architecture_context_local_runtime_rpc_server_90daf412["Singleton Host Server and Protocol"]:::component
  p1_component_architecture_context_local_runtime_runtime_daemon_edb1d9b0["Runtime Daemon"]:::component
  p1_component_architecture_context_local_runtime_runtime_state_paths_13691514["Runtime State Paths"]:::component
  p1_component_architecture_context_projection_renderer_53dbb119["Architecture Documentation Renderer"]:::component
  p1_component_architecture_context_surfaces_cli_c2747804["CLI"]:::component
  p1_module_architecture_context_contracts_c9d1ed3f["Contracts Workspace"]:::component
  p1_module_architecture_context_core_2f786c1e["Core Workspace"]:::component
  p1_module_architecture_context_local_runtime_d4d4d218["Local Runtime Workspace"]:::component
  p1_module_architecture_context_sdk_fd31fb56["SDK Workspace"]:::component
  p1_module_architecture_context_surfaces_7bec6277["Surfaces Workspace"]:::component
  p1_module_architecture_context_tooling_d6655cd5["Repository Tooling"]:::component
  p1_component_architecture_context_surfaces_cli_c2747804 -->|"Use the shared state path authority in the fast hook client"| p1_component_architecture_context_local_runtime_runtime_state_paths_13691514
  p1_component_architecture_context_local_runtime_explorer_server_52082528 -->|"Request authoritative projection and delta through daemon callbacks without moving cache or ledger ownership"| p1_component_architecture_context_local_runtime_runtime_daemon_edb1d9b0
  p1_component_architecture_context_local_runtime_external_documentation_cb71400c -->|"Open repository sessions and execute approved pins under the daemon writer and recovery guard"| p1_component_architecture_context_local_runtime_runtime_daemon_edb1d9b0
  p1_component_architecture_context_local_runtime_runtime_daemon_edb1d9b0 -->|"Use the same generated projection path guard"| p1_component_architecture_context_local_runtime_projection_paths_f737d52b
  p1_component_architecture_context_local_runtime_local_store_sqlite_cd341e9b -->|"Resolve runtime storage partitions and re-export the existing public state-path contract"| p1_component_architecture_context_local_runtime_runtime_state_paths_13691514
  p1_capability_architecture_context_d82fe06a -->|"Project the accepted architecture model into documentation"| p1_component_architecture_context_projection_renderer_53dbb119
  p1_component_architecture_context_local_runtime_projection_service_5fe94894 -->|"Render deterministic documentation and agent context using daemon-owned inputs"| p1_component_architecture_context_projection_renderer_53dbb119
  p1_component_architecture_context_local_runtime_public_entrypoints_cc659d30 -->|"Expose the singleton host client through the host entrypoint"| p1_component_architecture_context_local_runtime_rpc_client_4a0f2fbb
  p1_component_architecture_context_local_runtime_public_entrypoints_cc659d30 -->|"Expose the shared host protocol#44; lock and lifecycle controls"| p1_component_architecture_context_local_runtime_rpc_server_90daf412
  p1_component_architecture_context_local_runtime_public_entrypoints_cc659d30 -->|"Re-export the daemon facade and its egress status through the package root barrel"| p1_component_architecture_context_local_runtime_runtime_daemon_edb1d9b0
  p1_component_architecture_context_local_runtime_recommendations_0ebeafe6 -->|"Transition recommendation lifecycle status#44; build feedback and aggregate lifecycle metrics from the frozen recommendation engine"| p1_component_architecture_context_core_recommendation_engine_bb326e86
  p1_component_architecture_context_local_runtime_recommendations_0ebeafe6 -->|"Classify refactor scans and evaluate verify resolutions against the frozen refactor assessment engine"| p1_component_architecture_context_core_refactor_assessment_3ccf5012
  p1_component_architecture_context_local_runtime_recommendations_0ebeafe6 -->|"Resolve ledger scope#44; writer#44; clock#44; short digest and the non-journal append callback without moving writer or ledger scope ownership"| p1_component_architecture_context_local_runtime_runtime_daemon_edb1d9b0
  p1_component_architecture_context_local_runtime_rpc_client_4a0f2fbb -->|"Use the singleton protocol and connection metadata to dispatch workspace requests"| p1_component_architecture_context_local_runtime_rpc_server_90daf412
  p1_component_architecture_context_local_runtime_rpc_server_90daf412 -->|"Resolve host connection#44; lock and repository storage paths"| p1_component_architecture_context_local_runtime_runtime_state_paths_13691514
  p1_component_architecture_context_local_runtime_rpc_server_90daf412 -->|"Dispatch authorized operations to the repository daemon"| p1_component_architecture_context_local_runtime_runtime_daemon_edb1d9b0
  p1_component_architecture_context_local_runtime_runtime_daemon_edb1d9b0 -->|"Compose Explorer session lifecycle and send committed projection and authority invalidations"| p1_component_architecture_context_local_runtime_explorer_server_52082528
  p1_component_architecture_context_local_runtime_runtime_daemon_edb1d9b0 -->|"Compose external documentation operations using the existing provider#44; store and writer ports"| p1_component_architecture_context_local_runtime_external_documentation_cb71400c
  p1_component_architecture_context_local_runtime_runtime_daemon_edb1d9b0 -->|"Delegate typed documentation operations and preserve explicit approval for writes"| p1_component_architecture_context_local_runtime_projection_service_5fe94894
  p1_component_architecture_context_local_runtime_runtime_daemon_edb1d9b0 -->|"Compose recommendation lifecycle and refactor scan/record/verify orchestration#44; and evaluate review dependency constraints in the completion gate"| p1_component_architecture_context_local_runtime_recommendations_0ebeafe6
  p1_module_architecture_context_sdk_fd31fb56 -->|"Validate stateless native-context and model-snapshot receipts against shared contracts"| p1_module_architecture_context_contracts_c9d1ed3f
  p1_component_architecture_context_surfaces_cli_c2747804 -->|"Use the same generated projection path guard"| p1_component_architecture_context_local_runtime_projection_paths_f737d52b
  classDef actor fill:#111827,color:#ffffff,stroke:#f9fafb,stroke-width:2px
  classDef component fill:#075985,color:#ffffff,stroke:#bae6fd,stroke-width:2px
  classDef datastore fill:#3f6212,color:#ffffff,stroke:#d9f99d,stroke-width:2px
  classDef external fill:#7c2d12,color:#ffffff,stroke:#fed7aa,stroke-width:2px
```

- Proof: `proven` (`sha256:78388fd97e86b2740a7c2411292f445bd99ca8f8e3f90bf4167f01eca28ede8a`).
- Semantic nodes: `38`; declared relations: `22`.

### 1.2 模組職責表

| 宣告入口 | 錨點 | 職責 |
| --- | --- | --- |
| `entrypoint.architecture-context.projection-service` | `packages/local-runtime/host/runtime-daemon/src/projection-service.ts#renderArchitectureDocsProjectionFromInputs` | `sink.architecture-context.render` → `packages/core/projection/src/index.ts#renderArchitectureDocumentationProjection` |
| `entrypoint.architecture-context.daemon` | `packages/local-runtime/host/runtime-daemon/src/index.ts#completeTaskProjectionDrift` | `sink.architecture-context.render-daemon` → `packages/core/projection/src/index.ts#renderArchitectureDocumentationProjection` |

### 1.3 規模信號

- 規模量級:`200–500` 個文件 / `50k–100k` 行
- 匹配前綴:`packages/**/src/**`
- 排除前綴:`packages/**/test/**`
- 推導:掃描 `source.include` 減 `source.exclude`,跳過 `.git/` 與 `node_modules/`,再按 1–2–5 階梯分桶。精確計數不入本文檔:量級足以回答「這個能力有多大」,而逐行計數會讓覆蓋範圍內任何一次源碼改動都改寫本文檔。

### 1.4 依賴邊界

出向關係:

- `calls` → `component.architecture-context.projection-renderer` — Project the accepted architecture model into documentation

入向關係:

- 無。

### 1.6 架構決策 (ADR)

- [Agentic Architecture Control Loop](../../../adr/ADR-0001-agentic-architecture-control-loop.md) (`ADR-0001-agentic-architecture-control-loop`)
- [SQLite Local Store](../../../adr/ADR-0004-sqlite-local-store.md) (`ADR-0004-sqlite-local-store`)
- [Single-writer Runtime Daemon](../../../adr/ADR-0005-single-writer-runtime-daemon.md) (`ADR-0005-single-writer-runtime-daemon`)
- [CLI and MCP as Thin Adapters](../../../adr/ADR-0006-cli-and-mcp-thin-adapters.md) (`ADR-0006-cli-and-mcp-thin-adapters`)
- [Structured Architecture Source of Truth](../../../adr/ADR-0007-structured-architecture-source-of-truth.md) (`ADR-0007-structured-architecture-source-of-truth`)
- [Declared / Observed / Verified](../../../adr/ADR-0008-declared-observed-verified.md) (`ADR-0008-declared-observed-verified`)
- [Target State vs Migration State](../../../adr/ADR-0009-target-state-vs-migration-state.md) (`ADR-0009-target-state-vs-migration-state`)
- [Compatibility Code Requires Contract](../../../adr/ADR-0010-compatibility-code-requires-contract.md) (`ADR-0010-compatibility-code-requires-contract`)
- [Architecture Intervention](../../../adr/ADR-0011-architecture-intervention.md) (`ADR-0011-architecture-intervention`)
- [ChangeSet-only Architecture Writes](../../../adr/ADR-0012-changeset-only-architecture-writes.md) (`ADR-0012-changeset-only-architecture-writes`)
- [Progressive Architecture](../../../adr/ADR-0013-progressive-architecture.md) (`ADR-0013-progressive-architecture`)
- [Context Compiler with Budget](../../../adr/ADR-0014-context-compiler-with-budget.md) (`ADR-0014-context-compiler-with-budget`)
- [ChatGPT via Secure MCP Tunnel](../../../adr/ADR-0019-chatgpt-secure-mcp-tunnel.md) (`ADR-0019-chatgpt-secure-mcp-tunnel`)
- [MCP Apps Standard-first UI](../../../adr/ADR-0020-mcp-apps-standard-first-ui.md) (`ADR-0020-mcp-apps-standard-first-ui`)
- [First-party Skills as SOP Only](../../../adr/ADR-0021-first-party-skills-sop-only.md) (`ADR-0021-first-party-skills-sop-only`)
- [Evidence Confidence and Proof Required](../../../adr/ADR-0025-evidence-confidence-proof-required.md) (`ADR-0025-evidence-confidence-proof-required`)
- [Multi-repo Architecture Context](../../../adr/ADR-0026-multi-repo-architecture-context.md) (`ADR-0026-multi-repo-architecture-context`)
- [Notification Providers](../../../adr/ADR-0029-notification-providers.md) (`ADR-0029-notification-providers`)
- [Model Interop Adapters](../../../adr/ADR-0030-model-interop-adapters.md) (`ADR-0030-model-interop-adapters`)
- [ChatGPT App GA](../../../adr/ADR-0031-chatgpt-app-ga.md) (`ADR-0031-chatgpt-app-ga`)
- [Browser Architecture Explorer](../../../adr/ADR-0032-browser-architecture-explorer.md) (`ADR-0032-browser-architecture-explorer`)
- [Semantic Retrieval and Embeddings](../../../adr/ADR-0033-semantic-retrieval-embeddings.md) (`ADR-0033-semantic-retrieval-embeddings`)
- [One-package Local Product Distribution](../../../adr/ADR-0034-one-package-local-product-distribution.md) (`ADR-0034-one-package-local-product-distribution`)
- [Deterministic Gate, LLM Advisory](../../../adr/ADR-0036-deterministic-gate-llm-advisory.md) (`ADR-0036-deterministic-gate-llm-advisory`)
- [Runtime State Placement and Identity](../../../adr/ADR-0037-runtime-state-placement.md) (`ADR-0037-runtime-state-placement`)
- [Versioned Architecture Practice Assets](../../../adr/ADR-0038-versioned-architecture-practice-assets.md) (`ADR-0038-versioned-architecture-practice-assets`)
- [External Documentation Is Advisory and Untrusted](../../../adr/ADR-0039-external-documentation-advisory-untrusted.md) (`ADR-0039-external-documentation-advisory-untrusted`)
- [Hybrid Architecture Ledger](../../../adr/ADR-0040-hybrid-architecture-ledger.md) (`ADR-0040-hybrid-architecture-ledger`)
- [Daemon-Driven Local Architecture Audit with Advisory GitHub Issue Drafts](../../../adr/ADR-0041-native-local-audit.md) (`ADR-0041-native-local-audit`)
- [Local Approve-and-Publish for Advisory GitHub Issue Drafts](../../../adr/ADR-0042-local-github-issue-publishing.md) (`ADR-0042-local-github-issue-publishing`)
- [Agent Context Provider](../../../adr/ADR-0043-agent-context-provider.md) (`ADR-0043-agent-context-provider`)
- [Authority-Aware Explorer View Compiler](../../../adr/ADR-0044-authority-aware-explorer-view-compiler.md) (`ADR-0044-authority-aware-explorer-view-compiler`)
- [Authority-Separated Data Engine](../../../adr/ADR-0045-authority-separated-data-engine.md) (`ADR-0045-authority-separated-data-engine`)
- [Refactor Decisions in Git](../../../adr/ADR-0046-refactor-decisions-in-git.md) (`ADR-0046-refactor-decisions-in-git`)
- [Projection Manifest v3 and Per-Target Identity](../../../adr/ADR-0047-projection-manifest-v3.md) (`ADR-0047-projection-manifest-v3`)
- [Projection Writer Mode and the Rolling Generated-Only Pull Request](../../../adr/ADR-0048-projection-writer-rolling-pr.md) (`ADR-0048-projection-writer-rolling-pr`)
- [Architecture Layers and the Runtime Topology View](../../../adr/ADR-0049-architecture-layers-and-runtime-topology.md) (`ADR-0049-architecture-layers-and-runtime-topology`)
- [Architecture Ledger Authority Matrix](../../../adr/ADR-0050-architecture-ledger-authority-matrix.md) (`ADR-0050-architecture-ledger-authority-matrix`)
- [Script Surface Policy](../../../adr/ADR-0051-script-surface-policy.md) (`ADR-0051-script-surface-policy`)
- [Retire the GitHub App Governance Bridge](../../../adr/ADR-0053-retire-github-app-governance-bridge.md) (`ADR-0053-retire-github-app-governance-bridge`)
- [State Machine Model Kind and Statechart Projection](../../../adr/ADR-0054-state-machine-model-kind.md) (`ADR-0054-state-machine-model-kind`)
- [Governance Receipt Spans the Run Attempts of One SHA](../../../adr/ADR-0055-governance-receipt-spans-run-attempts.md) (`ADR-0055-governance-receipt-spans-run-attempts`)
- [Render-Equivalent Projection Freshness and the Complete Projection Manifest](../../../adr/ADR-0056-render-equivalent-freshness-history-target.md) (`ADR-0056-render-equivalent-freshness-history-target`)
- [The Default Layout Drops the Architecture Changelog Target](../../../adr/ADR-0057-default-layout-drops-architecture-changelog.md) (`ADR-0057-default-layout-drops-architecture-changelog`)
- [Built-In Content-Addressed Code Facts Engine with web-tree-sitter](../../../adr/ADR-0059-builtin-blob-code-facts-engine.md) (`ADR-0059-builtin-blob-code-facts-engine`)

## 2. P2:端到端數據流

> **Proof**: `proven` (`sha256:78388fd97e86b2740a7c2411292f445bd99ca8f8e3f90bf4167f01eca28ede8a`); selectors `2/2`.

```mermaid
%%{init: {"theme":"base","themeVariables":{"background":"#0d1117","actorBkg":"#312e81","actorBorder":"#c4b5fd","actorTextColor":"#ffffff","signalColor":"#e5e7eb","signalTextColor":"#e5e7eb","labelBoxBkgColor":"#4c1d95","labelBoxBorderColor":"#c4b5fd","labelTextColor":"#ffffff","noteBkgColor":"#78350f","noteBorderColor":"#fcd34d","noteTextColor":"#ffffff","sequenceNumberColor":"#ffffff"}}}%%
sequenceDiagram
  autonumber
  participant p2_trigger_9140ba4a as Architecture Context
  participant p2_renderer_178bc931 as Architecture Documentation Renderer
  p2_trigger_9140ba4a->>p2_renderer_178bc931: Render a typed CLI projection request through the daemon service
  p2_trigger_9140ba4a->>p2_renderer_178bc931: Render the projection for a daemon-measured stamp lifecycle
  alt The projection plan is renderable
  p2_trigger_9140ba4a->>p2_renderer_178bc931: Emit the projection plan and its per-target stamps
    Note over p2_trigger_9140ba4a: Return the projection plan
  else A declared footprint has no measured scale signal
  p2_trigger_9140ba4a->>p2_renderer_178bc931: Refuse to project rather than print an unmeasured guess
    Note over p2_trigger_9140ba4a: Return a typed projection failure
  end
```
<!-- END ARCHCONTEXT:generated target="projection_target.entity.capability-architecture-context" -->

## 3. P3:設計決策與不變量

## 4. 歷史決策記錄(append-only)

## Optimization Backlog
