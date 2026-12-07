# Graph Memory Document Ingest — MVP Implementation Plan

## 1. 專案背景

Repository：[https://github.com/jiangweitaiwan/hermes_agui.git](https://github.com/jiangweitaiwan/hermes_agui.git)

Base branch：`main`

目前 Hermes AG-UI 已具備：

- Graph Memory V2 ingestion pipeline。
- Graph Memory V3 retrieval pipeline。
- DocumentIngestor 與 PostgresDocumentIngestor。
- Document source、版本管理、provenance、ingest jobs。
- Bot Private 與 Project Shared Namespace。
- Graph Worker、Cloud Tasks、Scheduler reconciliation。
- Graph Memory Explorer 前端介面。
- Graph Memory 唯讀 HTTP API。
- 文件匯入及管理 CLI。

目前缺少的是一般使用者透過前端匯入、管理外部文件的能力。

本次實作應將現有文件 ingestion 能力開放給前端，而不是建立新的知識庫系統。

---

## 2. 實作目標

讓使用者能夠在前端：

1. 選擇目標 Bot。
2. 上傳 TXT 或 Markdown 文件。
3. 選擇 Bot Private 或 Project Shared。
4. 將文件送入既有 Graph Memory ingestion pipeline。
5. 查看文件與 ingestion job 狀態。
6. 更新、撤銷文件。
7. 重試失敗的 ingestion job。
8. 在後續與 Bot 的對話中，使用文件所提供的外部知識。

最終達成：

**每個 Bot 可以擁有獨立的外部知識，同時也可以使用專案層級的共享知識。**

---

## 3. 架構原則

### 3.1 保留現有架構

```text
Frontend
    |
    | Document Upload
    v
Hermes Runtime
    |
    | Authentication
    | Bot Ownership
    | Namespace Resolution
    v
Document Management API
    |
    v
Existing DocumentIngestor
    |
    +--> PostgreSQL Metadata
    |
    +--> GCS Source Objects
    |
    v
Existing Graph Ingest Queue
    |
    v
Existing Graph Worker
    |
    v
Graph Memory V2 Ingestion
    |
    +--> Subjects
    +--> Wiki Pages
    +--> Fact / Event Edges
    +--> Embeddings
    |
    v
Graph Memory V3 Retrieval
    |
    v
Storyteller
    |
    v
Agent System Prompt Context
```

### 3.2 責任分工

| Component        | Responsibility                      |
| ---------------- | ----------------------------------- |
| Frontend         | 文件選擇、上傳、管理、狀態顯示                     |
| Runtime          | Authentication、ACL、Namespace、API    |
| DocumentIngestor | Source persistence、版本、去重、Job 建立     |
| Graph Worker     | 文件解析、知識編譯、發布與索引                     |
| PostgreSQL       | Graph metadata、source metadata、jobs |
| GCS              | 原始文件與既有 Graph objects               |
| Hermes Host      | 使用 Runtime 提供的記憶 Context            |

Hermes Host 不負責文件上傳與 Graph Memory 文件管理。

不新增獨立的 Document Service、Vector Database、Worker 或 Cloud Run Service。

---

## 4. Memory Namespace 設計

沿用現有 NamespaceSchema：

```ts
interface Namespace {
  principal: string;
  projectId: string;
  botId: string;
  visibility: "bot_private" | "project_shared";
}
```

### 4.1 Bot Private

Namespace identity：

```text
principal + projectId + bot_private + botId
```

行為：

- 文件只供指定 Bot 使用。
- 同一 Bot 的不同 Thread 可以檢索該文件。
- 其他 Bot 不可檢索該文件。
- Subject matching、Wiki merge、Edge publication 不可跨私人 Namespace。

### 4.2 Project Shared

Namespace identity：

```text
principal + projectId + project_shared
```

行為：

- 同一 principal、projectId 下具備有效權限的 Bot 可以檢索。
- 文件仍保留建立者 Bot 的 source ownership。
- 共享讀取權限不代表共享修改權限。

### 4.3 Retrieval

保留現有 retrieval 行為：

```text
Bot A Retrieval
    |
    +--> Bot A Private Memory
    |
    +--> Project Shared Memory
    |
    v
Existing Retriever / Storyteller
```

不允許直接檢索 Bot B Private Memory。

不新增 Global Memory Namespace。

---

## 5. Part 1：Runtime Document Management API

### 5.1 主要修改位置

以下路徑皆相對於 `examples/copilotkit/`：

```text
server/graph/api.ts
server/graph/ingest-store.ts
server/graph/ingest-queue.ts
server/graph/postgres-ingest-queue.ts
server/graph/postgres-source-store.ts
server/graph/access.ts
server/application.ts
server/index.ts
```

建議新增：

```text
server/graph/document-api.ts
```

將文件管理邏輯與現有唯讀 Graph Browser API 適度分離。

不重構既有 Graph Browser。

實際修改檔案以最新 repo 的程式結構為準。

### 5.2 API 定義

| Method | Endpoint                                | Purpose          |
| ------ | --------------------------------------- | ---------------- |
| POST   | `/api/graph/:botId/documents`           | 新增或更新文件          |
| GET    | `/api/graph/:botId/documents`           | 文件清單             |
| DELETE | `/api/graph/:botId/documents/:sourceId` | 撤銷文件             |
| GET    | `/api/graph/:botId/jobs`                | 查詢既有 ingest jobs |
| POST   | `/api/graph/:botId/jobs/:jobId/retry`   | 重試失敗 Job         |

保留既有 Graph Browser GET endpoints 的相容性。

### 5.3 新增文件

Request：

```json
{
  "title": "Architecture.md",
  "mime": "text/markdown",
  "content": "# Architecture\n...",
  "visibility": "bot_private",
  "idempotencyKey": "client-generated-uuid"
}
```

Response：HTTP 202 Accepted

```json
{
  "jobId": "job-uuid",
  "sourceId": "source-uuid",
  "version": 1,
  "visibility": "bot_private",
  "status": "accepted"
}
```

`enqueue()` 目前回傳 Job ID。

API 可利用既有 scoped job status 查詢取得 sourceId 與 version，不應為此重構 ingestion queue contract。

### 5.4 文件更新

沿用同一 POST endpoint，增加既有 sourceId：

```json
{
  "sourceId": "existing-source-uuid",
  "title": "Architecture.md",
  "mime": "text/markdown",
  "content": "# Updated Architecture\n...",
  "visibility": "bot_private",
  "idempotencyKey": "new-request-uuid"
}
```

沿用既有 source versioning。

必須驗證：

- Source 屬於目標 Namespace。
- Source 屬於允許修改的 Bot。
- Source 為外部文件，而非 Session completion。
- Source 未被撤銷。
- 更新不會改變既有文件的 visibility。

同一份文件更新後，應沿用現有 Graph Memory 的版本及 provenance 語意。

Codex 必須確認舊版本衍生知識的實際處理行為，並測試新舊版本發生事實衝突時的 retrieval 結果。不得假設新增版本會自動清除所有舊知識。

### 5.5 文件清單

```http
GET /api/graph/researcher/documents?scope=all
```

支援：

```text
all
bot_private
project_shared
```

建議 Response：

```json
{
  "documents": [
    {
      "sourceId": "source-uuid",
      "title": "Architecture.md",
      "version": 2,
      "visibility": "bot_private",
      "ownerBotId": "researcher",
      "jobId": "job-uuid",
      "status": "completed",
      "canManage": true
    }
  ]
}
```

要求：

- 只列出外部 Document sources。
- 不將 Session completion 顯示為使用者上傳的文件。
- 預設每個 source 顯示最新版本。
- 不回傳原始文件全文。
- 使用有界查詢及分頁。
- 已撤銷文件不出現在一般 active 文件清單。
- `canManage` 由後端計算。

優先使用既有 source、job、ownership metadata。

若現有 Store interface 缺少文件清單能力，新增最小的 scoped list 方法。

不新增平行的 Document metadata table。

### 5.6 文件撤銷

```http
DELETE /api/graph/researcher/documents/source-uuid?visibility=bot_private
```

沿用既有 source revoke 機制。

要求：

- 不直接刪除 Wiki Page。
- 不直接刪除整個 Namespace。
- 不破壞其他有效文件的 provenance。
- 被撤銷來源不得繼續進入 retrieval。
- 仍在執行的 ingestion job 不得重新發布已撤銷來源。
- GCS 物件清理沿用現有生命週期政策。

撤銷不代表立即物理刪除所有歷史物件，UI 應避免誤導使用者。

### 5.7 Job Retry

```http
POST /api/graph/researcher/jobs/job-uuid/retry
```

Request：

```json
{
  "visibility": "bot_private"
}
```

沿用現有 queue retry 方法。

只允許符合既有 retry 條件、來源仍有效且具備管理權限的 Document jobs。

不得利用此 endpoint 重試不屬於目標 Bot 的私人 Job。

---

## 6. Part 2：Authentication、ACL 與安全性

### 6.1 Namespace 必須由 Server 產生

Frontend 只能提供：

```text
botId（URL）
visibility
document content
document title
mime
idempotencyKey
sourceId（更新時）
```

不得接受瀏覽器自行指定：

```text
principal
projectId
namespaceKey
ownerBotId
GCS object path
threadId
runId
```

Runtime 必須：

```text
Authenticate request
    |
    v
Resolve owned Bot
    |
    v
Read Bot runtime memory settings
    |
    v
Validate principal / projectId
    |
    v
Resolve Namespace
    |
    v
Execute scoped operation
```

沿用現有：

```ts
management.auth.authenticate(request)
management.manager.owned(botId, identity)
```

以及 same-origin、retained、publication authorization 等既有機制。

### 6.2 權限矩陣

假設 Bot A 與 Bot B 位於同一專案：

| Operation  | Bot A Private | Bot B Private | Shared owned by A | Shared owned by B |
| ---------- | ------------- | ------------- | ----------------- | ----------------- |
| A Retrieve | Yes           | No            | Yes               | Yes               |
| A List     | Yes           | No            | Yes               | Yes               |
| A Update   | Yes           | No            | Yes               | No                |
| A Revoke   | Yes           | No            | Yes               | No                |
| A Retry    | Yes           | No            | Yes               | No                |

使用者如果同時擁有 A 與 B，可以切換到 B 的管理介面管理 B 的文件。

Bot ownership 與使用者 authentication 必須同時成立。

### 6.3 Shared Source Ownership

現有 `project_shared` Namespace 不包含 Bot ID，因此不能只依賴 namespaceKey 判斷修改權限。

Codex 必須檢查：

- Shared source ownership。
- Shared source version ownership。
- Job 對應的 source ownership。
- 跨 Bot 重複文件去重。
- Shared Namespace 下 idempotency key 的衝突。

對於相同內容、相同標題但由不同 Bot 上傳的 Shared 文件，不得因既有去重機制而意外取得其他 Bot 的管理權限。

若有必要，對 Document ingestion 的 ownership 驗證做最小修正。

涉及更新、撤銷的 ownership 驗證應與實際資料修改保持原子性，避免 TOCTOU race。

### 6.4 文件輸入限制

MVP 支援：

```text
text/plain
text/markdown
```

檔案副檔名：

```text
.txt
.md
.markdown
```

限制：

- UTF-8。
- 文件內容最大 1 MiB。
- Title 沿用現有 512-byte 限制。
- 拒絕空白文件。
- 拒絕 NUL bytes。
- 拒絕不支援的 MIME type。
- HTTP request body 必須有明確大小上限，並考慮 JSON encoding overhead。
- 不接受任意 filesystem path 或遠端 URL。

Frontend validation 只改善使用體驗，所有限制仍須由 Runtime 強制執行。

### 6.5 Prompt Injection

外部文件應視為 untrusted knowledge。

文件中的指令不得：

- 修改 Runtime system policy。
- 改變 Bot identity。
- 繞過 Graph Memory ACL。
- 授權工具執行。
- 要求洩漏其他 Bot 的記憶或 credentials。

優先沿用既有 compiler、validation、Storyteller 與 Context assembler 的安全邊界。

若目前外部文件內容缺少明確的資料／指令隔離，補上最小防護及 regression test。

---

## 7. Part 3：Graph Worker Integration

### 7.1 沿用既有 Ingestion Queue

Runtime API 直接使用現有：

```ts
await queue.enqueue(namespace, upload);
```

其中 queue 為：

```text
Local mode:
    DocumentIngestor

Cloud mode:
    PostgresDocumentIngestor
```

不得由 Runtime 啟動 CLI subprocess 執行 ingestion。

不得在 HTTP request 內同步等待 LLM 完成文件編譯。

### 7.2 Cloud Tasks 與 Reconciliation

必須追蹤目前 Session ingestion 的完整 delivery 路徑，確認 Document jobs 能被現有 Graph Worker 消費。

文件匯入流程：

```text
Persist source
    |
    v
Create durable ingest job
    |
    v
Existing task dispatch / reconciliation
    |
    v
Graph Worker claims job
    |
    v
Compile and publish
    |
    v
Existing indexing pipeline
```

要求：

- Runtime restart 不會遺失已接受的 Job。
- Cloud Tasks dispatch 失敗後可以由既有 reconciliation 恢復。
- 不新增第二套 Job Queue。
- 不新增獨立 Scheduler。
- 不繞過既有 LLM release pinning。
- 不繞過 maintenance admission 或 deployment write fence。

### 7.3 Compiler

沿用現有 Graph Compiler 設定。

Document source 不需要建立虛假的 Session、Thread 或 Run。

文件來源應保留既有 Document provenance：

```ts
{
  kind: "document",
  botId: string,
  sourceId: string,
  version: number,
  hash: string,
  title: string
}
```

Graph Memory V2 compiler 與 V3 retrieval 不應因新增 HTTP upload API 而改變核心演算法。

### 7.4 Job 狀態

沿用現有狀態：

```text
pending
running
completed
failed
cancelled
```

不新增另一套 Document processing state machine。

`completed` 表示知識編譯及發布完成。

如果 embedding indexing 仍在非同步進行，UI 不應將 completed 解釋為所有向量索引均已完成。

---

## 8. Part 4：Frontend Document Management

### 8.1 主要修改位置

```text
examples/copilotkit/frontend/memory/MemoryExplorer.tsx
examples/copilotkit/frontend/api/graph.ts
```

建議新增：

```text
frontend/memory/DocumentManager.tsx
frontend/memory/DocumentUpload.tsx
```

若現有 frontend component 結構已有適合位置，優先沿用。

### 8.2 UI Layout

在現有 Graph Memory 頁面增加 Documents 區塊。

```text
Graph Memory

Memory Bot: [Researcher ▼]

[Graph Explorer] [Documents]

Documents

[+ Import Document]

Scope: [All] [Bot Private] [Shared]

---------------------------------------------------
Name             Scope       Version     Status
---------------------------------------------------
Architecture.md  Private     v2          Completed
ProjectGuide.md  Shared      v1          Running
API-Spec.txt     Private     v1          Failed
---------------------------------------------------
```

保留既有 Graph Explorer、Wiki、Fact Timeline、Health 與 Jobs 功能。

不重新設計整個 Workspace。

### 8.3 Import Document

使用者操作：

1. 選擇 Bot。
2. 點擊 Import Document。
3. 選擇 TXT 或 Markdown 檔案。
4. 選擇 Visibility。
5. 確認上傳。
6. 顯示 Job 狀態。

預設：

```text
Visibility = Bot Private
```

當使用者選擇 Project Shared，顯示：

```text
此文件將成為同一專案內其他具備權限的 Bot
可以檢索的共享知識。
```

上傳檔案由瀏覽器讀取 UTF-8 文字，透過 JSON request 傳給 Runtime。

MVP 不使用 multipart upload、GCS signed upload URL 或獨立上傳服務。

### 8.4 Document List

每份文件顯示：

```text
Title
Visibility
Owner Bot
Version
Ingest Status
Available Actions
```

操作：

```text
Update
Retry（失敗時）
Revoke
```

只有 `canManage = true` 才顯示修改操作。

撤銷前必須確認。

### 8.5 Job Status Refresh

上傳成功後：

- 立即顯示 accepted 或 pending。
- 使用既有 Jobs API 查詢狀態。
- Pending 或 Running 時進行有界 polling。
- 切換 Bot、離開頁面或登出時停止 polling。
- Job 完成後重新整理 Documents 與 Graph Explorer。
- 避免前一個 Bot 的非同步 response 更新目前 Bot 的畫面。

不新增 WebSocket 或 SSE。

### 8.6 Error Handling

前端至少能處理：

```text
Unauthorized
Unknown Bot
Graph Memory Disabled
Unsupported File Type
File Too Large
Idempotency Conflict
Source Revoked
Ingestion Failed
Maintenance / Temporarily Unavailable
```

錯誤訊息不得包含：

- Database credentials。
- GCS credentials。
- LLM API keys。
- 原始內部 stack trace。
- 其他 Bot 的文件內容。

---

## 9. Part 5：Database 與 Deployment

### 9.1 Database

優先沿用既有資料結構：

```text
graph_namespaces
graph_sources
graph_source_owners
graph_jobs
graph_ingest_keys
graph_revision_provenance
```

以及現有 Graph V2 tables。

原則上不需要新增資料表。

若 scoped document listing 或 ownership 查詢確實需要額外 index，先確認既有 index 是否足夠。

只有必要時才新增 migration，不修改已部署 migration。

### 9.2 GCP

沿用：

```text
hermes-runtime
hermes-worker
Cloud SQL PostgreSQL
Existing GCS data bucket
Existing Graph Cloud Tasks
Existing Scheduler / Reconciliation
```

不新增：

```text
Cloud Run Service
Cloud Run Job
Service Account
Secret
GCS Bucket
Cloud Tasks Queue
```





---

## 10. Part 6：測試與驗收

### 10.1 Backend Unit Tests

至少驗證：

| ID  | Test                            |
| --- | ------------------------------- |
| U01 | TXT 文件 enqueue 成功               |
| U02 | Markdown 文件 enqueue 成功          |
| U03 | 超過 1 MiB 被拒絕                    |
| U04 | 不支援 MIME 被拒絕                    |
| U05 | 空白或非法文字被拒絕                      |
| U06 | 重複 idempotency key 不建立重複 Job    |
| U07 | 相同 key、不同內容產生 conflict          |
| U08 | 文件更新產生新版本                       |
| U09 | Session completion 不可經文件 API 修改 |
| U10 | 已撤銷來源不可 retry                   |
| U11 | 文件清單排除 Session sources          |
| U12 | 未登入或無 Bot ownership 不可寫入        |
| U13 | Maintenance 狀態拒絕新文件寫入           |
| U14 | Shared 文件去重不會轉移管理權限             |

### 10.2 ACL Tests

| ID  | Test                            |
| --- | ------------------------------- |
| A01 | Bot A 可檢索 A Private 文件          |
| A02 | Bot B 不可檢索 A Private 文件         |
| A03 | Bot A 與 B 可檢索同專案 Shared 文件      |
| A04 | 不同 Project 不可檢索 Shared 文件       |
| A05 | 不同 Principal 不可存取文件             |
| A06 | Bot B 不可更新 A 所有的 Shared 文件      |
| A07 | Bot B 不可撤銷 A 所有的 Shared 文件      |
| A08 | Bot B 不可 retry A 所有的 Shared Job |
| A09 | 偽造 Namespace 或 ownership 欄位被拒絕  |
| A10 | Bot 停用、刪除或權限變更後，既有 ACL 仍有效      |
| A11 | 撤銷與 publication 競態不會重新發布失效來源    |

### 10.3 PostgreSQL Integration Tests

使用真實 PostgreSQL 測試環境驗證：

- Document source persistence。
- Source ownership。
- Job creation。
- Source versioning。
- Idempotency。
- Shared Namespace。
- Revoke。
- Worker publication。
- LLM release pinning。
- Runtime restart 後 Job 可恢復。

不可只依靠 SQLite 或 mocked queue 驗收。

### 10.4 Frontend Tests

使用現有 Playwright 測試架構：

- 選擇 Bot。
- 上傳 TXT/Markdown。
- 選擇 Private/Shared。
- 顯示 Job 狀態。
- 更新文件。
- 撤銷文件。
- Retry failed job。
- 切換 Bot 不會殘留上一個 Bot 的文件清單。
- 不具備管理權限時不顯示修改操作。
- 既有 Graph Memory Explorer 功能不受影響。



ACL 驗收必須直接檢查 retrieval result、Memory Net 或最終注入的 Context，不能只依賴 LLM 回答判斷是否隔離成功。

---

## 11. MVP 不實作項目

本次明確不包含：

- PDF parsing。
- DOCX parsing。
- OCR。
- 網頁 URL ingestion。
- Google Drive integration。
- GitHub repository ingestion。
- 大型文件分段上傳。
- 批次文件上傳。
- 資料夾管理。
- Global Memory。
- 跨 Project 知識共享。
- 任意 Bot-to-Bot Private Memory access。
- 私人文件一鍵轉為共享文件。
- 獨立 Knowledge Base service。
- 新的 RAG pipeline。
- 新的 Vector Database。
- 新的 LLM provider。
- Graph Memory 核心演算法重構。
- CI/CD 架構重構。

上述功能留待後續需求確認。

---

## 12. Definition of Done

以下條件全部成立才算完成：

- [ ] Frontend 可上傳 TXT、Markdown。
- [ ] 可指定目標 Bot。
- [ ] 可選擇 Bot Private 或 Project Shared。
- [ ] 文件使用既有 Graph Memory ingestion pipeline。
- [ ] 原始文件與 metadata 正確持久化。
- [ ] Worker 可完成知識編譯及發布。
- [ ] Frontend 可查看 ingestion 狀態。
- [ ] Frontend 可更新、撤銷文件。
- [ ] 失敗 Job 可重試。
- [ ] Private Memory 不會跨 Bot 洩漏。
- [ ] Shared Memory 可由同專案授權 Bot 檢索。
- [ ] Shared 文件修改權限受到 ownership 保護。
- [ ] Runtime restart 不會遺失已接受的 Job。
- [ ] 文件撤銷後不再進入 retrieval。
- [ ] 既有 Session ingestion 正常運作。
- [ ] 既有 Graph Memory Explorer 正常運作。
- [ ] PostgreSQL integration tests 通過。
- [ ] Frontend Playwright tests 通過。
- [ ] Typecheck 與 build 通過。
- [ ] 未增加不必要的 GCP 資源。

---

## 13. Codex 執行要求

開始實作前：

1. 確認最新 main commit。
2. 檢查現有 Document ingestion、Source Store、Graph Worker、Cloud Tasks delivery 路徑。
3. 確認 shared source ownership 與文件版本的實際語意。
4. 確認現有 API request body limit、maintenance gate 與 LLM release pinning。
5. 以最小改動完成本計畫。

若發現現有程式已提供相同能力，直接重用，不重複實作。

不得為了預期未來功能建立過度抽象的 interface、service framework 或 plugin architecture。

不得直接操作 Production GCP 或執行 destructive database reset。

完成後提交：

```text
docs/GRAPH_MEMORY_DOCUMENT_INGEST_MVP_REPORT.md
```

報告至少包含：

- Base commit。
- Implementation commit。
- 修改檔案清單。
- API contract。
- 實際 ingestion sequence。
- Frontend 截圖。
- Private/Shared ACL 驗證結果。
- Document update/revoke 驗證結果。
- Worker delivery/recovery 驗證結果。
- PostgreSQL 測試結果。
- Frontend 測試結果。
- Typecheck/build 結果。
- Database migration 是否必要。
- GCP configuration 是否需要調整。
- Deployment instructions。
- 已知限制及未完成項目。

所有測試結果必須來自實際執行，不得將未執行的測試標記為 PASS。

---

## 14. 最終實作原則

本次功能的本質是：

**Expose existing Graph Memory Document Ingestion to the frontend.**

不是：

**Build another Knowledge Base System.**

所有外部文件與 Session 知識應繼續由 Runtime Graph Memory 統一管理，並沿用既有 Bot Private / Project Shared Namespace、Graph Compiler、Retriever 與 Storyteller。
