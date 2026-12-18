# Graph Memory Single Pipeline Cleanup — MVP 實作計畫書

**交付對象：Coding Agent / Codex**  
**專案：** https://github.com/jiangweitaiwan/hermes_agui.git  
**目標分支：** main（開工時以最新 HEAD 為基準）  
**盤點基準：** `5137f066115f9058100d4ddccd2cdf7516e22e35` — feat(memory): implement Graph Memory V5 Wiki-first Ingest & Dreaming MVP  
**決策日期：** 2026-12-18  
**性質：** 既有架構收斂及技術債清理，非 V6 演算法改版  
**建議交付路徑：** `docs/GRAPH_MEMORY_SINGLE_PIPELINE_CLEANUP_MVP_PLAN.md`

---

## 0. 給 Coding Agent 的執行指令

按照 Part 1 → Part 2 → Part 3 → Part 4 依序實作。每一 Part 完成後執行相應測試、記錄變更檔案和驗證結果，再進下一 Part。以最小可行實作為原則，不新增平行管線、版本相容層、額外 orchestration framework 或複雜 recovery 機制。

本計畫引用先前盤點的 commit。開始時確認最新 HEAD、閱讀 repo 指示及現行 `docs/CODEX_DEPLOYMENT.md`，用實際 import、call graph、SQL reference、route、Job dispatch 和配置 schema 驗證刪除清單。若 HEAD 已變動，以最新程式為準，但不得自行變更本計畫已定案的核心架構。

本次交付是程式、測試、migration、清理工具及部署文件；切勿將文件本身當成已完成線上部署的證明。正式環境的清空是破壞性操作，只能在獨立部署步驟中，確認目標與資料範圍後執行。不得把正式環境的清空放進普通測試、服務 startup 或無條件自動遷移。

## 1. 已定案的產品與架構決策

| 項目 | 最終決策 |
|---|---|
| 舊 Graph 記憶資料 | **不需要保留；允許清空全部既有 Graph 派生記憶，不做 V1/V2/V3 → V5 遷移、不做舊資料 replay。** |
| Ingest | 唯一保留 V5 Wiki-first Ingest |
| Retrieve | 唯一保留 V4 Event-based Spreading Activation，使用 V5 Wiki/State/Canonical 資料 |
| Dreaming | 保留 V5 Wiki Identity Embedding → Verifier → Rewriter → Merger |
| Ingest Matcher | 刪除舊同步 Subject Matcher；Parser 直接建立 Wiki，非同步 Dreaming 去重 |
| Retrieve Matcher | 保留關鍵字及 Alias 匹配，不新增 Subject Embedding 搜尋 |
| Embedding | 只維護 Event Embedding 與 Wiki Identity Embedding |
| Wiki State | State 存在 Wiki Subject 下，禁止新寫入 state fact edge 及 self-edge |
| LLM Task | 14 個 Graph Task 收斂為 7 個；移除執行用的舊 Task Contract |
| 設定 | 移除 graphCompilerVersion、retrievalMode 等演算法分流選項 |
| 部署 | Codex 依目前 GCP 狀態與 stateful 部署文件直接部署 |
| 命名 | 使用功能命名，不再新建 compiler-v6、v5-orchestrator 等版本平行模組 |

### 1.1 清空邊界

允許清空 Graph 內所有既有 Subjects、Wiki pages/revisions、Attributes、States、Events、Fact Edges、向量、Redirects、Merge Decisions、Dreaming Jobs、舊 Graph Ingest Jobs/Stage Artifacts 等**派生資料**。不必維護舊 Graph 的可讀、可查、可恢復能力。

但「不保留 Graph 記憶」不等於刪除整個應用資料庫。必須保留：

- Hermes 原始 Session、Thread、Messages、Bot、Project、使用者與 ACL/設定。
- LLM Management Providers、API key secret references、Model、Role、有效服務配置、Release 稽核記錄。
- 既有原始上傳文件及原始來源資料（若唯一原件在 Graph source storage / object storage，不得一併刪除；先識別並保留原件）。
- 非 Graph 的任務、completion、部署 ledger、Migration History、共用 object bucket 內容。

本次不主動重播舊 Session/Document，也不從舊 Wiki 搬運知識。若文件目錄或 Graph source admission metadata 必須維持原件連結，保留目錄與來源本體，重新初始化其派生 ingest 狀態，顯示未處理/可手動重新 ingest，而不是虛報 completed 或自動無限重送。若原始文件與派生資料目前無法安全區隔，部署先停止於清空前，交付明確的清理範圍與處理方法，不能以 DROP SCHEMA CASCADE 或清整個 bucket 取代。

### 1.2 不在範圍內

- 不改變最新版 Parser、Abstractor、Planner、Keyword Matcher、Event Expander、Verifier、Rewriter 的知識抽取或匹配策略。
- 不新增 LLM call、向量維度、向量供應商、Embedding 模型切換策略。
- 不重做 Graph Memory Explorer 的 UI 或 Bot/Thread ACL。
- 不修改 Hermes 原生 Memory、CopilotKit Runtime API protocol、AG-UI envelope 版本或非 Graph 功能。
- 不重寫已套用的 SQL migration、不要新建兼容舊版的讀寫路徑。
- 不建立外部 LLM 品質 benchmark；只做此次重構必要的功能及部署 smoke test。

