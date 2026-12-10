同意，這次優化範圍只包含 **Timeout 調整**與 **Embedding Dimension 一次性調整為 2048 維**，不實作 Stage Checkpoint，也不重構現有 Ingest 管線。

以下計畫可以直接交給 Codex 實作。

# **Graph Memory Timeout & Embedding Dimension MVP 實作計畫**

## **1. Timeout 調整**

### **1.1 Ingest Pipeline**

| 項目                    | 原設定    | 新設定       |
| --------------------- | ------ | --------- |
| Compiler Job Timeout  | 120 秒  | **480 秒** |
| Parser                | 30 秒   | **120 秒** |
| Subject Matcher       | 30 秒   | **60 秒**  |
| Relation Abstractor   | 30 秒   | **120 秒** |
| Ingest Embedding      | 500 ms | **30 秒**  |
| Ingest Embedding 外層限制 | 750 ms | **30 秒**  |

### **1.2 Retrieve Pipeline**

Retrieve 的 Timeout 暫時維持原本設計，避免影響 Agent 的即時回應速度。

| 項目                               | 設定     |
| -------------------------------- | ------ |
| Query Parser                     | 2 秒    |
| Storyteller                      | 1.5 秒  |
| Retrieve Embedding Model Timeout | 500 ms |
| Retrieve Embedding 外層限制          | 750 ms |

### **1.3 基礎設施**

以下設定保持不變。

| 項目                   | 設定     |
| -------------------- | ------ |
| Worker Lease         | 30 秒   |
| Heartbeat            | 5 秒    |
| Cloud Tasks Deadline | 600 秒  |
| Job 最大執行次數           | 3      |
| LLM Provider Retry   | 沿用現有設定 |

確認 Cloud Run Worker Request Timeout 不低於 Cloud Tasks 的 600 秒 Deadline。如果不足，再進行必要調整。

## **2. Timeout 實作方式**

### **2.1 Compiler Timeout 可配置化**

修改：

`examples/copilotkit/server/graph/evolution.ts`

將原本寫死的 `120000` 改為從 Graph Evolution Config 取得。

建議配置：

```
{
  "graph": {
    "evolution": {
      "enabled": true,
      "graphCompilerVersion": "v2",
      "timeoutMs": 480000
    }
  }
}
```

預設值設為 `480000`，使既有配置不必增加欄位也能正常運作。

### **2.2 LLM Stage Timeout**

沿用現有 LLM Management Registry，不新增其他管理機制。

| Alias             | timeoutMs |
| ----------------- | --------- |
| `graph_parser`    | 120000    |
| `graph_matcher`   | 60000     |
| `graph_relations` | 120000    |

同步更新 Repo 內的 Registry 範例配置，以及正式環境的 LLM Active Release。

保留目前的 Release Pinning 機制，新建立的 Job 使用新版配置；既有 Job 仍使用原本綁定的 Release。

### **2.3 Ingest / Retrieve Embedding Timeout 解耦**

修改相關檔案：

- `graph/embedding.ts`
- `graph/edge-embedding.ts`
- `graph/evolution.ts`
- `llm/client.ts`
- 必要的 Embedding Provider Adapter

目前兩條管線共用 Encoder 和 `boundedEmbedding()` 的時間限制，需要同時處理外層 Deadline 與 Provider Timeout。

**Graph Embedding Model**

共用 Provider、Model、Credential、Dimension

# **2048 維**

**Ingest**

# **30 秒**

Edge / Wiki Indexing優先考慮完成率

**Retrieve**

# **750 ms**

Query Embedding 外層上限優先考慮回應速度

實作原則：

- Ingest 與 Retrieve 使用相同的 Embedding Model。
- Ingest Provider Timeout 與外層 Deadline 均設為 30 秒。
- Retrieve 保留 500 ms Provider Timeout 與 750 ms 外層 Deadline。
- 不因為 Timeout 不同而產生不同的 Embedding Model Key。
- 不新增 `graph_ingest_embedding`、`graph_retrieve_embedding` 等模型 Role。
- 不新增前端管理介面。

只區隔執行時的 Timeout Budget，不區隔模型身分。

## **3. Embedding Dimension 一次性調整為 2048**

既然已確認目前使用的 Embedding Model 為 2048 維，這次直接調整既有配置。

### **3.1 更新 Registry**

將 `graph_embedding` 的：

