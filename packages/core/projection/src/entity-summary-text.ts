import type { ArchitectureDocsLanguage } from "./docs-types";

type Language = ArchitectureDocsLanguage | "legacy";

export const ENTITY_SUMMARY_SKELETON_TEXT: Record<Language, { titleSuffix: string; p3: string; history: string }> = {
  legacy: { titleSuffix: " 架構文檔", p3: "## 3. P3:設計決策與不變量", history: "## 4. 歷史決策記錄(append-only)" },
  "zh-Hant": { titleSuffix: " 架構文檔", p3: "## 3. P3：設計決策與不變量", history: "## 4. 歷史決策記錄（append-only）" },
  "zh-Hans": { titleSuffix: " 架构文档", p3: "## 3. P3：设计决策与不变量", history: "## 4. 历史决策记录（append-only）" },
  en: { titleSuffix: " Architecture", p3: "## 3. P3: Design Decisions and Invariants", history: "## 4. Decision History (append-only)" }
};

const traditional = {
  colon: "：", labelSeparator: "：", separator: "、", period: "。",
  status: "狀態", capabilityId: "能力 ID", kindPrefix: "（類型 ", kindSuffix: "）",
  prefixes: "匹配前綴", contracts: "本地契約",
  missingStatus: "未宣告（缺少 `status`）",
  missingPrefixes: "未宣告（缺少 `source.include`）",
  missingContracts: "未宣告（缺少 `extensions.localContracts`）",
  precedence: "事實優先級",
  introduction: "倉庫當前狀態 > 本文檔機器區 > 本文檔人工區。ArchContext 根據架構模型與源碼度量生成機器區（引言、§1、§2）。下次投影會覆蓋手動編輯。請在 `docs/architecture/.projection-manifest.json` 查看本次投影所驗證的 commit。",
  p1: "P1：能力架構地圖", diagram: "架構圖", responsibilities: "模組職責表",
  entrypoint: "宣告入口", anchor: "錨點", responsibility: "職責",
  noEntrypoints: "未宣告 `source.entrypoints`，入口清單無法從架構模型推導。",
  componentEntrypoints: "組件入口", noComponentEntrypoints: "組件均未宣告 `source.entrypoints`。",
  scale: "規模信號", magnitude: "規模量級", files: "個文件", lines: "行",
  matched: "匹配前綴", excluded: "排除前綴",
  derivation: "推導：掃描 `source.include` 減 `source.exclude`，跳過 `.git/` 與 `node_modules/`，再按 1–2–5 階梯分桶。規模量級足以說明能力的大小，也能避免每次源碼改動都改寫本文檔。",
  noScale: "未宣告 `source.include`，規模信號無法推導。",
  dependencies: "依賴邊界", outgoing: "出向關係", incoming: "入向關係", none: "無",
  componentOutgoing: "組件出向關係", structure: "組件結構", component: "組件", name: "名稱",
  undeclared: "未宣告", decisions: "架構決策 (ADR)",
  p2: "P2：端到端數據流",
  proof: "證明", semanticNodes: "語義節點", declaredRelations: "宣告關係", selectors: "選擇器",
  noP1: "無法驗證 P1 語義依據，未生成架構圖。",
  noP2: "無法驗證 P2 流程證據，未生成時序圖。",
  stateMachines: "狀態機", check: "檢查", reachable: "個可達全域狀態", transitions: "次轉移",
  rulesHeader: "| 規則 | 類型 | 結果 | 最短路徑 | 守衛 | 追蹤 |",
  eventsHeader: "| 事件 | 來源 |", initial: "初始狀態", environment: "環境",
  when: "當", is: "為", or: "或"
};

export type EntitySummaryText = typeof traditional;

const englishLabels = {
  capabilityId: "Capability ID", prefixes: "Matched Prefixes", contracts: "Local Contracts",
  proof: "Proof", semanticNodes: "Semantic nodes", declaredRelations: "declared relations", selectors: "selectors",
  when: "when", is: "is", or: "or", environment: "environment"
};

