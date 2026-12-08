# Graph Memory — Ingest & Event-based Provenance MVP 實作計畫書

## 1. 專案資訊

- Repository：https://github.com/jiangweitaiwan/hermes_agui.git
- 評估基準 Commit：`521cef49925b9174940eee36752074f834a27269`
- 實作基準：開始實作時的最新工作分支
- 實作原則：MVP、最小改動、重用既有基礎設施

本次不重新設計 Graph Memory 核心架構，而是針對既有系統進行三項優化。

## 2. 實作目標

| 項目 | 現有問題 | 優化目標 |
|---|---|---|
| Ingest Admission | REGEX 過度限制有效知識進入系統 | 放寬入口，由 Parser 判斷記憶價值 |
| Document Event-driven | 文件上傳後等待 Scheduler 派送 | 上傳完成後立即觸發 ingest |
| Event-based Provenance | 無法方便地從 Graph Memory 找回原始 Session | 利用既有 Event、Edge、Evidence 回溯 Bot / Thread / Run |

### 2.1 本次不實作

- `graph_node_evidence`。
- `graph_event_sources`。
- 跨 Session 的 Event Matcher。
- 新增 LLM 呼叫階段。
- 新增 Cloud Tasks Queue、Worker 或 GCP Service。
- 重構 Query Parser、Retriever、Storyteller。
- 全量歷史記憶重新 ingest。
- 獨立的品質評估平台或 LLM 品質 Benchmark。
- 重建 CI/CD 或部署 Recovery 機制。

---

# Part 1 — Ingest Admission 優化

## 3. 現況

主要相關檔案：

```text
examples/copilotkit/server/graph/
├── session-ingestor.ts
├── completion-api.ts
├── document-api.ts
├── ingest-queue.ts
├── postgres-ingest-queue.ts
├── parser.ts
└── compiler-v2.ts
```

目前 Session ingest 存在以下過濾條件：

1. User message 不可為空。
2. Assistant answer 至少 40 字元。
3. 不得包含 sensitive REGEX 匹配內容。
4. 必須包含特定知識關鍵字。

第四項透過固定關鍵字判斷內容是否具有記憶價值，容易漏掉使用者偏好、簡短決策、技術參數及狀態變更。

## 4. 新 Admission Policy

### 4.1 設計原則

Admission Filter 不負責判斷知識價值，只負責判斷資料是否適合安全進入 ingest pipeline。

知識價值由既有 LLM Parser 判斷。

### 4.2 移除限制

從 `session-ingestor.ts` 移除：

- Assistant answer 至少 40 字元的限制。
- 知識關鍵字 REGEX。

不得以另一套知識關鍵字白名單取代原本 REGEX。

### 4.3 保留限制

保留既有：

- Namespace 與 Bot 授權檢查。
- Session completion 有效性檢查。
- 空白或無有效內容檢查。
- User / Assistant message 大小限制。
- Sensitive information 檢查。
- Run-level idempotency。
- Deployment epoch / admission fence。
- Document 檔案格式及大小限制。

不將失敗、未完成或 replay 的 Session 當成正常 Session ingest。

### 4.4 Sensitive REGEX

保留既有敏感資訊安全邊界，避免將真實憑證儲存至 Raw Source 或傳送給 Graph Memory LLM。

本次只修正明確可確認的 false positive，例如已知的 placeholder。

不應為了放寬 Admission 而直接移除敏感資訊檢查。

對於無法可靠區分的疑似憑證，繼續採取保守策略。

Document 入口也應使用一致的敏感資訊安全原則，但保留文件專屬的格式及大小驗證。

不新增複雜的 Secret Detection Service。

## 5. Parser 語意判斷

### 5.1 Parser 責任

Parser 負責識別具有長期記憶價值的資訊，包括：

- 穩定知識。
- 使用者偏好。
- 技術決策。
- 系統架構及設定。
- 事件與狀態變更。
- 未解決問題。
- 具體文件或程式碼相關知識。
- 有上下文支持的確認及否定。

排除：

- 無實質內容的寒暄。
- 單純致謝。
- 沒有知識貢獻的對話。
- 無法從來源支持的推測。

維持既有 Subject、Narrative、Stable Attribute schema，不增加 Object 或新的抽取分類。

### 5.2 空抽取結果

Parser 必須允許：

```json
{
  "subjects": [],
  "narratives": [],
  "stableAttributes": []
}
```

