# Graph Memory Timeout & Embedding Dimension MVP 實作計畫 V2

## 1. 專案資訊

- Repository：[https://github.com/jiangweitaiwan/hermes_agui.git](https://github.com/jiangweitaiwan/hermes_agui.git)
- Branch：`main`
- 建議計畫文件：`docs/GRAPH_MEMORY_TIMEOUT_DIMENSION_MVP_PLAN_V2.md`
- 實作報告：`docs/GRAPH_MEMORY_TIMEOUT_DIMENSION_MVP_REPORT.md`

本計畫取代上一版 Graph Memory Timeout & Embedding Dimension MVP 實作計畫。若既有實作已完成部分功能，應直接沿用，避免重複開發。

## 2. 實作目標

本次優化集中在四個項目：

1. 確保 Graph Memory 各階段的 LLM Timeout 由既有 LLM Management 管理，且實際執行時生效。
2. 將 Graph Memory 管線的外層 Timeout 統一納入 Runtime Config。
3. 在 LLM Management 前端新增唯讀的 Pipeline Budgets 區塊。
4. 將 Graph Memory Embedding Dimension 一次性調整為 2048 維。

目前已確認目標 Embedding Model 為 2048 維，且 Graph Memory 尚無需要保留的既有資料，因此不需要設計跨維度資料遷移及重新向量化機制。

## 3. 設計原則

- 採 MVP 原則。
- 沿用既有 LLM Registry、Draft、Validate、Publish 機制。
- LLM Management 負責模型及模型呼叫參數。
- Runtime Config 負責執行管線的時間預算。
- 不新增 LLM Task Role。
- Ingest 與 Retrieve 共用同一個 Embedding Model。
- 不新增配置管理資料表。
- 不新增獨立的 Pipeline Management API。
- 不新增 Checkpoint 或階段性恢復機制。
- 不修改 Parser、Matcher、Abstractor、Storyteller 的 Prompt 與輸出 Schema。
- 不改變現有 Graph Memory 的資料結構與檢索策略，Embedding Dimension 相關調整除外。

---

## Part 1：LLM Management Timeout 管理

### 1.1 沿用既有 Task Roles

確認以下 Task Role 的 `timeoutMs` 能透過既有 LLM Management 設定，並在實際 LLM 呼叫時生效。

| Task Role         | 建議初始 Timeout |
| ----------------- | ------------ |
| `graph_parser`    | 120000 ms    |
| `graph_matcher`   | 60000 ms     |
| `graph_relations` | 120000 ms    |
| `graph_query`     | 2000 ms      |
| `graph_story`     | 1500 ms      |
| `graph_embedding` | 30000 ms     |

以上為本次目標初始配置。部署時應同步確認目前 Active Release 的實際設定，不可只修改程式預設值而忽略已發布的配置。

### 1.2 Timeout 生效機制

沿用既有 LLM Registry 的 Timeout、Retry、Fallback 及 Release Pinning 機制。

要求：

- LLM 呼叫使用所屬 Release 的 Task Role 配置。
- 不在 Graph Memory 各階段重複定義 Provider Timeout。
- Retry 與 Fallback 不得突破該階段的整體時間預算。
- 上游 AbortSignal 必須能向下傳遞。
- 新工作使用新發布的 Release。
- 執行中的工作保留原有 Release Pinning 行為。

### 1.3 Embedding Timeout 與 Model Lock

檢查既有 Embedding Lock 是否同時限制 `timeoutMs` 的修改。

Embedding Model、Provider、Dimension 等會影響向量相容性的配置，應繼續遵循既有 Lock 機制。

若現有 Lock 同時阻止修改 Timeout，應以最小改動將 Timeout 等純執行參數與向量身分配置區分，使 Timeout 可以透過既有 LLM Management 修改，而不需要解除 Embedding Model Lock。

不重構整套 Embedding Lock 機制。

---

## Part 2：Graph Memory Pipeline Timeout

### 2.1 Runtime Config

在既有 `runtime.json` Schema 中新增以下配置。

建議結構：

```
{
  "graph": {
    "evolution": {
      "timeoutMs": 480000
    },
    "embeddingBudget": {
      "ingestDeadlineMs": 30000,
      "retrieveDeadlineMs": 750
    }
  }
}
```

Codex 應依照目前 Runtime Config 的實際結構整合，不需要為了符合上述範例而重構既有 Schema。

| 配置                          | 預設值       | 用途              |
| --------------------------- | --------- | --------------- |
| Compiler Job Timeout        | 480000 ms | Compiler 整體執行時間 |
| Ingest Embedding Deadline   | 30000 ms  | 寫入向量的外層時間預算     |
| Retrieve Embedding Deadline | 750 ms    | 查詢向量的外層時間預算     |

所有新增欄位必須具有預設值，確保舊版 Runtime Config 可以正常載入。

配置應透過既有 Runtime Config Loader 與 Schema Validation 管理，不另外建立 Config Loader。

### 2.2 Compiler Job Timeout

優先檢查：

- `server/graph/compiler.ts`
- `server/graph/evolution.ts`
- Graph Memory Ingest CLI
- Document Ingest 入口
- Session Ingest 入口

將目前固定的 Compiler Timeout（120000 ms）改為從 Runtime Config 讀取，預設為 480000 ms。

所有使用 WikiCompiler 的正式執行入口應使用相同配置來源。

避免出現 Compiler 已支援新配置，但呼叫端仍傳入固定 120000 ms 的情況。

Compiler Timeout 到期後：

- 中止仍在執行的可取消操作。
- 不再啟動新的 Compiler 階段。
- 沿用既有 Job Failure 處理機制。
- 不將 Timeout 誤判為成功。
- 不新增 Checkpoint 或 Resume 機制。

已經完成的資料庫交易依照既有 Publish 語意處理，不新增跨階段 Rollback。

### 2.3 Ingest Embedding Deadline

優先檢查：

- `server/graph/embedding.ts`
- `server/graph/edge-embedding.ts`
- 其他 Graph Memory 向量寫入入口

目前共用的 `boundedEmbedding` 存在固定的外層 Deadline，應將 Deadline 改為可由呼叫端傳入。

Ingest 路徑使用：

```
ingestDeadlineMs = 30000
```

適用於 Graph Memory 中所有使用該 Embedding 路徑的向量寫入操作。

要求：

- 不再受到 Retrieve 的 750 ms Deadline 限制。
- Embedding Provider Timeout 由 `graph_embedding` Role 管理。
- 外層 Deadline 由 Runtime Config 管理。
- 沿用既有 Embedding Failure 與資料一致性處理方式。
- 不新增 Embedding Queue 或獨立 Worker。
- Deadline 適用於單次受控 Embedding 操作，而不是整份 Document 的全部向量寫入時間。

### 2.4 Retrieve Embedding Deadline

Retrieve 路徑使用：

```
retrieveDeadlineMs = 750
```

即使 `graph_embedding.timeoutMs` 設定為 30000 ms，Retrieve Embedding 仍必須受到 750 ms 的外層限制。

Timeout 後沿用既有 Retrieval Fallback 行為，不等待完整的 Provider Timeout。

本次不修改 Retrieve 的整體 Runtime Deadline，也不重新設計檢索策略。

### 2.5 Timeout 優先順序

有效時間預算取以下限制中的最小值：

```
Effective Timeout =
  min(
    Provider / Task Role Timeout,
    Operation Deadline,
    Remaining Parent Deadline
  )
```

例如：

```
graph_embedding.timeoutMs = 30000 ms

Ingest:
min(30000, 30000) = 30000 ms

Retrieve:
min(30000, 750) = 750 ms
```

若上游剩餘時間更短，則以上游 Deadline 為準。

應確認 Deadline 不只停止等待 Promise，也能透過既有 AbortSignal 機制取消支援取消的底層 Provider Request。

---

## Part 3：LLM Management 前端

### 3.1 保留既有 Tasks 管理介面

沿用目前的分類：

- Agent
- Ingest
- Retrieval
- Embedding

既有 Timeout、Retries、Max Tokens 編輯介面維持不變。

不新增另一套 Timeout 編輯表單。

### 3.2 新增 Pipeline Budgets 唯讀區塊

在 LLM Management 頁面新增：

```
Pipeline Budgets                       Read-only

Compiler Job Timeout           480000 ms
Ingest Embedding Deadline       30000 ms
Retrieve Embedding Deadline       750 ms

Managed by Runtime Config.
Changes require runtime configuration reload.
```

要求：

- 顯示 Runtime Config 實際載入的有效值。
- 不在前端 Hardcode 數值。
- 不提供編輯功能。
- 不納入 Draft、Validate、Publish 流程。
- 不因 LLM Release 切換而改變 Pipeline Budgets。
- 明確標示此區塊由 Runtime Config 管理。

### 3.3 API 整合

優先擴充既有 LLM Management 查詢 API，例如 `GET /api/admin/llm/tasks`，若實際路由結構不同，則使用最合適的既有讀取端點。

建議新增回傳欄位：

```
{
  "pipelineBudgets": {
    "compilerTimeoutMs": 480000,
    "ingestEmbeddingDeadlineMs": 30000,
    "retrieveEmbeddingDeadlineMs": 750
  }
}
```

保持既有 API Response 的向後相容性。

不新增 Pipeline Budget 的 Write API。

若 Runtime 與 Worker 分別載入 Runtime Config，部署時必須確保兩者使用一致的配置版本。前端顯示的是提供 API 的 Runtime 所載入的配置，不應將其誤稱為所有 Worker 的即時狀態。

---

## Part 4：Embedding Dimension 調整為 2048

### 4.1 目標

將 Graph Memory 的 Embedding Dimension 統一為：

```
2048
```

Ingest 與 Retrieve 必須使用相同的 Embedding Model、Dimension 及向量空間。

本次不新增 Model Role，不建立多維度向量共存機制。

### 4.2 盤點所有 Dimension 配置

Codex 必須檢查以下範圍：

- Runtime Config。
- LLM Registry Embedding Model Configuration。
- Embedding Provider Adapter。
- OpenRouter Embedding Request。
- Embedding Model Identity。
- Graph Memory Embedding Validation。
- PostgreSQL pgvector Column。
- Vector Index。
- SQL Migration。
- Bootstrap Schema。
- Seed Configuration。
- 測試 Fixtures。

確認所有 Graph Memory 相關的 Dimension 設定統一為 2048。

避免對 Repository 中其他不相關的向量維度進行全域文字替換。

### 4.3 Embedding Provider

確認目前指定的 Embedding Model 實際回傳 2048 維向量。

如果 Provider 支援指定 `dimensions` 參數，且目標模型需要此參數才能輸出 2048 維，則在既有 Provider Adapter 中傳入：

```
{
  "dimensions": 2048
}
```

若模型原生輸出即為 2048 維，且不支援此參數，則不額外傳入。

不得使用以下方式處理 Dimension 不符：

- 截斷向量。
- 補零。
- 自動降維。
- 忽略 Dimension Validation。

### 4.4 Embedding Validation

保留既有 Embedding Response Validation，確認：

```
embedding.length === 2048
```

同時確認向量元素符合既有數值有效性要求。

若 Provider 回傳非 2048 維向量：

- 拒絕寫入。
- 不執行不相容的向量查詢。
- 回傳明確的 Dimension Mismatch 錯誤。
- 記錄 Expected Dimension 與 Actual Dimension。
- 不記錄 API Key 或完整向量內容。

### 4.5 PostgreSQL Schema Migration

盤點所有 Graph Memory 使用的 pgvector Column，將相關欄位調整為：

```
vector(2048)
```

使用既有 Migration 機制新增 Migration，不直接修改已經套用至正式環境的歷史 Migration。

執行 Migration 前，確認受影響的向量資料表及 Embedding Identity 狀態。

由於目前 Graph Memory 預期為空：

- 不實作既有向量轉換。
- 不實作批次 Re-embedding。
- 不新增臨時向量資料表。
- 不支援新舊 Dimension 並存。

若部署前發現存在需要保留的舊向量資料，應停止 Migration 並回報，不得擅自清除資料。

### 4.6 pgvector Index 相容性

特別注意：pgvector 的標準 `vector` HNSW／IVFFlat 索引支援上限為 2000 維，2048 維可能無法直接沿用既有索引定義。

Codex 必須確認目前部署的 pgvector 版本、索引類型及查詢方式。

本次 MVP 優先採用：

- 資料欄位維持 `vector(2048)`。
- 若現有 ANN Index 不支援 2048 維，移除該不相容的索引定義。
- 暫時使用 Exact Vector Search。
- 保留原有距離計算方式與檢索語意。
- 保留其他一般資料庫索引。

目前 Graph Memory 為空，初期資料量較小，因此不需要在本次實作中額外導入 `halfvec` Expression Index、Quantization 或其他 ANN 索引優化。

待資料量增長後，再獨立評估向量索引效能。

### 4.7 Embedding Model Identity

同步更新既有 Embedding Model Identity 中與 Dimension 有關的欄位。

確保以下配置一致：

```
Active LLM Release
        ↓
Embedding Model Identity
        ↓
Provider Output Dimension
        ↓
PostgreSQL Vector Column

Dimension = 2048
```

若既有 Embedding Lock 因舊 Dimension 而阻擋更新，應使用既有的空資料庫初始化或受控配置更新機制完成一次性調整。

不永久停用 Embedding Lock。

---

## Part 5：Logging

沿用既有 Logging 機制，補充必要的 Timeout 診斷資訊。

建議記錄：

```
{
  "stage": "graph_embedding",
  "operation": "ingest",
  "providerTimeoutMs": 30000,
  "operationDeadlineMs": 30000,
  "effectiveTimeoutMs": 30000,
  "elapsedMs": 30001,
  "result": "timeout"
}
```

應能區分：

- Compiler Job Timeout。
- Parser Timeout。
- Matcher Timeout。
- Abstractor Timeout。
- Ingest Embedding Timeout。
- Retrieve Embedding Timeout。
- Embedding Dimension Mismatch。

沿用既有 Job ID、Document ID、Thread ID 等關聯資訊。

不新增 Logging Service、Monitoring Dashboard 或資料庫紀錄表。

---

## Part 6：測試

僅新增及調整本次功能相關的必要測試，不建立額外的品質評估或大型驗收框架。

### 6.1 Runtime Config

- 舊版 Runtime Config 可以正常載入。
- 新增配置具有正確預設值。
- 自訂 Timeout 可以正確載入。
- 非法 Timeout 值會被拒絕。

### 6.2 Compiler

- Compiler 使用 Runtime Config 的 Timeout。
- 呼叫端不存在覆蓋新配置的舊固定值。
- Timeout 到期後不再執行後續 Compiler 階段。
- 上游 AbortSignal 可以正確傳遞。

### 6.3 Embedding

- Ingest 使用 30000 ms Deadline。
- Retrieve 使用 750 ms Deadline。
- Provider Timeout 小於外層 Deadline 時，以 Provider Timeout 為準。
- 上游 Deadline 小於兩者時，以上游 Deadline 為準。
- 2048 維向量通過 Validation。
- 非 2048 維向量被拒絕。
- Ingest 與 Retrieve 使用相同 Embedding Model Identity。

Timeout 測試應使用 Mock 或 Fake Timer，不需要實際等待 30 秒或 480 秒。

### 6.4 Database

- Migration 可以正常執行。
- Graph Memory 相關 Vector Column 為 2048 維。
- Bootstrap 可以建立正確的 Schema。
- 2048 維向量可以正常寫入及查詢。
- 不存在不相容的 Vector Index。
- 存在需要保留的舊向量時，不會擅自刪除資料。

### 6.5 Frontend

- 既有 LLM Management Timeout 可以正常修改及發布。
- Embedding Timeout 修改不會改變 Embedding Model Identity。
- Pipeline Budgets 正確顯示 API 回傳值。
- Pipeline Budgets 不可編輯。
- 既有 LLM Management 功能不受影響。

---

## Part 7：部署

沿用目前專案的 Codex 直接部署路徑，依照既有 `CODEX_DEPLOYMENT.md` 操作。

不恢復或擴充舊 CI/CD Recovery 基礎設施。

部署順序：

1. 確認目前 Graph Memory 資料狀態。
2. 確認目標 Embedding Model 實際輸出 2048 維。
3. 完成程式修改及必要測試。
4. Build 新版 Image。
5. 暫停受影響的 Graph Memory Ingest 與 Retrieve 流量，避免新舊 Dimension 混用。
6. 執行 PostgreSQL Migration。
7. 更新 Runtime Config。
8. 同步更新 Embedding Model Identity 與 Active LLM 配置。
9. 部署受影響的 Runtime、Worker 及 Frontend。
10. 確認配置、Schema 與 Model Identity 一致。
11. 恢復 Graph Memory 流量。
12. 執行一次 Document Ingest 及 Retrieve Smoke Test。

Compiler Job Timeout 調整為 480 秒後，必須確認既有 Cloud Tasks Dispatch Deadline、Cloud Run Request Timeout 及 Worker 上游執行限制足以容納新的時間預算。

若不足，只調整必要的既有基礎設施配置，並預留 Embedding、Publish、Job 狀態更新所需時間。

不建立新的部署服務或基礎設施。

同步更新 `CODEX_DEPLOYMENT.md`，記錄本次 Migration、Runtime Config 及部署順序要求。

---

## Part 8：不在本次實作範圍

以下項目明確排除：

- Graph Memory Checkpoint。
- Ingest Resume。
- 階段性資料暫存。
- 新增 Embedding Task Role。
- Ingest／Retrieve 使用不同 Embedding Model。
- Pipeline Budgets 前端編輯功能。
- Runtime Config Hot Reload。
- 新增配置管理資料表。
- 多維度 Embedding 支援。
- 自動 Re-embedding。
- ANN Index 效能優化。
- Prompt 與 LLM Output Schema 優化。
- Graph Memory 品質 Baseline。
- CI/CD 架構重構。

---

## Part 9：交付要求

完成後提交：

1. 程式碼修改。
2. Runtime Config Schema 與範例配置更新。
3. PostgreSQL Migration。
4. LLM Management 前端更新。
5. 必要測試及測試結果。
6. `CODEX_DEPLOYMENT.md` 更新。
7. `docs/GRAPH_MEMORY_TIMEOUT_DIMENSION_MVP_REPORT.md`。

實作報告應包含：

- 修改的檔案清單。
- Timeout 配置來源與生效方式。
- Compiler、Ingest、Retrieve 的有效 Deadline。
- Embedding Dimension 修改範圍。
- PostgreSQL Vector Column 與 Index 最終狀態。
- Embedding Model Identity 最終狀態。
- Active Release 配置更新方式。
- 測試結果。
- 部署注意事項。
- 尚未完成的項目或已知限制。

以最小改動完成所有目標，不進行與本計畫無關的重構。