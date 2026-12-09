# LLM Management OpenRouter Part 2 — MVP 實作計畫書

## 1. 專案背景

Repository：https://github.com/jiangweitaiwan/hermes_agui.git

參考文件：

- `docs/LLM_MANAGEMENT_OPENROUTER_MVP_REPORT.md`
- `deploy/gcp/README.md`
- 現有 LLM Management、Graph Memory 與 Managed LLM 實作。
- `CODEX_DEPLOYMENT.md`（若已建立）。

目前 OpenRouter MVP 已完成：

- 前端 API Key 管理。
- GCP Secret Manager 動態 Credential Resolution。
- OpenRouter Model ID 手動輸入。
- Draft、Validate、Publish、Rollback。
- 六個非 Embedding LLM Role 支援 OpenRouter。
- Hermes Native Client 根據 Secret Version 更新。
- 不需要重新部署即可更新 API Key 和 Model Name。

本次針對上述架構進行增量優化，不重新設計 LLM Management。

---

## 2. 實作目標

本次僅完成兩項功能：

### Objective A：Credential Cache

在 TypeScript 與 Python 的 Credential Resolver 中加入 In-process TTL Cache，避免每次 LLM 呼叫或 Agent Run 都存取 Secret Manager。

### Objective B：OpenRouter Embedding

開放 `graph_embedding` 使用 OpenRouter Embedding Model。

考量目前 Graph Memory 尚未累積資料，允許在向量資料為空、沒有不相容 Graph 任務的安全狀態下切換 Embedding Model。

維持現有 Embedding Dimensions，不實作向量遷移或 Re-embedding。

---

## 3. MVP 設計原則

1. 沿用現有 LLM Registry、Provider Adapter、Control Store。
2. 沿用 Secret Manager Credential Resource。
3. 沿用 Draft、Validate、Publish、Rollback。
4. 不新增 GCP Service。
5. 不引入 Redis 或 Distributed Cache。
6. 不新增非必要資料庫 Migration。
7. 不改動 Graph Memory Parser、Matcher、Abstractor、Retriever、Storyteller 的業務邏輯。
8. 不重新設計 CI/CD 或部署架構。
9. 優先修改現有程式碼，不建立不必要的抽象層。
10. 不因本次功能清除既有 Graph Memory、Session 或 Release 資料。

---

# Part A：Credential Cache

## 4. 現有問題

目前 Managed OpenRouter Credential Resolution：

- Runtime / Worker：每次 OpenRouter LLM Request 讀取 Secret Manager。
- Host：每次新的 Managed OpenRouter Agent Run 讀取 Secret Manager。
- Native Client：Secret Version 或其他 Client Identity 發生變化時重新建立。

即使 API Key 未更新，仍會產生大量重複的 Secret Manager Request。

本次僅優化 Credential Resolution，不改變 Native Client 的生命週期。

## 5. Credential Cache 架構

```text
LLM Request / Agent Run
          |
          v
Credential Resolver
          |
          v
  In-process Cache
       /     \
     HIT     MISS / EXPIRED
      |           |
      |     Secret Manager
      |       latest
      |           |
      |      Update Cache
      |           |
      +-----------+
          |
          v
      Credential
          |
          v
    OpenRouter API
```

Runtime、Worker、Host 各自維護 process-local cache。

不同 Cloud Run Instance 不需要同步 Cache。

## 6. Cache 資料結構

以下為概念性型別，實際命名沿用現有 Credential Resolver。

```typescript
type CachedCredential = {
  apiKey: string;
  secretVersion: string;
  expiresAt: number;
};
```

Cache Key 使用完整 Secret Resource：

```text
projects/PROJECT/secrets/SECRET_NAME
```

不得使用 API Key 本身作為 Cache Key。

### 6.1 固定規格

| 項目 | 設定 |
|---|---|
| Cache Scope | Process-local |
| TTL | 60 秒 |
| 初始化 | Lazy loading |
| Expiration | Fixed TTL |
| Cache Storage | Process memory |
| Persistence | 無 |
| Concurrent Refresh | Single-flight |
| Background Refresh | 無 |
| Stale Credential Fallback | 不允許 |