當 Parser 回傳合法的空結果：

```text
Parser
  → Empty Result
  → Skip Matcher
  → Skip Abstractor
  → Skip Wiki Publication
  → Skip Embedding
  → Job Completed
```

注意事項：

- 空結果屬於正常完成，不是 ingest failure。
- 不建立空 Wiki。
- 不建立虛假的 Subject、Event 或 Edge。
- 不需要新增 Job State。
- 不得將 LLM 呼叫失敗、Schema 驗證失敗或 Evidence 驗證失敗轉換成空結果。
- 沿用既有 claim、lease、publication 及完成狀態的原子性要求。

### 5.3 LLM 成本控制

維持原本三個 ingest LLM 階段。

若沒有需要匹配的 Subject，或沒有需要抽取關係的 Narrative，應在符合現有資料契約的前提下，跳過不必要的後續 LLM 呼叫。

不新增獨立的 Knowledge Classifier。

## 6. Admission Logging

沿用既有 logging 和 metrics，最少能區分：

```text
accepted
skipped_empty
skipped_sensitive
skipped_unauthorized
skipped_duplicate
completed_no_knowledge
```

以上為建議的語意分類，不要求建立新資料表或監控服務。

Log 不得輸出原始 Session、憑證或完整敏感文字。

---

# Part 2 — Document Event-driven Ingest

## 7. 現況

主要相關檔案：

```text
examples/copilotkit/server/graph/
├── document-api.ts
├── completion-api.ts
├── postgres-ingest-queue.ts
├── postgres-source-store.ts
├── evolution.ts
├── tasks.ts
└── worker-cli.ts
```

既有 Document API 已具備：

- Raw Source 儲存。
- Document version 管理。
- Graph Job 建立。
- Idempotency。
- Durable Task Delivery。

既有 migration：

```text
008_task_deliveries.sql
```

會在 Graph Job 建立時產生對應的 `task_deliveries` 紀錄。

目前 Document API 沒有在 enqueue 完成後立即派送 Cloud Task，而是等待 Scheduler reconciliation。

## 8. 目標架構

```text
Session Completion
        │
        ├───────────────┐
        │               │
Document Upload / Update / Retry
        │
        ▼
Existing Ingest Admission
        │
        ▼
Raw Source + Graph Job
        │
        ▼
Durable Task Delivery
        │
   Transaction Commit
        │
        ▼
Immediate Task Dispatch
        │
        ▼
Existing Cloud Tasks Queue
        │
        ▼
Existing Graph Worker
        │
        ▼
Parser → Matcher → Abstractor
        │
        ▼
Graph Memory
```

Scheduler 保留，但用途改為補償失敗或遺漏的 Task，而不是正常 Document ingest 的主要觸發機制。

## 9. 實作內容

### 9.1 重用 CloudTasksDelivery

沿用 `tasks.ts` 中既有：

```typescript
CloudTasksDelivery.enqueue(jobId)
```

實作前先追蹤 Session completion 的完整即時派送路徑，確認現有 Dispatcher、delivery fence、Cloud Tasks 設定與 Runtime 注入方式。

優先重用現有方法。

若需要共用 helper，保持為最小的 Graph Job dispatch helper，不建立新的 Dispatcher Service 或獨立 Event Bus。

### 9.2 Dispatch 時機

必須在以下資料成功持久化，且資料庫 transaction commit 完成後，才執行 Cloud Task dispatch：

- Raw Source。
- Source version。
- Graph Job。
- Durable Task Delivery。
- Idempotency record。

不可在 transaction commit 前派送 Task。

### 9.3 Document API

以下操作支援即時派送：

| 操作 | 行為 |
|---|---|
| Upload | 建立 Source 和 Job 後立即派送 |
| Update | 建立新版本及 Job 後立即派送 |
| Retry | Job 重新進入 pending 後立即派送 |
| Revoke | 沿用既有撤銷行為；若產生重建 Job，可重用即時派送 |

沿用既有 HTTP API 與前端操作方式。

Document Upload / Update 不等待 LLM ingest 完成。

### 9.4 Dispatch 失敗處理

如果 Source 和 Job 已經成功建立，但 Cloud Task dispatch 失敗：

1. 保留 Raw Source。
2. 保留 Graph Job。
3. 保留 Task Delivery。
4. 記錄 dispatch error。
5. 維持 API accepted 語意。
6. 由 Scheduler reconciliation 重新派送。

概念程式：