---

## 2. 最終架構與行為契約

### 2.1 Ingest

```mermaid
flowchart LR
  A[Session / Document] --> B[Raw / Admission]
  B --> C[Wiki-first Parser]
  C --> D[Subjects: Wiki + Attributes + States]
  C --> E[Narratives]
  E --> F[Relation Abstractor]
  F --> G[Events + Cross-subject Fact Edges]
  D --> H[Atomic Publication]
  G --> H
  H --> I[(Graph)]
  H --> J[Event Embedding]
  H --> K[Dreaming Job Outbox]
```

保留 V5 既有的 source admission、evidence/quote 校驗、確定性 Subject ID、每個 Subject 獨立 Wiki Page、Event Membership（包括零 Edge Event）、原子 Publication 與 dreaming outbox。
- 不跨來源同步搜尋既有 Subject、不呼叫舊 matcher、不將 component 自動折進 parent Wiki。
- State/Attribute 不經由 Relation Abstractor 抽取成 self-edge。
- 沒有跨 Subject narrative 時，只要既有 V5 邏輯允許，跳過 Abstractor。
- 原始來源版本、撤銷、來源證據、Bot/Thread provenance、namespace/ACL 仍遵循現有安全規則。

### 2.2 Retrieve

```mermaid
flowchart LR
  A[User Message + recent thread turns] --> B[Planner]
  B -->|skip| C[Empty Graph Context]
  B -->|retrieve| D[Query Parser]
  D --> E[Keyword + Aliases Matcher]
  E --> F[Event Expander]
  F --> G[Memory Net]
  G --> H[Storyteller]
  G --> I[Canonical Wiki Attributes / States]
  H --> J[Revalidate + Context Builder]
  I --> J
  J --> K[Agent Context]
```

- 只從 matched Subject seed 擴展，Event narrative similarity 及現有 BFS/TopK/depth/budget 控制激活；不恢復全域 Edge search。
- 解析 Redirect、有效 evidence、Event Membership；合併後的 self-loop 不作為擴散邊。
- Wiki-only 查詢可跳過 Storyteller。單純有 Identity、沒有 Attribute/State 的 Wiki 仍要輸出有效身分知識；不得因移除舊雙段 Context 而遺失。
- Context 只保留 Event Story、Subject Attributes、Subject States 三類（空段可省略）；保留來源參考、時間/衝突/uncertainty 與 bytes/records budgets。
- Planner skip、空結果、timeout、模型 failure 正常回傳空 Graph Context 或沿用現有最新版內部安全 deterministic fallback；絕不切換 V2/V3。ACL rejected 按既有安全契約處理，不當一般空結果掩蓋。
- 最終重新驗證來源與 ACL，撤銷後不得輸出過期 story/state。
- MemoryContext envelope 及其 version: 2、簽章、Python Host 驗證協議保留。

### 2.3 Dreaming

```mermaid
flowchart LR
  A[Dreaming Job] --> B[Wiki Identity Embedding]
  B --> C[Similar Wiki Candidates]
  C --> D[Verifier]
  D -->|same| E[Rewriter]
  D -->|different / uncertain| F[Record Decision]
  E --> G[Atomic Merger]
  G --> H[Canonical Wiki + Redirects]
```

維持目前同 namespace 的候選搜尋、exact name/alias 補充、雙邊有效 evidence 引用、pair-revision decision cache、claimRefs 覆蓋、merge atomicity、redirect flatten、revoke/undo、lease/retry。不要改變 identity 判定準則。保留 dreaming.enabled 和 apply 開關；正式部署預設 dry-run (apply=false)，實際自動合併沿用已核准的現行政策或另行啟用，不在這次重構中擅自切成 destructive apply。

---

## 3. Part 1 — Single Pipeline & Embedding 精簡

### P1-A：移除 Ingest 版本分流

以 `examples/copilotkit/server/graph/` 為相對路徑。

| 檔案 | 工作 |
|---|---|
| compiler.ts | 主入口固定呼叫 V5 實作；刪除 V1 Analysis/Generation/Merge、version union/default；保留 timeout、release pin、stage artifact、publication、retry/worker shutdown |
| compiler-v2.ts | 移除 |
| subject-matcher.ts | 移除舊同步 Matcher；先解除 stage-runtime 對 matcherAlgorithmVersion 的引用 |
| parser.ts | 先抽離 evidence/來源 quote 等 V5 共用函式；移除 V2 Parser |
| relation-abstractor.ts | 移除 V2 舊實作，保留最新 v5-relations 的功能 |
| wiki-merger.ts | 移除同步 Wiki Merge |
| wiki-rewriter.ts | 抽離 V5 仍使用的 sourceProvenance；刪除舊 Wiki rewriter |
| compiler-v5.ts / v5-parser.ts / v5-relations.ts / v5-wiki-renderer.ts / v5-store.ts | 保留最新實作；Part 4 統一名稱 |
| ingest-queue.ts / postgres-ingest-queue.ts / ingest-store.ts | SQLite/PG 只使用 V5 Publication，不再 dispatch writeGraph / writeV5Graph；共用 transaction/evidence helpers 先抽離 |
| evolution.ts / ingest-cli.ts / worker-cli.ts | 只接受唯一 Compiler；CLI 不得再默認 V1 或拒絕最新實作 |