TTL 直接使用程式常數，不新增前端欄位、資料庫設定或環境變數。

Cache Hit 不延長 TTL。

## 7. Credential Resolution

現有 Resolver 應提供兩種讀取行為：

```text
resolveCredential(secretResource)
resolveFreshCredential(secretResource)
```

以上名稱為設計示意，應依現有程式結構調整，不要求新增獨立 Service。

### 7.1 一般執行路徑

```text
1. 檢查 Cache
2. Cache 存在且未過期：
   回傳 Cached Credential
3. Cache 不存在或已過期：
   讀取 Secret Manager latest
4. 驗證回傳資料
5. 更新 Cache
6. 回傳 Credential
```

### 7.2 Fresh Credential 路徑

管理端需要讀取最新 Credential 時：

- 不使用既有 Cache。
- 直接存取 Secret Manager latest。
- 保留 Secret Version 資訊。
- 不得因 Secret Manager 錯誤退回過期 Key。

### 7.3 Concurrent Request

同一 Process 中，如果多個 Request 同時發生 Cache Miss，應共用一次進行中的 Secret Manager Request。

```text
Request A ─┐
Request B ─┼─> Single Secret Request
Request C ─┘
```

TypeScript 可使用既有 Promise 機制。

Python 依現有同步／非同步執行方式使用適當的 Lock 或共享 refresh 機制。

不引入新的 dependency。

## 8. Cache 使用範圍

| 呼叫端 | 使用 Cache |
|---|---|
| Hermes Agent Run | 是 |
| Graph Parser | 是 |
| Subject Matcher | 是 |
| Relation Abstractor | 是 |
| Query Parser | 是 |
| Storyteller | 是 |
| Graph Embedding | 是 |
| Playground | 是 |
| Save API Key | 否 |
| Connection Test / Credential Metadata | 否 |
| Release Validate | 否 |
| Release Publish Version Check | 否 |

Release Validate 應取得 Fresh Credential，並確保同一組 Validation 結果對應實際使用的 Secret Version。

不得使用舊 Cache 執行 Probe，卻記錄新的 Secret Version。

## 9. API Key Rotation

延續現有 API：

```http
PUT /api/admin/llm/providers/openrouter/credential
```

處理流程：

```text
New API Key
    |
    v
Validate against OpenRouter
    |
    v
Secret Manager Add Version
    |
    v
Invalidate Local Cache
    |
    v
Return Success
```

### 9.1 更新成功

Secret Manager 成功建立新版本後：

- 清除目前 Runtime Process 中對應 Secret 的 Cache。
- 下一次正常 Request 取得新 Credential。
- 其他 Process 於 TTL 過期後重新讀取。
- 防止更新前已開始的 Cache Refresh 在更新後重新填入舊 Credential。

### 9.2 更新失敗

如果 OpenRouter Key 驗證或 Secret Manager 寫入失敗：

- 不清除仍然有效的 Cache。
- 不變更既有有效 Secret。
- 回傳清理過的錯誤訊息。
- 不得回傳 API Key。

### 9.3 跨 Instance 行為

允許其他 Instance 在 Cache 有效期間內繼續使用舊 Credential。

正常情況下，後續新請求在約 60 秒的 TTL 視窗後取得新 Key。

不保證已經開始的 Agent Run 在 TTL 到期後立即切換 Credential。

不實作跨 Instance 強制 Cache Invalidation。

## 10. Hermes Native Client 行為

保持現有 Client Identity 設計。

```text
Agent Run
    |
    v
Resolve Cached Credential
    |
    v
Compare Client Identity
    |
    +-- unchanged --> Reuse Native Client
    |
    +-- changed ----> Rebuild Native Client
```

要求：

- 相同 Session、Release、Secret Version 時沿用既有 Client。
- Secret Version 更新後，依原有機制重建 Client。
- 保留 Session Transcript。
- 不因 Cache TTL 到期就強制重建 Client。
- 正在執行的 Agent Run 保持原 Credential 行為。
- Cloud Run Process 重啟後允許重新初始化 Cache 與 Client。

## 11. Credential Cache 安全要求