```typescript
const jobId = await queue.enqueue(
  namespace,
  input
);

try {
  await dispatchEligibleJob(jobId);
} catch (error) {
  logDispatchFailure(jobId, error);
}

return jobId;
```

實際實作需沿用既有 API 契約、job eligibility、epoch fence 和授權檢查。

不可使用未等待的 background Promise，避免 Cloud Run 在 HTTP response 結束後中斷派送。

### 9.5 Idempotency

保留既有：

- Source idempotency。
- Job idempotency。
- Worker claim / lease。
- Publication atomicity。
- Deployment fence。

重複上傳或重複 Retry 不應產生重複的 Graph publication。

已完成或已取消的 Job 不應被正常即時派送重新啟動。

不追求 Exactly-once Task Delivery，沿用現有 At-least-once delivery 與冪等消費模型。

## 10. Scheduler 職責

保留既有 reconciliation，負責：

- Cloud Tasks dispatch failure。
- 遺漏的 Task Delivery。
- Pending job 未被處理。
- Running job lease expired。
- 既有 indexing 補償工作。

不移除目前 Scheduler。

不建立額外 Scheduler。

## 11. Local Mode

SQLite / Local Mode 不依賴 Cloud Tasks。

保留現有 MemoryEvolution timer 及 local worker 機制。

若已有安全且可重用的本地即時喚醒方法，可以沿用；否則不為本次優化新增本地事件系統。

本次 Event-driven 優化主要針對 PostgreSQL / Cloud Run 部署模式。

---

# Part 3 — Event-based Provenance

## 12. 設計目標

使用者在 Graph Memory Browser 搜尋 Subject、Event 或 Edge 後，可以找回產生該記憶的原始 Session。

來源包含：

```text
Bot ID
Thread ID
Run ID
```

不在每個 Subject 上重複保存 Bot / Thread ID。

不建立新的 Node Evidence 資料表。

## 13. 核心架構

沿用現有 Graph Memory 的 Event 機制。

Event 是具有共同情境的一組 Subject 和 Edge 所形成的子網路。

```text
Subject ─── Edge ─── Subject
               │
             Event
               │
         Edge Evidence
               │
          Raw Source
               │
         Session Origin
               │
       Bot / Thread / Run
```

Event 的來源由其所包含 Edge 的既有 Evidence 推導。

不額外持久化一份 Event → Session 的關聯。

## 14. 現有資料表

優先重用：

| Table | 職責 |
|---|---|
| graph_subjects | Subject |
| graph_events | Event |
| graph_fact_edges | Edge 及 event_id |
| graph_edge_evidence | Edge 來源證據 |
| graph_subject_attribute_evidence | Subject 屬性來源 |
| graph_sources | Raw Source metadata |
| graph_session_origins | Bot / Thread / Run |
| graph_revision_provenance | Wiki revision provenance |

主要相關程式：

```text
examples/copilotkit/server/graph/
├── v2-types.ts
├── relation-abstractor.ts
├── compiler-v2.ts
├── v2-store.ts
├── provenance.ts
├── v2-browser.ts
├── browser-store.ts
├── browser-query.ts
├── browser-types.ts
├── postgres-source-store.ts
├── postgres-ingest-queue.ts
└── v2-revoke.ts
```

## 15. Event Provenance Query

### 15.1 Edge Source Query

```text
Edge
  → graph_edge_evidence
  → graph_sources
  → graph_session_origins
```

回傳該 Edge 的有效來源。

### 15.2 Event Source Query

```text
Event
  → Member Edges
  → Edge Evidence
  → Raw Sources
  → Session Origins
  → DISTINCT
```

概念 SQL：

```sql
SELECT DISTINCT
    f.event_id,
    o.provenance->>'botId' AS bot_id,
    o.provenance->>'threadId' AS thread_id,
    o.provenance->>'runId' AS run_id
FROM graph_fact_edges f
JOIN graph_edge_evidence e
    ON e.ns = f.ns
    AND e.edge_id = f.edge_id
JOIN graph_sources s
    ON s.ns = e.ns
    AND s.id = e.source_id
    AND s.version = e.source_version
JOIN graph_session_origins o
    ON o.ns = e.ns
    AND o.source = e.source_id
WHERE f.ns = :namespace
    AND f.event_id = :event_id
    AND NOT s.deleted;
```

上述 SQL 僅表示查詢方向。

正式實作需處理：