盤點基準可見 `WikiCompiler` 默認 graphCompilerVersion="v1"。須移除該預設及 fallback，不只是改成 "v5"。Namespace version conflict 在 Part 3 clean reset 前可作為 fail-fast guard，不能允許新舊資料混寫。

### P1-B：移除舊 Retrieve

| 檔案 | 工作 |
|---|---|
| server/memory/runtime-memory-manager.ts | 固定走唯一 Retrieve Orchestrator；移除 V4 → V3 → legacy 分流 |
| server/memory/v3-orchestrator.ts、storyteller.ts | 刪除 V3 專用執行內容 |
| server/memory/retriever.ts | 移除舊 run-time retrieval path；仍需用的 public contract/helper 先抽離 |
| graph/provider.ts | 不再建立 StructuredRetriever/EdgeRetriever/legacy Wiki retrieval 模式 |
| graph-memory.ts / application.ts / bootstrap.ts | 移除 structuredQuery、validateNet 等僅 V3 使用的入口及 wiring；保留 trusted Graph scope、authorization、deadline |
| graph/structured-retriever.ts / net-builder.ts / subject-retriever.ts | 移除舊搜尋邏輯 |
| graph/edge-retriever.ts | 抽離 Explorer 使用的 publicSubject / edgeDisplay，再移除舊搜尋 |
| graph/memory-net.ts | 抽離最新 v4-net 仍依賴的 type/helper 後刪除舊 Net |
| graph/retriever.ts | 保留 Event Expander 需要的 Wiki storage/read 能力，移除獨立 legacy lexical/vector fusion 搜尋 |
| event-expander.ts / keyword-matcher.ts / query-parser.ts / state-temporal-view.ts / query-temporal-resolver.ts | 保留最新能力，清除 state-slot edge、legacy generation 分支（須維持 time/evidence 校驗） |
| memory/v4-context.ts | 統一三類 Context，不再以有無 wikiAttributes/wikiStates 選雙段 legacy；補 identity-only 情境 |

不要因 `v2-retrieval-store.ts` 或 `v2-browser.ts` 檔名而刪除它們。兩者已承載 V5 Canonical Resolution、Event Membership、Wiki State、ACL 和 Explorer 查詢。V4 目前使用 v3-query；不是 V3 Retrieve 舊實作。

### P1-C：只維護兩種 Embedding

| 索引 | 決策 |
|---|---|
| graph_embeddings (Wiki Section) | 停止生成、查詢、backfill、retry |
| graph_edge_embeddings (Fact Edge) | 停止生成、查詢、backfill、retry |
| graph_event_embeddings | 保留：Event Activation |
| graph_wiki_identity_embeddings | 保留：Dreaming |

具體：
1. 從 provider.ts、evolution.ts 移除 EdgeVectorIndex 和舊 Wiki Section VectorIndex 的建構與更新。不要把共用 Encoder、budget/fingerprint、cosine 等工具刪錯。
2. event-embedding.ts、event-expander.ts 目前引用 edge-embedding.ts 的 queryEmbeddingTextV3；先移出共用時間/文字編碼函式，保留原有 event embedding text/fingerprint 行為。
3. 將 evolution.ts 中 indexVectors、embeddingKey、retryEmbedding 的完成條件及 Artifact metadata 改為 Event Embedding。Wiki Identity Embedding 仍由 Dreaming Worker 負責，不讓關閉 Dreaming 的 Ingest Job 永遠等待。
4. **同步調整 graph/tasks.ts、task-dispatch、Job ready/pending SQL**：不得再用舊 graph_edge_embeddings 或 graph_fact_tokens 缺失判定待派送；以有效 Event coverage（含 zero-edge Event）及明確狀態判斷，避免重送迴圈。
5. 保留獨立 Dreaming Job lease/retry 與 health；確認正式 worker/scheduler 的 tick 能處理 Dreaming，不能只建 outbox 而沒有 consumer。
6. 更新 health、API 的 vectorEnabled、Readiness、CLI backfill、embedding migration/empty-dimension-init、embedding fence/identity checks、provider fingerprint 使用。維度維持現有設定（盤點時 2048），不發起模型更換。
7. SQL table 的實體 DROP 在 Part 3；Part 1 不得留下活躍 SQL 使用舊向量表。

### P1-D：配置簡化

移除 `graph.evolution.graphCompilerVersion`、`graph.retrievalMode` 及舊 mode 選擇。保留 enabled、LLM roles、embedding model、compiler/embedding/runtime timeout、Planner history、Event Expander 原有 knobs、dreaming.enabled/apply 等。

將原本 V4 專用 knobs 收斂為唯一 retrieval settings。實際欄位結構以 repo schema 為基礎做最小改動：若既有 v4 子物件改名為 retrieval，必須處理它與 legacy Wiki retrieval options 同名的衝突，不可直接覆蓋。切換只透過一次性部署 config 轉換，新 runtime 不接受舊版本選項，不默默預設成 V1/V2。不新增 runtime compatibility adapter。

