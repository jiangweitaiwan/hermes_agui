# Timeout & Embedding Dimension MVP 實作報告

## 基準與範圍

- Repository：`jiangweitaiwan/hermes_agui`。
- 基準：`main` / `fa65b6ed70e292dc313ac9db88a03619e31c4109`。
- 實作分支：`timeout-dimension-mvp`。
- 採 MVP，沒有新增 Task Role、管理資料表、Pipeline Write API、Embedding Worker、Checkpoint、Resume、Hot Reload 或 ANN 優化；Prompt 與 LLM 輸出 Schema 未修改。

## Timeout 配置來源與生效方式

`server/graph/budgets.ts` 定義 Zod Schema 與向後相容預設，接入既有 bootstrap、RetrievalConfig 與 loadEvolution：

| Runtime Config | 預設 | 生效範圍 |
| --- | ---: | --- |
| `graph.evolution.timeoutMs` | 480000 ms | Runtime／Worker 共用 MemoryEvolution 的 WikiCompiler，Document／Session jobs |
| `graph.embeddingBudget.ingestDeadlineMs` | 30000 ms | 每批 Wiki section 或 edge embedding 操作 |
| `graph.embeddingBudget.retrieveDeadlineMs` | 750 ms | Wiki／V2／V3 query embedding |

獨立 Ingest CLI 既有配置檔新增 `timeoutMs`、`embeddingBudget`，使用相同 Schema 與預設，部署時須由同版 Runtime Config 產生對應值。正式入口已移除覆蓋 Compiler budget 的固定 120000 ms。Provider timeout 仍由各 Task Role 控制，沒有將 Compiler budget 當成 Provider timeout。

Registry 原本已有 primary stage deadline 包住 Retry／Fallback，並透過 Release pin 解析每階段角色；沿用這套機制。Query Parser／Storyteller 使用 Registry 時不再額外套用本地 2000／1500 ms 上限，讓既有 LLM Management 的設定生效；Legacy adapter 保留原有明確 timeout。

Embedding 有效時間是 Role Timeout、單次操作 Deadline、父層剩餘期限三者的最小限制；同一個 AbortSignal 向下送到 Provider HTTP request。即使 mock provider 不理會取消，bounded Promise 也會停止等待。Wiki 向量更新的外層 retry 共用同一操作期限，不會因重試重新取得完整 budget。

Compiler 的階段呼叫受 bounded cancellation 保護，在各階段及 Publish 前檢查 abort，timeout 沿用 queue failure 處理，不會將 timeout 標示為成功。已完成資料庫交易沿用既有 Publish 語意，沒有跨階段 rollback。

## LLM Management 與 Embedding Lock

- `GET /api/admin/llm/tasks` 追加 `pipelineBudgets`，值來自 API Runtime 啟動載入的配置，與 Active Release 分離。
- Tasks 頁新增唯讀 Pipeline Budgets 元件，無前端硬編碼的 budget 值，不參與 Draft／Validate／Publish。
- 此值只代表提供 API 的 Runtime，不代表所有 Worker 的即時狀態；配置變更需重新部署／載入。
- 既有資料庫 `embedding_identity` 已排除模型呼叫參數，無需重構後端 Lock。前端改為只鎖 Provider／Model 身分欄位，Timeout／Retries／Max Tokens 繼續可編輯。
- Timeout 調整不改 Embedding fingerprint；新工作使用新發布 Release，執行中工作沿用 pin。

## Dimension、Identity 與資料庫

實際程式盤點發現，基準的 `graph_embeddings.vector` 是 text，`graph_edge_embeddings.vector` 是 jsonb，沒有 pgvector extension、HNSW 或 IVFFlat 索引；原有檢索採應用層 Exact cosine。計畫書假設已有 pgvector 與實際程式不同，因此採新增 Migration 的方式導入所要求的欄位型別。

新增 `019_graph_vector_2048.sql`：