- Event membership 正確性。
- Edge / Evidence 有效性。
- Source version 有效性。
- Namespace 隔離。
- Shared Memory ACL。
- 分頁及查詢上限。

不可直接將 Edge 的所有 Evidence 無條件視為特定 Event 的來源，需先確認 Event 與 Edge 去重後的歸屬關係。

### 15.3 Subject Source Query

Subject 的來源分為兩個管線。

第一個管線：

```text
Subject
  → Related Edges
  → Events
  → Event Sources
```

第二個管線：

```text
Subject
  → Stable Attributes
  → Attribute Evidence
  → Raw Sources
  → Session Origins
```

將兩個管線的結果合併並去重。

```text
Event Sources
       +
Attribute Sources
       │
       ▼
 UNION / DISTINCT
       │
       ▼
 Session Sources
```

因此，即使 Subject 沒有 Edge 或 Event，仍然能透過 Attribute Evidence 找回原始 Session。

### 15.4 MVP 的來源範圍

只追蹤對 Graph Memory 有實質貢獻的 Session。

如果一個 Session 只是提到既有 Subject，但沒有新增 Edge、Event 或 Stable Attribute，不要求建立額外來源關聯。

不追蹤 Subject 的每一次 mention。

---

## 16. Event 與 Edge Membership

### 16.1 現有潛在問題

目前：

- Event ID 與 Source context 有關。
- Edge ID 由 semantic hash 產生。
- `graph_fact_edges` 只儲存一個 event_id。
- 相同 Edge 再次 publication 時，可能沿用舊 Edge 並新增 Evidence。

因此不同 Event 若共用相同 Edge，可能造成新的 Event membership 遺失。

### 16.2 實作原則

Codex 必須先透過原始碼及最小測試確認：

```text
Event A → Edge X
Event B → Edge X
```

是否能正確保存及查詢。

若既有資料模型可正確表示，直接沿用，不修改資料庫結構。

若確實存在 membership 遺失，優先評估能否利用既有 Evidence 與 Source context 修正。

如果無法安全推導，才允許新增最小的 Event–Edge 關聯結構。

候選結構：

```text
graph_event_edges
    ns
    event_id
    edge_id
```

只有在確認必要時才實作。

另外，若共用 Edge 的 Evidence 分屬不同 Event，單純 Event–Edge 關聯仍不足以確認來源，必須保留必要的 Source context，使 Event 來源不被其他 Event 的 Evidence 污染。

不得透過刪除 Edge semantic deduplication 或錯誤合併 Event 的方式規避問題。

不實作跨 Session Event 語意匹配。

## 17. Session Knowledge Deduplication

### 17.1 現有問題

既有 `graph_session_knowledge` 會使用 knowledgeHash 重用 ingest job。

不同 Run 若具有相同知識內容，可能共用既有 Job，導致新 Run 的原始來源沒有被完整保存。

這與 Session provenance 需求衝突。

### 17.2 新去重原則

| 情境 | 處理方式 |
|---|---|
| 相同 Run 重複送達 | 去重 |
| 不同 Run 內容相同 | 保留不同 Session Source |
| 不同 Thread 包含相同知識 | 保留不同 Thread Source |
| 相同 Subject | 沿用 Subject Matcher |
| 相同 Edge | 沿用既有 semantic deduplication |
| 相同 Thread 多個 Run | 前端聚合顯示 |

### 17.3 MVP 實作

保留以 Bot / Thread / Run 為基礎的 idempotency。

取消跨 Run 的 knowledgeHash job 重用，確保每個有效且被接受的 Run 都能建立自己的 Raw Source 和 Job。

不要求移除既有歷史去重資料表。

對 PostgreSQL 及 SQLite 路徑採用一致的語意。

不建立 LLM 抽取結果快取。

需注意：本項改動可能增加 Raw Source、Job 及 Parser 呼叫次數，但可以保證新 ingest 的來源可追溯性。

## 18. Event 去重策略

本次不新增 Event Matcher。

維持目前 Event identity 生成方式，除非為修復 membership 正確性所必需。

不因為兩個 Event 具有相同 Subject 或相似 Edge，就判定兩者為同一真實事件。

本次去重只發生在來源查詢及前端顯示層。

---

# Part 4 — Graph Browser 與 Session Navigation

## 19. API 設計

優先擴充現有 Graph Browser API。

不建立另一套 Graph Memory API Service。

支援以下查詢能力：