### Part 1 完成條件

- 唯一 Compiler + 唯一 Retrieve Orchestrator；無 active v1/v2/v3 dispatch。
- 目前 V5 e2e 測試通過；zero-edge Event、State-only/Wiki-only、Canonical Alias、ACL/source revoke 可運作。
- mock encoder 證明普通 Ingest 不產生 Wiki Section/Fact Edge 向量；Event 向量 job 成功/失敗/retry 正常；Dreaming disabled 不影響 Ingest completion。
- TypeScript build/typecheck 通過。尚未遷移 PG schema 時可仍有待退役空間，但 live code 不依賴它們。

---

## 4. Part 2 — LLM Contract / Prompt / Inspector

### P2-A：Task Registry 唯一化

刪除 analysis、generation、merge、v2-parser、v2-subject-disambiguation、v2-relations、v3-story，共 7 個 Graph LLM Task。將現行必須保留的 7 個 Task 改為功能命名：

| 現行 Task ID | 新 Task ID | 既有 Role（不變） |
|---|---|---|
| v5-parser | ingest-parser | graph_parser |
| v5-relations | ingest-abstractor | graph_relations |
| v4-planner | retrieve-planner | graph_query |
| v3-query | retrieve-parser | graph_query |
| v4-story | retrieve-storyteller | graph_story |
| v5-verifier | dreaming-verifier | graph_matcher |
| v5-rewriter | dreaming-rewriter | graph_parser |

graph_matcher role **仍被 Dreaming Verifier 使用**；不得跟舊 Ingest Matcher 一起移除。agent_primary 和非 Graph task/role 不變。graph_embedding role 為 Encoder，與七個 Graph LLM 生成 task 分開計算。

更新：
- server/llm/config.ts、schema registry、prompts registry、prompt-contract、validation/retrieval、compiler validation、deployment wiring、playground、prompt regression。
- server/llm/control-contract.ts、control-upgrade.ts 與 hermes_agui/core/llm_task_contract.json（按 repo 正式生成流程，不手填 hash）。
- 前端 LLMPrompts.tsx、LLMManagement（實際 task/role 表、schema、Playground 等）。
- 全部 task 呼叫/observability metadata、Stage Artifact identity、測試 fixture、Python Host code/task fingerprint 驗證。

保留最新版 Prompt、Schema、Validator 實質語意；因任務 ID 改名而變更 contract hash 是預期行為。若同一任務在不同事件上分支，仍保留原有跳過/回退策略，不新增 LLM call。

### P2-B：Active Release / Draft 一次性升級

盤點基準 control-contract.ts 同時承認多代 compatibleTaskFingerprints。新 runtime 僅接受最新 Contract；compatibleTaskFingerprints 若為跨語言協議必填欄位則保留欄位但為空，不保存舊 fingerprint。

部署工具在 maintenance fence closed + jobs_closed 下：
1. 驗證歷史 Active Release 及 Draft 的 integrity/hash；由 migration/upgrade tool 讀取原快照，不允許 runtime 執行舊 snapshot。
2. 依 P2-A 映射遷移仍有效的 Prompt override / task setting；移除舊 task override，記錄刪除 key，不打印 secret。新 ID 已存在且值與舊 ID 衝突應報錯並要求明確選擇，不能默默覆蓋。
3. 原 Model、Role、Provider、Credential references、Timeout 等與本次無關的設定不變；保留未發布的 Draft 有效編輯。
4. 使用 control store 正式發布/upgrade 交易建立新 release，更新 active pointer、draft、generation、audit；不直接修改不可變歷史 Release。升級可重複執行且不產生重複 Release。
5. 舊 Job 已在 Part 3 受控清空/取消，不能再 pin 舊 release；新 runtime/host/worker/scheduler 同時只接受 current fingerprint。
6. 只保留離線 deployment upgrade 所需最小舊格式解析。歷史 release 可稽核，不保留舊推理執行 path。

### P2-C：Ingest Inspector 及 CLI

已知基準 commit 的真實問題：
- stage-runtime.ts 的 taskId 對 parser / relation_abstractor 仍映射 v2-parser/v2-relations，並 import 舊 matcherAlgorithmVersion。
- ingest-actions.ts 仍驗證 V2 ParserLLMOutputSchema（subjects/narratives/stableAttributes），Evidence Correction path 也屬於舊 schema。
- compiler.ts V5 failure path 部分可能被標記 analysis 或 v2-parser。
- StageTimeline.tsx、stage-artifact-store.ts 尚保留 subject_matcher。
- ingest-cli.ts 的 Compiler Config 仍只有 v1/v2。
- llm/playground.ts 的實作仍偏向 V2/V3。