export const ENTITY_SUMMARY_TEXT: Record<Language, EntitySummaryText> = {
  // The unconfigured format mixes languages and punctuation. Its exact bytes key the target digest.
  legacy: {
    ...traditional,
    ...englishLabels,
    colon: ":", labelSeparator: ":", kindPrefix: "(kind ", kindSuffix: ")",
    missingStatus: "未宣告(`status` 缺失)",
    missingPrefixes: "未宣告(`source.include` 缺失)",
    missingContracts: "未宣告(`extensions.localContracts` 缺失)",
    introduction: "倉庫當前狀態 > 本文檔機器區 > 本文檔人工區。機器區(引言、§1、§2)由 ArchContext 從架構模型與源碼度量投影生成,手改會在下次投影被覆蓋。本文檔不記錄出處;本次投影所驗證的 commit 見 `docs/architecture/.projection-manifest.json`。",
    p1: "P1:能力架構地圖", p2: "P2:端到端數據流",
    noEntrypoints: "未宣告 `source.entrypoints`,入口清單無法從架構模型推導。",
    derivation: "推導:掃描 `source.include` 減 `source.exclude`,跳過 `.git/` 與 `node_modules/`,再按 1–2–5 階梯分桶。精確計數不入本文檔:量級足以回答「這個能力有多大」,而逐行計數會讓覆蓋範圍內任何一次源碼改動都改寫本文檔。",
    noScale: "未宣告 `source.include`,規模信號無法推導。",
    noP1: "P1 semantic authority is unprovable; no diagram was generated.",
    noP2: "P2 flow evidence is unprovable; no sequence diagram was generated."
  },
  "zh-Hant": traditional,
  "zh-Hans": {
    colon: "：", labelSeparator: "：", separator: "、", period: "。",
    status: "状态", capabilityId: "能力 ID", kindPrefix: "（类型 ", kindSuffix: "）",
    prefixes: "匹配前缀", contracts: "本地契约",
    missingStatus: "未声明（缺少 `status`）",
    missingPrefixes: "未声明（缺少 `source.include`）",
    missingContracts: "未声明（缺少 `extensions.localContracts`）",
    precedence: "事实优先级",
    introduction: "仓库当前状态 > 本文档机器区 > 本文档人工区。ArchContext 根据架构模型与源码度量生成机器区（引言、§1、§2）。下次投影会覆盖手动编辑。请在 `docs/architecture/.projection-manifest.json` 查看本次投影所验证的 commit。",
    p1: "P1：能力架构地图", diagram: "架构图", responsibilities: "模块职责表",
    entrypoint: "声明入口", anchor: "锚点", responsibility: "职责",
    noEntrypoints: "未声明 `source.entrypoints`，无法从架构模型推导入口清单。",
    componentEntrypoints: "组件入口", noComponentEntrypoints: "组件均未声明 `source.entrypoints`。",
    scale: "规模信号", magnitude: "规模量级", files: "个文件", lines: "行",
    matched: "匹配前缀", excluded: "排除前缀",
    derivation: "推导：扫描 `source.include` 减去 `source.exclude`，跳过 `.git/` 和 `node_modules/`，再按 1–2–5 阶梯分桶。规模量级足以说明能力的大小，也能避免每次源码改动都改写本文档。",
    noScale: "未声明 `source.include`，无法推导规模信号。",
    dependencies: "依赖边界", outgoing: "出向关系", incoming: "入向关系", none: "无",
    componentOutgoing: "组件出向关系", structure: "组件结构", component: "组件", name: "名称",
    undeclared: "未声明", decisions: "架构决策 (ADR)",
    p2: "P2：端到端数据流",
    proof: "证明", semanticNodes: "语义节点", declaredRelations: "声明关系", selectors: "选择器",
    noP1: "无法验证 P1 语义依据，未生成架构图。",
    noP2: "无法验证 P2 流程证据，未生成时序图。",
    stateMachines: "状态机", check: "检查", reachable: "个可达全局状态", transitions: "次转移",
    rulesHeader: "| 规则 | 类型 | 结果 | 最短路径 | 守卫 | 跟踪 |",
    eventsHeader: "| 事件 | 来源 |", initial: "初始状态", environment: "环境",
    when: "当", is: "为", or: "或"
  },
  en: {
    ...englishLabels,
    colon: ":", labelSeparator: ": ", separator: ", ", period: ".",
    status: "Status", kindPrefix: " (kind ", kindSuffix: ")",
    missingStatus: "Not declared (`status` is missing)",
    missingPrefixes: "Not declared (`source.include` is missing)",
    missingContracts: "Not declared (`extensions.localContracts` is missing)",
    precedence: "Source of truth",
    introduction: "Current repository state > generated sections > human-written sections. ArchContext generates the introduction and sections 1 and 2 from the architecture model and source measurements. The next projection overwrites edits to these sections. See `docs/architecture/.projection-manifest.json` for the verified commit.",
    p1: "P1: Capability Architecture Map", diagram: "Architecture Diagram", responsibilities: "Module Responsibilities",
    entrypoint: "Declared entrypoint", anchor: "Anchor", responsibility: "Responsibility",
    noEntrypoints: "The model does not declare `source.entrypoints`, so the entrypoint list is unavailable.",
    componentEntrypoints: "Component entrypoints", noComponentEntrypoints: "No component declares `source.entrypoints`.",
    scale: "Scale Signals", magnitude: "Scale", files: "files", lines: "lines",
    matched: "Matched prefixes", excluded: "Excluded prefixes",
    derivation: "ArchContext scans `source.include` minus `source.exclude`, skips `.git/` and `node_modules/`, and groups counts into 1–2–5 buckets. These ranges show the size of the capability without rewriting this document on every source edit.",
    noScale: "The model does not declare `source.include`, so scale is unavailable.",
    dependencies: "Dependency Boundaries", outgoing: "Outbound relations", incoming: "Inbound relations", none: "None",
    componentOutgoing: "Outbound relations by component", structure: "Component Structure", component: "Component", name: "Name",
    undeclared: "Not declared", decisions: "Architecture Decisions (ADR)",
    p2: "P2: End-to-End Data Flow",
    noP1: "ArchContext could not verify the P1 model, so it generated no architecture diagram.",
    noP2: "ArchContext could not verify the P2 flow evidence, so it generated no sequence diagram.",
    stateMachines: "State Machines", check: "Check", reachable: "reachable global states", transitions: "transitions",
    rulesHeader: "| Rule | Type | Result | Shortest path | Guard | Tracking |",
    eventsHeader: "| Event | Source |", initial: "Initial state"
  }
};