```text
Subject → Events
Subject → Sources
Event   → Edges
Event   → Sources
Edge    → Sources
```

如果現有 API 已支援 Event 或 Edge Provenance，直接重用。

來源查詢應採用 lazy loading 及分頁，不在每次 Graph 搜尋時載入所有歷史 Session。

## 20. Source Response

建議回傳結構：

```typescript
interface SessionSourceReference {
  botId: string;
  threadId: string;
  runId: string;
  sourceId: string;
  sourceVersion: number;
}
```

Document source 沿用既有 Document Provenance。

```typescript
interface DocumentSourceReference {
  kind: "document";
  botId: string;
  sourceId: string;
  version: number;
  title: string;
}
```

以上為概念介面。

優先擴充既有 `ProvenanceSchema`、Browser types 或 response structure，避免重複定義同義資料結構。

不新增需要 LLM 產生的 Session title。

若現有 Thread metadata 有 title，直接使用；否則顯示 Thread ID。

## 21. Thread 聚合

API 或前端以：

```text
botId + threadId
```

作為 Thread 去重 key。

保留該 Thread 下的 Run IDs。

例如：

```text
Event: CI/CD Deployment Refactor

Sources:

Researcher / Thread A
  Run 001
  Run 002
  Run 003

Reviewer / Thread B
  Run 004
```

前端顯示兩筆 Thread，而不是四筆重複的 Session 來源。

不可因為 UI 聚合而刪除原始 Run 資料。

## 22. Frontend

主要檔案：

```text
examples/copilotkit/frontend/
├── api/graph.ts
└── memory/
    └── GraphView.tsx
```

實作前確認目前 Bot、Thread 切換及對話載入方式。

優先沿用現有 UI 元件。

### 22.1 Subject Detail

顯示：

- 現有 Wiki。
- 現有 Relations。
- Related Events。
- Sources。

### 22.2 Event Detail

顯示：

- Event title。
- Event summary。
- Event time。
- Member Subjects。
- Member Edges。
- Session Sources。

### 22.3 Edge Detail

沿用既有 Edge Evidence / Provenance 顯示。

增加可操作的 Open Session。

### 22.4 Open Session

```text
Graph Memory
  → Subject / Event / Edge
  → Sources
  → Open Session
  → Select Bot
  → Select Thread
  → Load Conversation
```

如果既有 Thread UI 支援定位 Run，則重用。

如果不支援，MVP 只要求成功開啟原始 Thread，不新增複雜的 Message 定位機制。

## 23. 權限與來源撤銷

Graph Memory access 不等於原始 Session access。

必須保留：

- Bot ownership。
- Principal / Project isolation。
- bot_private。
- project_shared。
- 原始 Thread 存取權限。
- Source revoke / deletion。
- Source version validity。

Shared Memory 不得透過 Provenance API 洩漏無權存取的私人 Thread metadata。

原始 Session 已刪除或無權存取時：

- 不提供可用的 Open Session。
- 顯示適當的來源不可用狀態。
- 不繞過既有 Thread API 授權。

Document Update / Revoke 後，來源查詢必須符合原有版本及撤銷語意。

---

# Part 5 — Storage、效能及相容性

## 24. Storage 原則

本次預設不新增 Graph Memory 資料表。

尤其禁止建立：

```text
graph_node_evidence
graph_event_sources
```

來源追蹤透過既有 Evidence JOIN 即時取得。

只有確認 Event–Edge membership 存在資料完整性問題且無法使用現有結構修正時，才允許新增最小必要的關聯資料結構。

## 25. Query 效能

避免：

- 全 Graph 掃描。
- N+1 Source Query。
- 每次 Retrieve 都查詢完整 Thread。
- 載入 Subject 的所有歷史 Session。
- 不受限制的 Graph traversal。
- 將完整原始 Session 注入 Storyteller。

檢查既有索引是否覆蓋以下查詢：

```text
namespace + event_id
namespace + from_subject_id
namespace + to_subject_id
namespace + edge_id
namespace + subject_id
namespace + source_id + source_version
```

只有缺少必要索引時，才新增 migration。

不得建立 Materialized View、額外 Cache Service 或預先物化所有 Event Source。

## 26. PostgreSQL / SQLite

保留兩種 Storage Backend 的相容性。

需要同步處理：

- Admission。
- Session idempotency。
- Parser 空結果。
- Event provenance。
- Attribute provenance。
- Source revoke。
- Browser response。