修正：
- 依序只顯示 Source Admission → Parser → Relation Abstractor → Wiki Render → Publication → Event Embedding。可沿用現有 machine stage ID，或一次性改名 wiki_merge → wiki_render；前後端、SQL check、Artifact schema、actions 必須一致。移除 subject_matcher。
- Stage Artifact 保存真實 V5 raw/normalized output、模型/usage、prompt/schema/validator hash、來源版本、upstream、release ID、failure reason。Resume/regenerate 身分必須基於最新 task/schema。
- Ingest Revalidate 使用真實 V5 Parser schema/domain validator；修正 paths 以對應 Nested Wiki attributes/states/narratives。若現行 V5 validator 不支援人工 offset 修正，MVP 可只支援重驗原始 V5 output 或重新生成，明確停用不適用的 correction UI，不得讓 V2 validator 偽通過。
- Regenerate 只作用於最新有效 stage 並 supersede 後續產物；resume、retry-embedding、needs_review、truncated output、source changed 的既有安全行為保留。零跨 Subject narrative 跳過 Abstractor 是正常狀態。
- Dreaming 的 Verifier/Rewriter/merge 狀態不混在 Ingest Inspector；保留既有 health/Job 查詢，不額外建大型前端。
- Playground 以最新 7 task 為可見可測的選項（若需要資料 fixture，使用隔離的明確輸入；不得實際修改正式 Graph）。

### Part 2 完成條件

- Registry、Prompt、Schema、Validator、UI、Python Contract 一致，七個 Graph LLM Task 都能使用正確 role，舊 task 不可執行。
- Active Release/Draft 升級測試：保留有效 override、刪除 obsolete key、衝突 fail-fast、相同輸入重跑不重複 publish。
- V5 parser failure / truncated / regenerate / revalidate 能顯示真實 Stage 和原因，沒有 V2 schema 回退。
- 禁用舊 Contract 的 request 會明確拒絕，不隱性切換；agent_primary 及 Host 通訊正常。

---

## 5. Part 3 — Database Reset & Storage Cleanup

### P3-A：清理工具、Migration 的責任分離

使用 SQLite 與 PostgreSQL 現有儲存架構，先在 disposable DB 驗證，再進入正式維護視窗。新增受控 Graph-only reset 入口（可整合現有 deploy/maintenance CLI），支援 preview/dry-run、明確 apply、期望 project/database/scope + 確認詞、row counts 及退出碼；拒絕未關閉 fence 的正式 reset。若 repo 已有安全的 scoped reset 工具，擴充它而不另建框架。

預檢應解析實際 schema/外鍵/Job/物件引用，輸出：
- 連線目標與 Graph-only 清理 allowlist，預計清除列數。
- 需保留的 raw/source metadata、session/thread、Bot、LLM、migration ledger 等資料。
- 完成的/待派送/已 lease 的 Graph Ingest、Embedding、Dreaming Job，以及舊 completion 事件可能再送情形。
- 擬處理的 Graph-only GCS object prefixes 或精確 keys（排除原始文件和非 Graph 物件）。

以 DB transaction 依實際 FK 順序刪除 Graph 派生資料；若使用 TRUNCATE，僅允許明確列舉的 Graph tables 和已驗證 FK closure，不得 CASCADE 到共用資料。保留需保留的 raw/source records，消除失效 page/job pointers、既有 admission 完成標記與 dispatch eligibility。舊 completion re-delivery 不得重新產生被清空的舊記憶；使用現有 epoch/fence、穩定來源鍵、清理舊 task delivery，測試重送行為，不引入龐大 recovery。完成後只接收新 ingestion 或明確手動 reingest。

GCS 若包含 Graph Wiki revision/object，依現有 object cleanup/GC 機制清理舊派生物件；以已驗證 reference/prefix allowlist 操作，不能清整個 bucket。不以清空原件或刪除共用 object metadata 作為捷徑。

### P3-B：正式儲存 Schema

下面是基準 commit 的主要核心表；agent 必須核對完整 DDL/依賴。

| 保留表 | 資料含義 |
|---|---|
| graph_subjects, graph_subject_aliases | Subject / Aliases |
| graph_subject_attribute_evidence, graph_subject_state_evidence | Wiki Attributes / States |
| graph_events, graph_event_memberships | Events / 零 edge 合法 |
| graph_fact_edges, graph_edge_evidence, graph_event_edge_evidence | 跨 Subject Fact Edge、來源連結 |
| graph_event_embeddings | Event 向量 |
| graph_wiki_identity_embeddings | Wiki Identity 向量 |
| graph_subject_redirects, graph_merge_decisions, graph_dreaming_jobs | Dreaming / Canonical |
| 既有 Graph wiki/source/job/artifact/provenance/ACL 基礎表 | 唯一最新管線仍需的 storage；重建派生資料，不刪原始資料本體 |

| 退役表 / 結構 | 處理 |
|---|---|
| graph_edge_embeddings | DROP；先移除 runtime SQL / trigger/function 引用 |
| graph_embeddings | DROP 舊 Wiki Section Embedding；先確認無其他用途 |
| graph_fact_tokens | 僅在證明 Explorer/API/資訊查詢無必要依賴後 DROP；若 Explorer 搜尋仍需，保留精簡 lexical search，不維護獨立的舊版 Retrieval |
| graph_compiler_namespaces | 清空後移除舊 generation switching；若仍用作 ready/namespace ownership，遷移為非版本性用途，否則 DROP |
| State Fact Edge / state-slot 專用欄位與查詢 | 移除舊 mutable state slot 語意，保留 event/edge 的正常時間與 evidence；最終 write path/validation 不接受 state edges、self-edges |