- API Key 僅保存在 Process Memory。
- 不寫入 DB、Release Snapshot、Audit Log。
- 不記錄完整或部分 API Key。
- 不新增 Credential Debug API。
- 不使用過期 Credential 作為 Secret Manager 失敗時的 Fallback。
- 不退回 ambient `OPENROUTER_API_KEY`。
- Vertex AI ADC 與 Static Mode 行為保持不變。
- 未使用 OpenRouter 時不初始化或讀取其 Secret。

## 12. 預計修改檔案

TypeScript：

```text
examples/copilotkit/server/llm/
  credentials.ts
  control-api.ts
  control-store.ts
  openrouter-validation.ts
```

Python：

```text
hermes_agui/core/
  llm_credentials.py
  service.py
```

Codex 應依實際程式依賴調整修改範圍，不必為了符合此清單而修改無關檔案。

---

# Part B：OpenRouter Embedding

## 13. 實作目標

讓現有 `graph_embedding` Role 支援 OpenRouter。

完成後所有七個 LLM Role 均可使用 OpenRouter：

| LLM Role | OpenRouter |
|---|---|
| Agent Primary | Supported |
| Graph Parser | Supported |
| Subject Matcher | Supported |
| Relation Abstractor | Supported |
| Query Parser | Supported |
| Storyteller | Supported |
| Graph Embedding | Supported |

OpenRouter Embedding 與 Chat Completion 共用現有 Credential Resource 和 Credential Cache。

不建立新的 Provider ID 或獨立 Embedding Credential。

## 14. 實作前確認事項

Codex 在修改前先檢查：

1. 現有 `graph_embedding` 的 Registry 定義。
2. TypeScript 與 Python 的 Embedding Protection。
3. 現有 Embedding Provider Interface。
4. Graph Ingest 與 Retrieve 的所有 Embedding 呼叫端。
5. PostgreSQL pgvector 欄位維度。
6. Vector Index 以及所有持久化向量位置。
7. Embedding Model Identity 是否已儲存在資料庫。
8. Release Publish / Rollback 的 Transaction Boundary。
9. Graph 任務的 Queue、Lease、Release Pinning 與 Consumer Fence。
10. OpenRouter 官方 Embeddings API 的現行 Request / Response Contract。

先確認上述事實，再決定最小修改範圍。

不建立新的架構盤點專案或額外研究報告。

## 15. Embedding API

沿用 OpenRouter 官方 Endpoint：

```http
POST https://openrouter.ai/api/v1/embeddings
```

概念性 Request：

```json
{
  "model": "openai/text-embedding-3-small",
  "input": [
    "Example subject",
    "Example narrative"
  ],
  "dimensions": 768
}
```

其中：

- Model 由 `graph_embedding` Role 指定。
- Input 由現有 Embedding Client 提供。
- Dimensions 必須符合現有 Graph Memory 的實際儲存維度。
- 768 僅為示例，不得直接作為專案預設值。
- 若模型不支援 dimensions 參數，但原生輸出維度符合要求，應允許使用。
- 不應假設所有 OpenRouter Embedding Model 都支援相同參數。

Codex 應依官方 API Contract 與現有 Adapter Interface 實作。

## 16. Provider Adapter

優先擴充現有：

```text
server/llm/providers/openai-compatible.ts
```

提供符合現有 Embedding Interface 的方法。

概念性介面：

```typescript
async embed(
  input: string[],
  options: EmbeddingOptions
): Promise<number[][]>
```

不強制採用上述方法名稱或型別。

要求：

- Chat Completion 繼續使用 `/chat/completions`。
- Embedding 使用 `/embeddings`。
- 共用 Credential Resolver。
- 共用 Credential Cache。
- 沿用既有 Timeout、Retry 和 Error Handling。
- 保留 Batch Input 的回傳順序。
- 驗證 Response Index，避免向量與輸入文字錯配。
- 不接受缺少向量、重複 Index 或不合法向量。
- 不使用 Chat Completion 模擬 Embedding。

Vertex AI Embedding Adapter 保持原有行為。

## 17. Registry 與 Control Contract

修改現有 Registry Validation，使 `graph_embedding` 可以選擇 deployment-approved OpenRouter Provider。