Cloud Tasks 即時派送只適用於已配置 Cloud Tasks 的部署模式。

## 27. 歷史資料

本次不全量重新 ingest。

對既有記憶，直接利用已儲存的 Edge Evidence、Attribute Evidence 和 Session Origins 提供來源查詢。

以下歷史資料不保證可以復原：

- 被舊 REGEX 排除的 Session。
- 因 knowledgeHash deduplication 未建立的來源。
- 已刪除的 Source。
- 已遺失的 Event membership。

如果需要資料修復，只實作可由現有資料確定性推導的部分，不使用 LLM 猜測歷史來源。

---

# Part 6 — 實作順序

## 28. Phase 1：Admission

1. 移除知識關鍵字 REGEX。
2. 移除 Assistant 40 字元限制。
3. 保留安全及授權檢查。
4. 更新 Parser prompt。
5. 支援合法空抽取結果。
6. 完成空結果短路。
7. 更新對應測試。

## 29. Phase 2：Document Event-driven

1. 盤點現有 Session 即時派送路徑。
2. 重用 Graph Task Delivery。
3. 修改 Document Upload / Update。
4. 修改 Document Retry。
5. 確認 Revoke 衍生工作的派送方式。
6. 保留 Scheduler reconciliation。
7. 更新對應測試。

## 30. Phase 3：Event-based Provenance Backend

1. 檢查 Event / Edge membership。
2. 修正必要的資料完整性問題。
3. 取消跨 Run knowledgeHash job 重用。
4. 保留 Run-level idempotency。
5. 實作 Edge Source Query。
6. 實作 Event Source Query。
7. 實作 Subject Source Query。
8. 整合 Attribute Evidence。
9. 完成 ACL、來源有效性及分頁。
10. 更新 Browser API 及測試。

## 31. Phase 4：Frontend

1. Subject Detail 增加 Events。
2. Event Detail 增加 Sources。
3. Edge Detail 增加 Open Session。
4. Thread-level 去重及 Run 聚合。
5. 沿用 Bot / Thread navigation。
6. 處理不可存取及已刪除來源。

## 32. Phase 5：文件及部署維護

更新：

```text
docs/GRAPH_MEMORY_INGEST_PROVENANCE_MVP_PLAN.md
docs/GRAPH_MEMORY_INGEST_PROVENANCE_MVP_REPORT.md
CODEX_DEPLOYMENT.md
```

如果既有部署文件位於其他目錄，沿用實際路徑，不建立重複文件。

Deployment 文件需要說明：

- 修改的 Service。
- 是否需要重新 Build Image。
- 是否需要 DB migration。
- 是否需要更新 DB grants。
- Runtime Cloud Tasks dispatch 權限。
- 既有 Scheduler 的保留方式。

不新增 GitHub Actions 部署流程或 Recovery 基礎設施。

---

# Part 7 — 最小測試要求

## 33. 測試原則

本次先專注於實作。

不建立獨立的品質 Baseline、LLM Benchmark 或大型驗收管線。

沿用並更新現有測試，加入必要的 regression tests。

## 34. Admission Tests

- 不含原本關鍵字的有效 Session 可以進入 Queue。
- 少於 40 字元的有效 Assistant 回覆可以進入 Queue。
- 空白 Session 仍被排除。
- 真實憑證仍被阻擋。
- 未授權 Session 仍被拒絕。
- Parser 合法空結果正常完成。
- 空結果不觸發後續不必要的 LLM 呼叫。
- Parser validation failure 不被誤判為正常空結果。

## 35. Event-driven Tests

- Upload 完成後立即 dispatch。
- Update 完成後立即 dispatch。
- Retry 成功後立即 dispatch。
- Transaction failure 不 dispatch。
- Dispatch failure 保留 Job 與 Delivery。
- Scheduler 可補派失敗的 Delivery。
- 重複 Task 不產生重複 Publication。
- 已取消 Job 不被錯誤重新啟動。

## 36. Provenance Tests

- Edge 可回溯原始 Session。
- Event 包含多個 Edge 時，來源正確去重。
- Subject 可透過 Event 回溯 Session。
- 無 Edge 的 Subject 可透過 Attribute Evidence 回溯 Session。
- 不同 Run 內容相同時，仍保留各自來源。
- 相同 Run 重複送達不產生重複 Source。
- 相同 Thread 多個 Run 可以聚合。
- 共用 Edge 的不同 Event 不遺失 membership。
- 共用 Edge 的 Evidence 不錯誤歸屬至其他 Event。
- Revoked Source 不再作為有效記憶來源。
- 跨 Bot / Project 權限隔離正常。

