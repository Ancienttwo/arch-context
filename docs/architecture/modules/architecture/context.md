# architecture/context 架構文檔

<!-- BEGIN ARCHCONTEXT:generated target="projection_target.entity.capability-architecture-context" rendererVersion="archcontext.docs-renderer/v6" outputDigest="sha256:a23b2ebeca63627813d4851439b02bdf8c7b2e6d7781ca33c4481cc7cce03213" -->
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
  p1_component_architecture_context_surfaces_cli_c2747804 -->|"Use the same generated projection path guard"| p1_component_architecture_context_local_runtime_projection_paths_f737d52b
  classDef actor fill:#111827,color:#ffffff,stroke:#f9fafb,stroke-width:2px
  classDef component fill:#075985,color:#ffffff,stroke:#bae6fd,stroke-width:2px
  classDef datastore fill:#3f6212,color:#ffffff,stroke:#d9f99d,stroke-width:2px
  classDef external fill:#7c2d12,color:#ffffff,stroke:#fed7aa,stroke-width:2px
```

- Proof: `proven` (`sha256:b15c52923e9ed7e986699ba491429249854816591f919c853c438fe62eefe398`).
- Semantic nodes: `37`; declared relations: `21`.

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

## 2. P2:端到端數據流

> **Proof**: `proven` (`sha256:b15c52923e9ed7e986699ba491429249854816591f919c853c438fe62eefe398`); selectors `2/2`.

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