保留原有 OpenRouter 特殊 Model ID 規則：

- Provider ID 必須為 `openrouter`。
- Driver 必須符合既有 `openai-compatible` 定義。
- Endpoint 必須符合固定官方 URL。
- Model ID 可以手動輸入。
- Model ID 格式仍沿用 Part 1 規則。
- Provider / Role Capability 必須相容。

TypeScript 與 Python 的 Registry Validation 必須一致。

其他 Provider 的 allowlist 政策不變。

## 18. Embedding Dimensions

本次採固定維度方案。

```text
Existing Graph Memory Dimensions
              |
              v
   OpenRouter Embedding Model
              |
              v
      Matching Dimensions
              |
              v
       Existing pgvector
```

實作規則：

1. 沿用現有 Graph Memory Dimensions。
2. 不提供 Dimensions 手動編輯功能。
3. 不修改現有 Vector Column Dimensions。
4. 不重建 Vector Index。
5. 模型輸出維度不相容時拒絕 Validate。
6. 執行時仍必須驗證回傳向量維度。
7. 不得截斷、補零或自行轉換向量來符合維度。
8. 若現有資料庫維度與 OpenRouter 模型不相容，拒絕該模型，而不是自動修改 DB。

## 19. Embedding Model Identity

以下配置共同構成 Embedding Identity：

```text
Provider
Model ID
Dimensions
其他會改變向量語意空間的模型設定（若現有架構已有）
```

API Key、Secret Version 不屬於 Embedding Identity。

因此：

- 更換 API Key 不視為 Embedding Model 切換。
- 更換 Provider 視為切換。
- 更換 Model ID 視為切換。
- 維度相同不代表兩個模型可以混用。

禁止不同 Embedding Model 的向量寫入同一個既有 Graph 向量空間。

不實作 per-Bot 或 per-Release Vector Index。

## 20. Empty Graph 切換機制

將原本禁止 Embedding Model 修改的 Protection，調整為條件式 Protection。

### 20.1 允許切換條件

以下條件必須全部成立：

1. Graph Memory 所有相關持久化向量位置均為空。
2. 沒有執行中的 Graph Ingest / Retrieve 任務。
3. 沒有可能使用舊 Embedding Identity 執行的待處理任務。
4. 沒有其他會寫入舊模型向量的 Producer。
5. 系統能可靠確認上述狀態。

檢查範圍應包含所有 Bot 共用的相關 Graph 儲存空間，不得只檢查目前選定的 Bot。

### 20.2 狀態判斷

| 狀態 | 允許切換 |
|---|---|
| Empty Graph，無不相容任務 | Yes |
| 已存在 Embedding Vector | No |
| Graph Ingest Running | No |
| 舊模型 Graph 任務 Pending / Retry | No |
| 無法可靠確認安全狀態 | No |
| Embedding Identity 沒有改變 | Yes |

現有 raw session 或 document 是否存在，不應直接作為向量空間已建立的判斷依據。

但若其待處理任務已固定舊模型，則必須阻止切換。

### 20.3 Publish 與 Rollback Protection

Empty Graph 檢查必須在後端執行。

不得只依靠 Frontend Read-only 狀態或 Validate 階段的檢查。

```text
Publish / Rollback
        |
        v
Compare Embedding Identity
        |
        +-- unchanged --> Existing Release Flow
        |
        +-- changed
              |
              v
       Graph Safety Check
              |
              +-- unsafe --> Reject
              |
              +-- safe ----> Activate Release
```

模型切換所需的安全檢查應涵蓋實際 Release Activation 的競爭條件。

優先沿用既有 Transaction、Lease、Maintenance Drain 或 Consumer Fence。

不另外建立大型 Graph Migration Framework。

如果現有機制不能保證切換安全，加入最小必要的執行隔離措施；不得以單純 `COUNT(*) = 0` 取代完整的安全保護。

### 20.4 Runtime Protection

Graph 任務進入 Embedding 執行路徑時，確認其 Embedding Identity 與目前允許的 Graph 向量空間一致。

避免舊 Release 任務在新 Embedding Model 生效後寫入舊模型向量。