新增 `examples/copilotkit/server/storage/migrations/023_graph_memory_cleanup.sql`（若 HEAD 新增 migration，採下一個可用序號）。保留 001–022 原始歷史、checksum、ledger；migration 應處理 fresh DB 與經過顯式 reset 的既有 DB，不得在非空退役資料上不加檢查地刪資料。若 nonempty Graph 未完成專用 reset，migration 明確 fail-fast。避免大型 schema squash。

更新 v2-sqlite-schema.ts（Part 4 改名）與初始化/reopen 版本處理；不能只改 CREATE TABLE IF NOT EXISTS，必須驗證舊 SQLite 本地資料在明確 reset/rebuild 後也能使用新 schema。不得抹除共享 wiki.sqlite 之外的本地 bot/session 資料。同步 Postgres/SQLite revoke、source store、publication、health、embedding_migration、empty-dimension-init、embedding_switch_status()、guard_graph_identity、grants、migration-history（只變更當下驗證/新 migration 所需，不改舊 ledger）。保留任何非 Graph DDL 行為。

### P3-C：重建行為

- Graph 初始為空，由新 Session/Document 走唯一 Ingest；不做舊資料轉換與自動 replay。
- API/Explorer 顯示空 Graph 而非 500、ghost Wiki 頁面、舊 Job 或過時 Event stats。
- Query 空 Graph/Planner skip 可正常執行 Agent；新 source 立即可入庫。
- 已撤銷的舊 source 不得在重置後復活；保留必要 source admission/dedupe metadata 的來源安全語意。
- 新資料跑通 Wiki、Event、Embedding、Dreaming、Explorer、Revoke；PG 與 SQLite 皆驗證。

### Part 3 完成條件

用 disposable PG 建立含 V2/V5 Graph、舊向量、排隊 jobs、上傳文件原件、非 Graph bot/thread 與 LLM 配置 fixture：
1. dry-run 不變更任何資料。
2. 無 reset 或不合條件的正式執行被拒絕；正常 reset 後 Graph 派生資料為零，原件及非 Graph 資料保持。
3. 新 migration 在 clean baseline 和舊 migration sequence + reset 都成功，rerun/ledger 正常。
4. 無退役 SQL 引用或 orphan FK/index/trigger/function；Graph-only GCS 清理範圍明確。
5. 重新啟動後無舊 Job 重送迴圈；新 source 成功 ingest、retrieve、revoke，Dreaming dry-run 可處理候選。
6. 保留歷史 migration/非 Graph 因清理引入的必要計畫外變更須在實作報告說明。

---

## 6. Part 4 — Naming / Tests / Docs / Deployment

### P4-A：統一功能命名

採用下列功能命名，具體合併以最小程式變更為準。不得保留同名的新舊兩套實作或 alias routing：

| 原檔 | 目標 |
|---|---|
| compiler.ts + compiler-v5.ts | compiler.ts（唯一 Compiler） |
| v5-parser.ts | ingest-parser.ts |
| v5-relations.ts | relation-abstractor.ts |
| v5-wiki-renderer.ts | wiki-renderer.ts |
| v2-types.ts + v5-types.ts | graph-types.ts 或合理功能 Types |
| v2-store.ts（共用 DB/讀取 helpers） + v5-store.ts | graph-store.ts |
| v2-retrieval-store.ts | retrieval-store.ts |
| v2-browser.ts | graph-browser.ts（避免與 browser.ts 衝突） |
| v2-revoke.ts | revoke.ts |
| v2-sqlite-schema.ts | graph-sqlite-schema.ts |
| v4-net.ts | memory-net.ts |
| memory/v4-orchestrator.ts | retrieval-orchestrator.ts |
| memory/v4-storyteller.ts | storyteller.ts |
| memory/v4-context.ts | context-builder.ts |

保留不可變的已存在 SQL migration 檔、歷史報告、協議/資料格式版本，以及既有資料 ID 命名（例如 v5:subject storage key）若移除版本字串會無謂改變穩定 ID。不要單純用 grep v2/v3 判定舊程式；判斷是否仍可啟動舊演算法，清除 active compatibility。

### P4-B：測試與驗收

保留最新測試，改寫可覆蓋共用功能的舊測試；只刪除真正驗證 retired behavior 的案例。不要用大量 skip 讓 build 變綠。

最小回歸矩陣（按 repo 現行 test runner 執行）：