```
"dimension": 768
```

調整為：

```
"dimension": 2048
```

同步更新：

| 項目                           | 操作               |
| ---------------------------- | ---------------- |
| LLM Registry                 | Dimension = 2048 |
| Managed Approved Registry    | Dimension = 2048 |
| Active LLM Release           | 發布新版配置           |
| Runtime Config 範例            | Dimension = 2048 |
| Host Config 範例               | 檢查並同步            |
| 測試 Fixture                   | 更新受影響的維度設定       |
| Provider Response Validation | 驗證回傳 2048 維      |

不改變目前使用的 Provider 和 Model Name。

### **3.2 PostgreSQL 不需要修改向量欄位**

根據目前 repo 的儲存設計：

| Table                   | Vector 欄位型別 |
| ----------------------- | ----------- |
| `graph_embeddings`      | TEXT        |
| `graph_edge_embeddings` | JSONB       |

目前沒有使用固定維度的 `pgvector vector(768)` 欄位，因此不需要為 2048 維新增 Database Migration。

現有 `validVector()` 會根據 Encoder Dimension 驗證向量長度，可直接沿用。

### **3.3 既有資料處理**

之前已確認 Graph Memory 尚未累積正式資料，因此這次採一次性切換，不建立維度遷移機制。

部署前仍需確認正式環境的資料狀態：

```
SELECT COUNT(*)
FROM hermes_agui_runtime.graph_edge_embeddings;

SELECT COUNT(*)
FROM hermes_agui_runtime.graph_embeddings;
```

如果兩張表都是空的，直接發布新配置即可。

如果已存在舊向量，先確認其維度與 Model Key，再決定是否需要一次性清理或補建，不自動刪除資料。

### **3.4 沿用現有 Embedding Fence**

保留上一版 OpenRouter Embedding 所實作的：

- Encoder Fingerprint
- Embedding Identity
- Dimension Validation
- Model Key
- Embedding Fence

2048 維會透過現有機制形成新的 Embedding Identity，避免舊維度向量和新維度向量混用。

不新增任何維度轉換或 Re-embedding 管理功能。

## **4. 本次不實作的項目**

| 功能                           | 決策  |
| ---------------------------- | --- |
| Parser Checkpoint            | 暫緩  |
| Matcher Checkpoint           | 暫緩  |
| Abstractor Checkpoint        | 暫緩  |
| Stage-level Recovery         | 暫緩  |
| Job Retry 重構                 | 不修改 |
| Cloud Tasks 重構               | 不修改 |
| Publish Transaction          | 不修改 |
| 動態 Dimension 管理介面            | 不新增 |
| Re-embedding 管理工具            | 不新增 |
| Graph Memory Prompt / Schema | 不修改 |
| Retrieve 演算法                 | 不修改 |

## **5. 最小測試要求**

只針對本次變更補充必要測試，不建立額外的品質驗收系統。

| 測試                          | 預期結果         |
| --------------------------- | ------------ |
| Compiler Timeout            | 預設 480 秒     |
| Compiler Config             | 支援自訂 Timeout |
| Parser Timeout              | 120 秒        |
| Matcher Timeout             | 60 秒         |
| Abstractor Timeout          | 120 秒        |
| Ingest Embedding 超過 750 ms  | 不會被舊限制中斷     |
| Ingest Embedding 超過 30 秒    | 正常 Timeout   |
| Retrieve Embedding Timeout  | 維持原有限制       |
| 2048 維向量                    | 驗證通過         |
| 768 維向量                     | 驗證拒絕         |
| Ingest / Retrieve Model Key | 維持一致         |
| 現有 Job Retry                | 行為不變         |

## **6. 交付要求**

Codex 完成實作後，新增：

`docs/GRAPH_MEMORY_TIMEOUT_DIMENSION_MVP_REPORT.md`

記錄修改內容、Timeout 配置、2048 維切換結果、測試結果及部署注意事項。

同步更新 `CODEX_DEPLOYMENT.md`，讓後續直接部署 GCP 時能正確更新 Runtime Config、Approved Registry 和 Active LLM Release。

**本次 MVP 的核心目標：**

讓 Graph Memory 有充足的時間完成 LLM 抽取與 Embedding，解除原本過於嚴格的 Ingest 時間限制，並將 Embedding 統一為 2048 維。除此之外，所有既有架構與處理流程保持不變。