不相容的舊任務應回傳明確錯誤，交由既有任務管理機制處理。

不得自動刪除 Graph 資料。

## 21. Ingest / Retrieve 一致性

所有 Graph Embedding 呼叫均使用同一個 `graph_embedding` Role。

```text
Ingest
  Subject / Narrative
          |
          v
    graph_embedding
          |
          v
    Vector Storage


Retrieve
  Query Subject / Narrative
          |
          v
    graph_embedding
          |
          v
    Similarity Search
```

不允許：

- Ingest 使用 OpenRouter，Retrieve 固定使用 Vertex。
- Parser 與 Retriever 各自 hardcode Embedding Model。
- Embedding Request 失敗後切換至不同語意空間的模型。
- 舊 Release 自動寫入不相容向量。

Graph Embedding 不使用會改變 Embedding Identity 的跨模型 Fallback。

---

# Part C：Validation 與 Frontend

## 22. Embedding Synthetic Probe

沿用現有 OpenRouter Validation Framework，新增 Embedding Capability。

```text
OpenRouter Validation
  ├── Native Agent Probe
  ├── JSON Probe
  └── Embedding Probe
```

Embedding Probe 使用少量 synthetic text。

例如：

```text
Synthetic subject
Synthetic narrative
```

Validation 檢查：

- HTTP Request 成功。
- Response 符合 Embeddings API 格式。
- 回傳向量數量正確。
- Response Index 對應輸入順序。
- 向量維度符合 Graph Memory。
- 所有向量元素為有限數值。
- 向量不是空陣列或全零向量。

不建立 Embedding Quality Benchmark。

Probe 沿用既有 bounded request 原則，不引入無限制 Retry。

原有 Chat Probe 的 token limit 不必套用至 Embedding Request。

## 23. Validation 與 Secret Version

Embedding Validation 繼續使用現有 immutable evaluations。

Validation Identity 應包含：

```text
Model ID
Capability
Embedding Dimensions（適用時）
Secret Version Hash
```

同一模型若同時被用於 Chat 和 Embedding，必須分別執行相應 Capability Probe。

Publish 時：

- 讀取 Fresh Secret Version。
- 確認 Validation 對應目前 Candidate。
- 確認 Validation 使用的 Secret Version 仍為目前版本。
- 確認 Embedding Model 切換安全。

Secret Version 改變後要求重新 Validate，保留既有 Part 1 規則。

## 24. Frontend

修改現有：

```text
examples/copilotkit/frontend/LLMManagement.tsx
```

不新增頁面或獨立 Embedding Management Console。

### 24.1 Graph Embedding Task

在現有 Tasks 頁面開放：

```text
Graph Embedding

Provider:
  Vertex AI / OpenRouter

Model Name:
  Manual Input (OpenRouter)
  Approved Model Select (Vertex AI)

Dimensions:
  Read-only

Graph Memory Status:
  Editable / Locked
```

### 24.2 編輯狀態

Graph Memory 安全狀態允許變更時：

- Provider 可修改。
- Model Name 可修改。
- Dimensions 維持唯讀。
- 沿用 Save Draft、Validate、Publish。

Graph Memory 不允許切換時：

- 保留目前 Provider 和 Model。
- 顯示 Locked 狀態及簡短原因。
- 不顯示不存在的遷移或重建功能。

前端狀態僅作為操作提示，後端仍負責最終安全檢查。

優先擴充現有 Metadata API，不新增不必要的管理 Endpoint。

### 24.3 Providers

OpenRouter 的 `supportedRoles` 加入 `graph_embedding`。

API Key 管理 UI 保持不變。

Credential Cache 對使用者透明，不提供 TTL、Clear Cache 或其他管理介面。

---

# Part D：測試與交付

## 25. Credential Cache 測試

TypeScript 與 Python 分別補充最小必要測試。