## 37. Frontend Tests

沿用現有 Browser 測試機制，確認：

- Subject 可以瀏覽相關 Events。
- Event 可以查看 Sources。
- Edge 可以查看 Sources。
- Open Session 能開啟正確 Bot / Thread。
- 無權存取的來源不可直接開啟。
- Source list 支援分頁及去重。

---

# Part 8 — 最終交付要求

## 38. Implementation Report

建立：

```text
docs/GRAPH_MEMORY_INGEST_PROVENANCE_MVP_REPORT.md
```

報告包含：

1. 實際修改的檔案。
2. Admission 改動前後差異。
3. Parser 空結果處理。
4. Document 即時派送流程。
5. Session deduplication 改動。
6. Event-based Provenance 查詢路徑。
7. Event / Edge membership 的檢查結果。
8. 是否新增資料庫 migration 或關聯結構，以及必要性。
9. Frontend Session navigation。
10. 測試執行結果。
11. 部署需求。
12. 尚未處理的限制。

## 39. 最終設計約束

本次實作必須遵守：

- Admission 追求 Recall，Parser 負責 Precision。
- Document 和 Session 重用既有 ingest infrastructure。
- Scheduler 作為 Task Delivery 補償機制。
- Event 作為記憶情境與 Session 來源的聚合單位。
- 優先使用既有 Edge Evidence 和 Attribute Evidence。
- Knowledge 可以去重，但不能因此遺失有效來源。
- 不追蹤所有 Subject mention。
- 不增加 LLM 階段。
- 不建立不必要的資料表。
- 不過度設計。

完成上述範圍即可結束本次 MVP，不自行擴充 Graph Memory 的其他功能。

## 40. Phase 1–2 階段狀態（2026-12-08）

本輪以 `195170616de3bc63a913561779c56b3a1b96f98c` 為實作基準，只交付 Phase 1 Admission 與 Phase 2 Document Event-driven 的 MVP。
實作、驗證限制及下一輪入口見 [階段報告](GRAPH_MEMORY_INGEST_PROVENANCE_MVP_REPORT.md)。
Phase 3 的跨 Run knowledgeHash 去重調整、Event membership／來源查詢與 Phase 4 UI 尚未實作。


## 41. Phase 3–5 MVP 實作狀態（2026-12-08）

接續基準：`5cb7abb3e790eed2d0f5c17818af1142c6f24533`；工作分支：`codex/graph-memory-phase3-5`。

- Phase 3：SQLite／PostgreSQL 不再使用 knowledgeHash 重用其他 Run 的 Job；保留原 Run key、fingerprint、claim／lease／publication fences。
- 共用 semantic Edge 的雙 Event 測試證實舊 `event_id` first-write 行為會遺失 membership。依第 24 節例外，新增最小的 `graph_event_edge_evidence`：Event + Edge + 既有 Evidence 完整 key，不保存 Session Origin 副本。
- 新的 metadata-only `events`／`sources` Browser API 實作 Event 精確 evidence、Edge sources、Subject → Events sources 與 attribute sources，具來源有效性、ownership、namespace 隔離、有界 cursor 分頁與回應前重驗。
- Phase 4：Subject Related Events、Event summary／time／member edges／subjects／Sources、Edge Sources、Thread 去重／Run 集合、Open Session 已串接既有 Bot／Thread UI。
- Host thread ID 透過既有 mappings 批次反查 browser thread ID；沒有 mapping 時不開啟。點擊時經原 history API 驗證；失敗顯示不可用，不建立新 mapping 或繞過授權。
- Phase 5：報告第 7 節及 `deploy/gcp/README.md` 記錄 migration 017、Runtime grants、image rebuild 與既有 maintenance／Scheduler 要求。

歷史多來源 Edge 的精確 Event membership 無法確定，不猜測回填。僅回填單一 Source/version 的既有 Edge；
混合歷史來源仍可從 Edge Evidence／Attribute Evidence 查詢。沒有全量 re-ingest 或新增 LLM 階段。
Thread 聚合以每個來源分頁為界；翻頁會取代視窗並保留其他 Run 可供繼續查詢。
完整驗證結果與環境限制以報告第 7 節為準；未執行部署。