| 編號 | 驗收 |
|---|---|
| T01 | fresh SQLite/PG 啟動唯一 pipeline，舊 config version 被拒絕 |
| T02 | Session event / Document 手動或事件觸發 → raw → wiki-first publication，無同步 Matcher |
| T03 | 獨立 Subject Wiki、attributes/states、跨 Subject edges、零 Edge Event；壞 quote/非法 state edge/self-loop 被拒絕 |
| T04 | keyword/alias seed → event embedding activation → net；不呼叫舊 vector search |
| T05 | Planner skip/timeout/empty；Wiki-only/identity-only/state-only，Storyteller 適當跳過，沒有舊版 fallback |
| T06 | canonical merge、alias recall、redirect flatten、uncertain 不 merge；revoke/undo 後 stale facts/state/embedding 失效 |
| T07 | Graph ACL：private/shared/bot/thread provenance、Source Revoke 與最終 revalidation |
| T08 | 僅兩類向量，budget/timeout/retry/readiness/Cloud Tasks 不重送已完成工作 |
| T09 | LLM Registry 7 tasks、Prompt Schema、Provider/Role 配置、Release upgrade 與 runtime/host fingerprint 一致 |
| T10 | Ingest Inspector Raw JSON、Token Usage、失敗原因、revalidate/regenerate/resume、embedding retry |
| T11 | Explorer overview、Subject/Wiki focus、Edge/Event details、Related Events、搜尋與空資料狀態 |
| T12 | Graph-only reset fixture（不損失 raw/非 Graph）、migration fresh/replay、舊 Job 重送隔離 |
| T13 | Native Agent、Host Context envelope/HMAC compatibility、bot operations 與非 Graph 原有測試 |

優先使用現有 tests/graph-v5-ingest.test.ts、graph-v5-dreaming-merge.test.ts、graph-v5-e2e-retrieval.test.ts、graph-v4-event-activation.test.ts、graph-v4-runtime.test.ts，加上 provenance/explorer/ingest-reliability/LLM/migrations/runtime 測試，隨命名重構轉換 fixture。執行 examples/copilotkit 的 npm run build 與對應測試、Python host/runtime 測試、repo 正式 migration gate 或目前維護的 scripts/test.sh。實際指令以 package.json 和現行部署文件核對。若非必要外部 LLM 或環境不可用，報告未執行項及原因；不能把 mock 測試聲稱為 live smoke。

### P4-C：部署文件與操作順序

更新 `docs/CODEX_DEPLOYMENT.md` 為現行唯一部署狀態，而非在舊 V1–V5 流程後一直追加例外。保留正常 fence、schema migration、image build、release、health、實際 GCP 資源狀態。取消 V2/V3 retrieve 切換、舊 V1/V2 compiler 選項、舊向量 backfill 指令、舊 task hash compatibility。

正式部署最小順序：

1. **Plan：** 盤點 GCP Cloud Run runtime/host/worker/scheduler/preparation、Cloud SQL、Cloud Tasks/Scheduler、實際 config、migration ledger、Active Release、object storage 的現況，與文件對齊。確認 scope/DB 及已核准 Graph-only reset；不直接操作整個 production 資料庫或 bucket。
2. **Prepare：** 建置/驗證新 Image（包含 Python Host 與 TS Runtime 的一致 Task Contract），先在隔離 DB 跑完 reset/migration/release upgrade 和 smoke。準備新的配置與 stateful deployment 文件。
3. **Fence：** 使用目前正式的 maintenance/drain/epoch 機制，停止 admission、新 Graph/Completion delivery、Graph worker/scheduler 與可能再寫入 Graph 的舊 revision；驗證無未結束 lease/writers。不得以刪除 IAM 安全控制取代清理範圍確認。
4. **Graph-only Reset：** 執行 dry-run、核對 allowlist/目標和摘要，再執行 scoped clear。舊 Graph 不需要備份作為產品恢復路徑；是否保留一般維運 DB 快照依現有部署政策，不阻擋重構。保留原始來源及非 Graph 資料。
5. **Migrate + Release：** 套用 cleanup migration，處理舊 Cloud Tasks deliveries，升級 Active/Draft Contract；若順序因 FK 或 upgrade tool 有先決條件，在部署文件清楚記錄並以隔離測試驗證。禁止開放舊 writer 在新 schema/contract 上執行。
6. **Deploy：** 配置移除 version switches，部署所有需同步的 runtime、host、worker、scheduler/job；維持 Dreaming apply 安全開關。若前端有編譯/route/Inspector 變更，更新相應 Vercel/frontend。
7. **Smoke & Open：** 維護模式可測 health/DB/contract、空 Graph/Explorer、隔離的新 source 走 ingest/event/keyword expansion/context、Dreaming dry-run、source revoke；真實 LLM provider smoke 如有權限與有效設定則補做。驗證後恢復派送並開 fence，確認新 session 自動 ingest。若 maintenance 模式測試需要 scoped test admission，沿用現有安全路徑，不跳過 ACL。
8. **Stateful update：** 寫回實際 commit、migration head、部署 revision/image、active contract、resource/config、狀態和測試。記錄已完成 reset 與清理結果，不把一次性 reset 留成每次 deploy 的必跑步驟。

**失敗處理：** Reset 前可安全停止部署；Reset/migration 後若失敗，保留 maintenance fence，修正新版本再部署。不能直接將舊 Image 指向新 schema/contract 或重新打開舊 worker。若需要完整回退，必須有匹配的 schema/config/release/映像恢復方案才可操作；本 MVP 不實作舊 Graph 自動恢復、不保留舊 runtime pipeline。

---

## 7. 交付物及 Definition of Done