| Test Case | Expected Result |
|---|---|
| First Read | Secret Manager 呼叫一次 |
| Cache Hit | 不重新讀取 Secret |
| TTL Expired | 重新讀取 latest |
| Concurrent Cache Miss | 合併為一次 Refresh |
| Fresh Read | Bypass Cache |
| Secret Read Failed | 不回傳過期 Credential |
| Key Update Success | Local Cache Invalidation |
| Key Update Failed | 保留原有效 Cache |
| Rotation During Refresh | 不重新填入舊 Credential |
| Same Secret Version | Reuse Native Client |
| New Secret Version | Rebuild Native Client |
| Native Client Rotation | 保留 Transcript |
| Vertex AI Execution | 不讀取 OpenRouter Secret |

使用 Mock Clock 或可控制的時間來源測試 TTL。

不得在測試中實際等待 60 秒。

## 26. OpenRouter Embedding 測試

| Test Case | Expected Result |
|---|---|
| Registry Manual Embedding Model | Accepted |
| Invalid Provider / Endpoint | Rejected |
| Valid Embedding Response | Accepted |
| Batch Response Ordering | 正確對應 |
| Invalid Response Index | Rejected |
| Dimension Mismatch | Rejected |
| NaN / Infinity / Empty Vector | Rejected |
| Zero Vector | Rejected |
| Credential Cache Integration | Shared Credential |
| Embedding Synthetic Probe | PASS |
| Empty Graph Publish | Allowed |
| Non-empty Graph Publish | Rejected |
| Pending Old-model Task | Rejected |
| Running Graph Task | Rejected |
| Concurrent Ingest During Switch | 不產生混合向量 |
| Incompatible Rollback | Rejected |
| Old Release Execution | 拒絕不相容 Embedding |
| API Key Rotation Only | 不觸發 Model Switch Protection |
| Ingest / Retrieve Identity | Consistent |
| Vertex Regression | PASS |

Empty Graph Protection 與並行切換屬於資料正確性要求。

若有可用的 PostgreSQL 測試環境，應使用既有 DB Integration Test 驗證關鍵並行案例。

若環境不可用，必須明確記錄尚未完成的 DB 驗證，不得將 Mock Test 描述為真實 PostgreSQL 驗收。

## 27. 前端測試

沿用現有 Frontend Test Framework。

僅新增必要案例：

1. OpenRouter 可選為 Graph Embedding Provider。
2. 可以手動輸入 Model Name。
3. Dimensions 維持唯讀。
4. Graph 非空時顯示 Locked。
5. 修改 Model 後清除原 Validation。
6. 沿用 Save Draft、Validate、Publish。

不建立新的大型 Browser Acceptance Pipeline。

## 28. Build 與 Regression

執行既有相關測試：

- TypeScript LLM Management Tests。
- OpenRouter Provider Tests。
- Python Managed LLM Tests。
- Graph Embedding Tests。
- Graph Release Protection Tests。
- Frontend Typecheck / Build。
- 修改檔案的 lint 與 diff check。

不重構或修正與本次功能無關的歷史測試問題。

---

# Part E：部署與文件

## 29. GCP Deployment

本次延續現有 GCP 架構。

不新增：

- Secret。
- Service Account。
- IAM Role。
- Cloud Run Service。
- Cloud Tasks Queue。
- Redis Instance。
- Credential Management Service。

OpenRouter Embedding 使用 Part 1 已建立的 Secret Resource。

若實際部署尚未完成 Part 1，先依既有部署文件完成其必要設定。

## 30. 部署原則

- 建立新版 Host / Runtime Image。
- 更新受影響的 Runtime、Worker、Host 及其他實際使用相同程式的 Consumer。
- 沿用現有部署及必要任務隔離流程。
- 所有相關 Consumer 都相容後，再啟用 OpenRouter Embedding。
- 不執行 Clean Bootstrap。
- 不重置 PostgreSQL。
- 不清除既有 Release、Session、Document。
- 不重建 Vector Index。
- 不需要新增 CI/CD Recovery 機制。

Part 2 首次部署需要新版 Image。

部署完成後，符合安全條件的 API Key 或 Embedding Model 更新不得依賴 Cloud Run 重啟。

本次以程式實作與測試為交付範圍，正式環境部署須由使用者另行授權。

## 31. 文件更新

更新現有：

```text
deploy/gcp/README.md
CODEX_DEPLOYMENT.md
```

`CODEX_DEPLOYMENT.md` 若已存在，記錄本次部署要求及 Embedding 切換注意事項。