- 取得兩張向量表的排他鎖，遇到任何舊向量或 pending/running Graph job 即拒絕執行；不刪除或轉換既有資料。
- 建立／沿用 public schema 的 pgvector extension，兩張 vector 欄位轉為 `vector(2048)`。
- edge dimension metadata 增加等於 2048 的約束。
- 不新增 ANN 索引；標準 vector ANN 上限 2000 維。保留所有一般索引及既有 Exact Search、距離計算、排序與 ACL／來源有效性語意。
- Bootstrap 仍由既有 Migration runner 依序執行，未改寫歷史 Migration。

Runtime／managed／Vertex／Registry 範例配置與 managed approved seed 均改為 2048，Role Timeout 改為計畫目標值。OpenAI compatible request 沿用 dimensions，Vertex 沿用 outputDimensionality，Ingest／Retrieve 使用同一個 encoder 與 fingerprint。新增明確 dimension mismatch 檢查與 expected／actual 診斷；有限數值、非零向量等原有驗證保留，不截斷、不補零、不降維。一般 Provider 單元測試仍可用小向量測試通用 adapter；PostgreSQL durable vector fixture 已調整為 2048。

新增既有控制 CLI 的 `init-2048` 命令，用於一次性空資料庫更新：要求 maintenance fence、空向量表、無待處理 job、Schema 已為 2048、無未發布 Draft 變更；使用既有 Release／Draft／Audit 機制，保留 Embedding Lock 與歷史 Release。其同步目標 Embedding 身分與 Graph Role Timeout，保留其他模型與 Prompt。命令不會自行更新任何正式環境。

正式資料庫、Provider 真實回應與 Active Release 尚未連線驗證／修改，因此「已發布的正式身分為 2048」尚不能宣告完成；實際部署須依 `CODEX_DEPLOYMENT.md` 完成確認與套用。

## Logging

沿用既有 console structured logging 與 LLM observer：Compiler 記錄 Job ID、budget、elapsed 及 timeout／aborted／failed；Embedding 記錄 operation（ingest／retrieve）、Role timeout、operation deadline、effective local budget、elapsed；Registry 保留 parser／matcher／relations／query／story 階段與 Release／Job 關聯。父層若較早 abort，實際執行時間仍較短；日誌的 effectiveTimeoutMs 表示本層 Role 與 operation 的上限，父層剩餘毫秒數不由 AbortSignal 反推。Dimension mismatch 只記 expected／actual，不記密鑰或完整向量。

## 驗證

最終測試結果：

- `HERMES_PYTHON=<環境 Python> AGUI_MIGRATION_TEST_DATABASE_URL=<隔離測試庫> npm test -- --reporter=dot --exclude tests/llm-vertex-flow.test.ts`：50 個檔案通過、10 個依環境條件跳過；301 tests passed、33 skipped。包含新增 7 個 Timeout／Dimension 測試、2 個實際 PostgreSQL 測試及 3 個 Migration prefix／rerun 測試。
- `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium npx playwright test -c playwright.timeout-dimension.config.ts`：1 passed。
- `npm run build`：TypeScript 檢查與 Vite production build 通過；Vite 保留既有大型 chunk 提醒。
- `python scripts/check`：17 項檢查僅 no-tmp 失敗，其餘通過；Code Health 無 blocking／advisory。
- `git diff --check`：通過。
- SQL 驗證環境：獨立 Docker PostgreSQL 16.16、pgvector 1.0.0。驗證包括非空表拒絕且資料不變、兩個 vector(2048) 型別、2048 寫入／Exact cosine query、錯誤維度拒絕、沒有 ANN 索引，以及受 maintenance／embedding fence 控制的 Active Release 初始化與冪等重跑。CI／staging 維持 PostgreSQL 17 major，改為固定 digest 的 pgvector Image；本機嘗試拉取 pg17 時因巢狀 Docker storage 空間不足而未完成，因此本次 SQL 實測版本為 PostgreSQL 16，正式 PostgreSQL 版本與 extension 必須在部署前確認。

新增測試涵蓋配置預設／覆寫／非法值、Fake Timer 的 30000／750 ms Deadline、父層取消、Provider 優先期限、Compiler 取消及後續階段阻止、2048 request／response、Mismatch 拒絕、Timeout 不改 identity、真實 SQL Migration 與受控空資料初始化，以及 Chromium 的唯讀 Budget／Embedding Lock 操作。