交付：
- 程式、測試、SQLite schema、Postgres 新 migration、受控 reset/upgrade 工具及配置。
- `docs/CODEX_DEPLOYMENT.md`（stateful 更新）。
- `docs/GRAPH_MEMORY_ARCHITECTURE.md`（唯一現行架構；Ingest/Retrieve/Dreaming、表、LLM Task、Embedding、Job/ACL；舊報告保留歷史但非現行操作手冊）。
- `docs/GRAPH_MEMORY_SINGLE_PIPELINE_CLEANUP_MVP_REPORT.md`（base/head commit、各 Part 變更、退役清單、驗收命令/結果、實際資料清理範圍與部署狀態、未完成事項）。
- 正式部署未被單獨執行時，報告標明「未部署」，不得宣稱線上記憶已清空。

最終驗收：

| 指標 | 基準 | 目標 |
|---|---:|---:|
| Ingest 執行路徑 | 3 | 1 |
| Retrieve 執行路徑 | 3 | 1 |
| Dreaming 管線 | 1 | 1 |
| Graph LLM 生成 Tasks（不含 agent_primary 與 embedding） | 14 | 7 |
| 需維護的向量索引種類 | 4 | 2 |
| 舊 Compiler/Retrieve 選項 | 多組 | 0 |
| 可執行舊 Task Fingerprints | 3 組相容 | 0 |
| 舊 Graph 資料轉換 / replay | 可能需要 | 不執行 |

- [ ] 無 active 舊管線/舊 LLM schema dispatch/舊 vector worker，程式不再建構它們。
- [ ] 不因刪除 V2/V3 名稱而破壞最新版共用程式。
- [ ] 所有新功能及安全回歸測試通過，無不必要的 version branches。
- [ ] Graph-only reset 不影響原始原件、Bot/Thread、LLM 配置、ACL、Migration History 與非 Graph 資料。
- [ ] Runtime/Host/Worker/前端一致使用最新 task contract。
- [ ] State、Event、Canonical、Dreaming、Revoke 和 Explorer 維持最新版行為。
- [ ] Deploy 文件可獨立指導 Codex 運行，無需選擇舊 Graph 版本。

---

## 8. 盤點依據與限制

下列連結固定在基準 commit，便於 agent 核對實作依賴。

- [V5 實作報告](https://github.com/jiangweitaiwan/hermes_agui/blob/5137f066115f9058100d4ddccd2cdf7516e22e35/docs/GRAPH_MEMORY_V5_WIKI_FIRST_DREAMING_MVP_REPORT.md)
- [V4 Event Activation 實作報告](https://github.com/jiangweitaiwan/hermes_agui/blob/5137f066115f9058100d4ddccd2cdf7516e22e35/docs/GRAPH_MEMORY_EVENT_ACTIVATION_MVP_REPORT.md)
- [Compiler](https://github.com/jiangweitaiwan/hermes_agui/blob/5137f066115f9058100d4ddccd2cdf7516e22e35/examples/copilotkit/server/graph/compiler.ts)
- [Runtime Memory Manager](https://github.com/jiangweitaiwan/hermes_agui/blob/5137f066115f9058100d4ddccd2cdf7516e22e35/examples/copilotkit/server/memory/runtime-memory-manager.ts)
- [Provider](https://github.com/jiangweitaiwan/hermes_agui/blob/5137f066115f9058100d4ddccd2cdf7516e22e35/examples/copilotkit/server/graph/provider.ts)
- [Evolution / Embedding Worker](https://github.com/jiangweitaiwan/hermes_agui/blob/5137f066115f9058100d4ddccd2cdf7516e22e35/examples/copilotkit/server/graph/evolution.ts)
- [Cloud Tasks 查詢](https://github.com/jiangweitaiwan/hermes_agui/blob/5137f066115f9058100d4ddccd2cdf7516e22e35/examples/copilotkit/server/graph/tasks.ts)
- [Stage Runtime](https://github.com/jiangweitaiwan/hermes_agui/blob/5137f066115f9058100d4ddccd2cdf7516e22e35/examples/copilotkit/server/graph/stage-runtime.ts)
- [Ingest Actions](https://github.com/jiangweitaiwan/hermes_agui/blob/5137f066115f9058100d4ddccd2cdf7516e22e35/examples/copilotkit/server/graph/ingest-actions.ts)
- [LLM Control Contract](https://github.com/jiangweitaiwan/hermes_agui/blob/5137f066115f9058100d4ddccd2cdf7516e22e35/examples/copilotkit/server/llm/control-contract.ts)
- [022 V5 Migration](https://github.com/jiangweitaiwan/hermes_agui/blob/5137f066115f9058100d4ddccd2cdf7516e22e35/examples/copilotkit/server/storage/migrations/022_graph_memory_v5.sql)
- [CODEX_DEPLOYMENT.md](https://github.com/jiangweitaiwan/hermes_agui/blob/5137f066115f9058100d4ddccd2cdf7516e22e35/docs/CODEX_DEPLOYMENT.md)

計畫基於之前的 GitHub 程式碼盤點，並以本次使用者確認「舊 Graph 記憶不需保留」為決策。未實際讀取 GCP 線上 DB/Runtime Config/secret 或部署狀態，也未修改 repo、執行測試、刪除資料。涉及實際 DDL、物件 key、Cloud Tasks scope、來源所在位置的清理細節，實作者必須按最新 HEAD 和實際環境核實。