新增：

```text
docs/LLM_MANAGEMENT_OPENROUTER_PART_2_REPORT.md
```

Report 應包含：

1. 實際基準 Commit。
2. Credential Cache 最終實作。
3. Cache TTL 與 Rotation 行為。
4. OpenRouter Embedding Adapter。
5. Graph Memory 實際 Dimensions。
6. Embedding Model 切換與 Rollback Protection。
7. 修改檔案清單。
8. 測試結果。
9. 尚未完成的驗證。
10. GCP 部署需求。

---

# Part F：實作順序

## 32. Implementation Steps

### Step 1 — Existing Architecture Verification

確認現有 Credential Resolver、Embedding Adapter、Dimensions、Registry 與 Graph 任務隔離機制。

### Step 2 — TypeScript Credential Cache

在既有 Credential Resolver 實作 TTL、Single-flight、Fresh Read、Local Invalidation。

### Step 3 — Python Credential Cache

實作相同 Cache 行為，整合現有 Managed Agent Run。

### Step 4 — Credential Management Integration

確保管理端使用 Fresh Credential，Key 更新後正確清除 Local Cache。

### Step 5 — OpenRouter Embedding Adapter

擴充既有 Provider Adapter，支援 Embeddings API、Batch Input 和 Response Validation。

### Step 6 — Registry Integration

開放 `graph_embedding` 使用 OpenRouter，維持 Python / TypeScript Contract 一致性。

### Step 7 — Embedding Safety Protection

實作 Empty Graph 切換限制、Publish / Rollback Protection 與 Runtime Identity Protection。

### Step 8 — Embedding Validation

新增 Synthetic Embedding Probe，沿用現有 Evaluation 和 Secret Version Validation。

### Step 9 — Frontend Integration

開放 Graph Embedding 編輯功能及 Locked 狀態。

### Step 10 — Tests / Documentation

執行必要測試、Build，更新部署文件與實作報告。

---

# Part G：MVP Scope Boundary

## 33. 本次不實作

- Distributed Credential Cache。
- Redis。
- 跨 Instance 即時 Cache Invalidation。
- Background Credential Refresh。
- Credential Cache Management UI。
- Per-Bot Credential。
- OpenRouter Model Catalog。
- 多個 Embedding Model 同時運作。
- Per-Bot Embedding Model。
- Embedding Dimensions 動態調整。
- Vector Migration。
- Re-embedding Pipeline。
- Embedding Quality Benchmark。
- Graph Memory 清除工具。
- 新的資料庫架構。
- 新的 GCP 基礎設施。
- CI/CD 重構。
- Graph Memory Prompt / Schema 優化。

若實作過程發現需要超出上述範圍的重大改動，應記錄原因與限制，不自行擴大專案範圍。

## 34. Definition of Done

本次功能完成的條件：

- Managed OpenRouter Credential 支援 60 秒 Process-local Cache。
- Cache Hit 不重複讀取 Secret Manager。
- Concurrent Cache Miss 不造成大量重複請求。
- Secret Rotation 不需要重新部署。
- Native Client 依原有 Identity 機制重用或重建。
- Validate / Publish 保持 Fresh Credential 驗證。
- `graph_embedding` 支援 OpenRouter。
- Ingest / Retrieve 使用一致的 Embedding Identity。
- Embedding Dimensions 與現有 Graph Memory 相容。
- Empty Graph 可安全切換 Embedding Model。
- 非空 Graph 不允許不相容模型切換。
- Publish / Rollback 不會造成混合向量空間。
- 前端支援 Graph Embedding Provider 與 Model Name 修改。
- 既有 Vertex AI 功能不受影響。
- 相關測試、Build 完成並記錄真實結果。
- 更新部署文件與 Part 2 Implementation Report。

## 35. 最終實作原則

Credential Cache 是既有 Credential Resolver 的局部優化。

OpenRouter Embedding 是既有 Provider Adapter 和 LLM Registry 的能力擴充。

兩者必須整合於現有 LLM Management，不另外建立新的管理系統。

以最小可用、資料正確性及維護成本為優先，不過度設計。