已確認的環境限制：完整回歸中的 `llm-vertex-flow.test.ts` 在 Python Host 匯入時因環境缺少 `ruamel.yaml` 失敗，並非本次功能斷言失敗；已記錄並另外執行其餘測試。全專案 `scripts/check` 的 no-tmp 規則命中基準版本既有的 7 個 literal，分布於 host config、舊報告與 artifacts，本次未改動這些檔案。

## 部署與限制

基準沒有 `CODEX_DEPLOYMENT.md`，本次新增操作文件，明列流量隔離、空資料預檢、Provider 真實驗證、Migration、Runtime Config、Active Release、服務部署與 smoke 的順序。Cloud Tasks 既有 deadline 預設 600 秒；Worker request 與其他上游 timeout 必須容納 480 秒 Compiler、Embedding／Publish／狀態更新，建議至少 900 秒並按實際批次數檢查。未更動或擴充舊 CI/CD recovery 架構，僅替換既有 staging／測試 PostgreSQL Image，使其具備 Migration 必要的 pgvector。

本次未執行正式 Image 發布、正式 Migration、正式 Release 更新或 Ingest／Retrieve smoke。計畫提供的基準未包含具體部署目標與既有直接部署文件；使用範例的假專案或測試 Provider 不能視為正式部署。所有正式狀態檢查與流量恢復須在實際部署時完成。

## 修改檔案清單

以下路徑均相對於 repository root：

- `.github/workflows/llm-acceptance.yml`
- `.github/workflows/llm-ci.yml`
- `CODEX_DEPLOYMENT.md`
- `deploy/gcp/compose.staging.yaml`
- `deploy/gcp/llm-registry.vertex.example.json`
- `deploy/gcp/runtime.example.json`
- `deploy/gcp/runtime.managed.example.json`
- `deploy/gcp/runtime.vertex.example.json`
- `docs/TIMEOUT_DIMENSION_MVP_REPORT.md`
- `examples/copilotkit/frontend/LLMManagement.tsx`
- `examples/copilotkit/frontend/PipelineBudgets.tsx`
- `examples/copilotkit/playwright.timeout-dimension.config.ts`
- `examples/copilotkit/server/bootstrap.ts`
- `examples/copilotkit/server/graph/budgets.ts`
- `examples/copilotkit/server/graph/compiler-v2.ts`
- `examples/copilotkit/server/graph/compiler.ts`
- `examples/copilotkit/server/graph/edge-embedding.ts`
- `examples/copilotkit/server/graph/embedding.ts`
- `examples/copilotkit/server/graph/evolution.ts`
- `examples/copilotkit/server/graph/ingest-cli.ts`
- `examples/copilotkit/server/graph/provider.ts`
- `examples/copilotkit/server/graph/query-config.ts`
- `examples/copilotkit/server/graph/query-parser.ts`
- `examples/copilotkit/server/graph/types.ts`
- `examples/copilotkit/server/llm/client.ts`
- `examples/copilotkit/server/llm/control-api.ts`
- `examples/copilotkit/server/llm/control-bootstrap.ts`
- `examples/copilotkit/server/llm/control-cli.ts`
- `examples/copilotkit/server/llm/control-store.ts`
- `examples/copilotkit/server/llm/embedding-observability.ts`
- `examples/copilotkit/server/llm/empty-dimension-init.ts`
- `examples/copilotkit/server/llm/providers/openai-compatible.ts`
- `examples/copilotkit/server/llm/providers/vertex.ts`
- `examples/copilotkit/server/memory/storyteller.ts`
- `examples/copilotkit/server/storage/migrations/019_graph_vector_2048.sql`
- `examples/copilotkit/tests/browser/timeout-dimension.spec.ts`
- `examples/copilotkit/tests/fixtures/timeout-dimension-server.ts`
- `examples/copilotkit/tests/llm-embedding-durable.test.ts`
- `examples/copilotkit/tests/migrations.test.ts`
- `examples/copilotkit/tests/timeout-dimension.pg.test.ts`
- `examples/copilotkit/tests/timeout-dimension.test.ts`
