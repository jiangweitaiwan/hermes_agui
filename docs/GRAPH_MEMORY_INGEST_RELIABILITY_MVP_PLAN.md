# Graph Memory Ingest Reliability & Inspector — Codex MVP 實作計畫書

- Repository: https://github.com/jiangweitaiwan/hermes_agui.git
- Base branch: `main`
- 日期：2026-12-11
- 建議存放：`docs/GRAPH_MEMORY_INGEST_RELIABILITY_MVP_PLAN.md`
- 實作順序：Part 1 → Part 2 → Part 3
- 原則：MVP、重用既有架構、避免過度設計。

## 1. 目標與範圍

解決 Parser 驗證失敗後輸出遺失、Reasoning 耗盡 Token 預算、8192 Token 配置上限、確定性錯誤反覆重試、needs_review 中斷後無法恢復，以及 Explorer 缺乏階段診斷等問題。不改變既有知識抽取及檢索架構。

三個 Part 共用 Stage Artifact Persistence：Part 1 保存候選輸出與診斷；Part 2 將已驗證結果用於 Checkpoint / Resume；Part 3 提供前端 Inspector。

## 2. 目標架構

```mermaid
flowchart TD
 A[Session / Document] --> B[Source Admission / REGEX]
 B --> C[Parser]
 C --> D[Subject Matcher]
 D --> E[Relation Abstractor]
 E --> F[Wiki Merge / Publication]
 F --> G[Embedding]
 C --> H[(Stage Artifacts)]
 D --> H
 E --> H
 F --> H
 G --> H
 H --> I[Runtime API]
 I --> J[Ingest Inspector]
```

PostgreSQL 為持久化來源，不依賴 Cloud Run 本地磁碟。Candidate 與 Accepted Checkpoint 必須分離；先保存、再驗證；只有通過驗證且相容的 Checkpoint 才可重用。沿用 Worker、Queue、Lease、LLM Registry、Graph Publication。LLM Management 管理模型配置，Explorer 管理觀測與處置。

# Part 1 — Parser Reliability

## 3. Stage Artifact 持久化

新增 `graph_ingest_stage_artifacts`，Part 1 先整合 Parser，Part 2 擴充其他階段。

| 欄位 | 建議型別 | 用途 |
|---|---|---|
| id | UUID | Artifact ID |
| job_id | 既有 Job ID 型別 | 關聯 Job |
| stage | TEXT | 階段 |
| attempt | INTEGER | 階段執行次數 |
| status | TEXT | Artifact 狀態 |
| source_version | 既有型別 | 來源版本 |
| source_hash / input_hash | TEXT | 來源與輸入指紋 |
| raw_output | TEXT | 原始輸出，包含不完整 JSON |
| normalized_output | JSONB | 正規化候選結果 |
| validation | JSONB | Verdict、Issue Code、Path |
| provider / model / release_id | TEXT | 模型及配置版本 |
| prompt_hash / schema_version / validator_version | TEXT | 相容性資訊 |
| finish_reason | TEXT | 停止原因 |
| token_usage | JSONB | Token Usage |
| error_code / error_detail | TEXT / JSONB | 安全診斷資訊 |
| started_at / finished_at / created_at | TIMESTAMPTZ | 時間紀錄 |

唯一鍵 `(job_id, stage, attempt)`；索引 `(job_id, stage)`、`(created_at)`。SQL 型別、FK、Schema 與 Migration 編號依現有慣例。raw_output 必須是 TEXT 而非 JSONB。

Artifact 狀態：`running`、`generated`、`accepted`、`needs_review`、`rejected`、`failed`、`superseded`。只有 accepted 且通過相容性檢查者可作 Checkpoint。保留歷史 Attempt，不覆寫原始輸出。

建議新增 `server/graph/stage-artifact-store.ts`、`postgres-stage-artifact-store.ts`，沿用 PostgreSQL Pool。

```ts
interface StageArtifactStore {
  startStage(input: StageStartInput): Promise<StageArtifact>;
  saveGenerated(id: string, result: GeneratedResult): Promise<void>;
  saveValidation(id: string, result: ValidationResult): Promise<void>;
  saveFailure(id: string, error: StageError): Promise<void>;
  getArtifact(id: string): Promise<StageArtifact | null>;
  listByJob(jobId: string): Promise<StageArtifact[]>;
  findAccepted(jobId: string, stage: IngestStage): Promise<StageArtifact | null>;
}
```

## 4. Parser 生成與驗證

流程：Generate → Persist Raw Output → Normalize → Validate → Persist Validation → Typed Outcome。

在 JSON Parse、Schema Validation 或 `requireAccepted()` 拋錯之前保存已取得的模型輸出。如果 Adapter 已先解析 JSON，將 Capture 移至上游或透過結構化錯誤攜帶原始輸出。保存失敗不得被誤認為已建立 Checkpoint。

沿用既有 Validation Contract，例如：

```json
{"verdict":"needs_review","issues":[{"code":"SEMANTIC_UNCERTAIN","path":"narratives[2].evidence","message":"Evidence quote has multiple matches","details":{"matchCount":2}}]}
```

修改 `resolveQuotePosition()` 或既有 Evidence Resolver：exact quote 唯一匹配則維持原行為；多個匹配時使用可信 Source Span、Message ID、Chunk Offset 定位；仍不確定則保存合理候選位置並回傳 needs_review。不可任意選第一個位置。Part 1 不做人工選擇 UI，不放寬 Publication 驗證。

## 5. Token Budget 與 Reasoning

將 `maxTokens` 上限由 8192 提高至 65536。使用共用常數，盤點 TypeScript Registry、Legacy Chat Config、Python `hermes_agui/core/llm_registry.py`、`deploy/gcp/llm-registry.schema.json`、Frontend、Runtime Contract、Provider Adapter 及 Boundary Tests。65536 是配置上限，不代表每個模型支援；已知不相容應明確報錯，不靜默截斷。

| Task | 建議 maxTokens | Reasoning |
|---|---:|---|
| Graph Parser | 32768 | Low |
| Subject Matcher | 8192 | Low |
| Relation Abstractor | 16384 | Low / Medium |
| Query Parser | 4096 | Low |
| Storyteller | 8192 | Provider Default |

不強制覆蓋已發布 Release；部署後由 LLM Management Save Draft → Publish。

```ts
interface ReasoningConfig {
  effort?: "none" | "minimal" | "low" | "medium" | "high";
  maxTokens?: number;
}
```

兩欄互斥；未設定使用 Provider Default。僅向支援的模型傳送參數；不支援時明確提示，不假裝生效。OpenRouter 示例：`{"max_tokens":32768,"reasoning":{"effort":"low","exclude":true}}`，或 `reasoning.max_tokens=4096`。Vertex 依 SDK 及模型支援映射 Thinking Configuration。不新增 Capability Discovery Service 或獨立 Reasoning Task；不保存完整 Reasoning Trace。

Tasks UI 增加 Max Output Tokens（1–65536）、Reasoning Configuration（Default、Disabled if supported、Minimal、Low、Medium、High、Custom Token Budget）；沿用 Timeout 與 Draft/Publish。共享預算模型的 custom budget 應小於生成預算；依 Provider 語義驗證。不改 Credential Cache 或 Release 架構。

## 6. Generation Metadata 與大小限制

擴充既有 LLM Response Contract：

```ts
interface GenerationMetadata {
  provider: string; model: string; requestId?: string;
  finishReason?: "stop" | "length" | "content_filter" | "error" | "unknown";
  nativeFinishReason?: string;
  usage?: { inputTokens?: number; outputTokens?: number;
    reasoningTokens?: number; visibleOutputTokens?: number; totalTokens?: number };
  requestedMaxTokens?: number;
  durationMs: number;
}
```

| 欄位 | OpenRouter / OpenAI-compatible | Vertex AI |
|---|---|---|
| 停止原因 | finish_reason | finishReason |
| Token 耗盡 | length | MAX_TOKENS |
| Input | prompt_tokens | promptTokenCount |
| Output | completion_tokens | 依 SDK 語義正規化 |
| Reasoning | completion_tokens_details.reasoning_tokens | thoughtsTokenCount（若有） |
| Total | total_tokens | totalTokenCount |

Adapter 正規化 Output 是否包含 Reasoning；不得重複計算。缺失值顯示 Unknown，不填 0。只有 Provider 停止原因等可靠證據才判定 OUTPUT_TRUNCATED，不因 JSON 無效就推定截斷。

示例：maxTokens=8192，reasoning=7200，visible=992，finish_reason=length，顯示 OUTPUT_TRUNCATED，禁止相同配置自動重跑。

盤點既有 Compiler 64 KiB、Parser 128 KiB 限制及 HTTP Body、Serialization、Schema Payload、Artifact Storage。建議統一 Candidate 上限 1 MiB UTF-8 bytes；Provider Envelope 額外空間須有界。超限保存有界片段、已知實際大小、截斷標記，回報 OUTPUT_SIZE_LIMIT_EXCEEDED；不可視為完整 Candidate 或發布。

參考：https://openrouter.ai/docs/guides/best-practices/reasoning-tokens

## 7. Error-aware Retry

擴充既有錯誤契約，包含 code、category（transient/configuration/output/validation/review/cancelled/internal）、stage、retryable、message、details。保留既有 Validation Issue Code。

| 情境 | 自動 Retry | 處置 |
|---|---|---|
| HTTP 429 / 5xx、暫時網路或 DB 故障 | 有限、Backoff | 依剩餘預算 |
| Provider Timeout | 僅明確暫時性且有剩餘預算 | 否則 Failed |
| OUTPUT_TRUNCATED / OUTPUT_SIZE_LIMIT_EXCEEDED / OUTPUT_INVALID | 否 | Failed |
| SEMANTIC_UNCERTAIN / IDENTITY_UNCERTAIN | 否 | Needs Review |
| SPAN_INVALID | 否 | 依 Verdict |
| Schema Validation Failure | 否 | Failed |
| 401 / 403、Unsupported Parameter | 否 | Failed |
| Job Deadline Exceeded | 否 | Failed |
| Source Revoked | 否 | Cancelled |
| Unknown Internal Error | 否 | Failed，保留診斷 |

Provider Retry 負責短暫 HTTP/Network；Job Retry 負責 Worker 中斷或暫時基礎設施故障；Manual Retry 由使用者修正後觸發；Revalidate 不呼叫 LLM。避免兩層相乘。建議同一 Stage、輸入及配置最多三次應用層 LLM 呼叫嘗試，包含兩層 Retry，持久化計數，Worker 重啟不重置。Provider 內部不可見重試不在控制範圍。

### Part 1 完成條件

- [ ] Parser 原始輸出與 Validation Issues 在失敗時仍可查詢。
- [ ] 不完整 JSON 可保存；Token 上限及 Reasoning 配置前後端一致。
- [ ] Finish Reason、Usage 可取得；缺失值正確處理。
- [ ] 截斷及 needs_review 不自動重跑；正常 Ingest 不受影響。

Part 1 可暫用既有終止狀態保存 needs_review Verdict，Part 2 再引入正式 Job State。

# Part 2 — Stage Checkpoint & Resume

## 8. 擴充 Stage Artifact

| Stage ID | 保存內容 | 恢復策略 |
|---|---|---|
| source_admission | Source Hash、REGEX Result | 可重用 |
| parser | Raw / Normalized Subjects、Narratives | 相容時重用 |
| subject_matcher | Subject Mapping、Canonical IDs | 驗證 Graph 依賴 |
| relation_abstractor | Events、Edges、Relations | 驗證上游 |
| wiki_merge | Wiki Revision、Merge Result | 驗證基礎 Revision |
| publication | Transaction Result、Published IDs | 不重複發布 |
| embedding | Model、Fingerprint、Index Status | 只補缺失 |

依 `compileV2()` 實際函式邊界調整，不為 Stage ID 重寫 Compiler。不重複保存每個 Vector 或完整 Wiki 歷史。

## 9. Checkpoint Compatibility

```ts
interface StageCheckpointIdentity {
  sourceHash: string; inputHash: string; upstreamArtifactIds: string[];
  promptHash?: string; schemaVersion: string; validatorVersion: string;
  taskConfigHash?: string; releaseId?: string;
  graphDependencies?: GraphDependency[];
}
```

重用條件：accepted、Source Version/Hash 相符、未 Revoke、上游未被取代、Prompt/Schema/Validator/Task Config 相容、Graph Revision 有效、Bot Namespace/ACL/Lease 有效。Graph Dependency 無法確認時保守重跑該階段，不建立複雜依賴追蹤系統。

| 變更 | 失效範圍 |
|---|---|
| Source 內容 | 全部 |
| Parser 配置或人工修正 | Parser（修正後使用新候選）及下游 |
| Matcher 配置 | Matcher 及下游 |
| Abstractor 配置 | Abstractor 及下游 |
| Wiki Revision | 受影響 Matcher / Merge 及下游 |
| Embedding 配置 | Embedding |

已 Publication 的 Job 不允許普通 Resume 任意重生成上游；需重新編譯時走既有 Source 更新或版本替換機制。

Resume：Claim Job → 檢查 Source/Lease → 若已 Publication 則直接補 Embedding；否則逐 Stage 尋找相容 Accepted Checkpoint，命中則重用，未命中則執行、保存、驗證。失敗則停止；全部 accepted 才 Atomic Publication。沿用現有 Compiler/Worker，不新增 Orchestrator。

## 10. Job State、Review、Revalidate、Regenerate

Job Status：pending、running、needs_review、failed、completed、cancelled。Publication Status：pending/published；Embedding Status：pending/running/completed/failed。優先重用既有欄位。

needs_review 不可被 Worker 自動 Claim、Scheduler 或 Cloud Tasks 自動派送。暫時性錯誤依預算回 pending，永久性錯誤直接 failed。保留合法取消、Lease Recovery、Source Revoke 行為。

Revalidate：讀取既有 Candidate → 檢查 Source Version/ACL → 套用允許的 Evidence Correction → 建立新 Candidate Revision → 執行既有 Validator。Accepted 則 Resume 下一階段；Needs Review 維持阻擋；Rejected 則 Failed。僅允許結構化 Evidence 定位修正，不允許任意 JSON 編輯。記錄操作人、時間、修正欄位及原 Artifact ID，不覆寫原始輸出，不呼叫 Parser LLM。

Regenerate Stage：適用於截斷、無效 JSON、抽取明顯錯誤或配置不相容。建立新 Attempt，保留歷史。可使用新 Active Release，但需記錄 Release ID、檢查上游相容性、使不相容下游失效、固定新 Attempt 的 Release。普通 Resume 使用原相容 Release Pin，不在執行中任意切換。

## 11. Publication 與 Embedding 獨立恢復

Graph Nodes/Edges/Wiki 寫入及 Publication Completion Record 必須在同一 PostgreSQL Transaction 提交。沿用既有 Publication Identity / Idempotency Key，防止 Commit 後 Worker 中斷造成重複發布。

```json
{"jobId":"job-123","sourceVersion":"v2","status":"published","publishedNodeCount":12,"publishedEdgeCount":24,"publishedAt":"2026-12-11T06:00:00Z"}
```

Resume 若確認已提交 Publication，直接 `resumeMissingEmbeddings(job)`。依 Graph Object ID、Content Fingerprint、Embedding Model、Dimension、Index Status 判斷缺失項目。例：100 筆已完成 75 筆，只補 25 筆，不重跑 Parser/Matcher/Abstractor 或 Publication。維持 2048 維，不做 Dimension Migration。

### Part 2 完成條件

- [ ] Parser、Matcher、Abstractor 具持久化 Artifact 與安全 Checkpoint 重用。
- [ ] Source/上游變更使下游失效；Review Job 不自動 Claim。
- [ ] Revalidate 不呼叫 Parser；Regenerate 保留舊 Attempt。
- [ ] Publication 完成紀錄具原子性；Worker 重啟、重複派送不重複發布。
- [ ] Embedding 可獨立恢復。

# Part 3 — Graph Memory Ingest Inspector

## 12. Frontend Information Architecture

```text
Graph Memory Explorer
├── Graph Explorer
├── Wiki
├── Timeline
├── Documents
└── Ingest Jobs [NEW]
    ├── Job List
    └── Job Detail
        ├── Overview
        ├── Stage Timeline
        └── Stage Inspector
            ├── Validation
            ├── Raw Output
            ├── Normalized JSON
            ├── Token Usage
            └── Metadata
```

保留既有 Explorer，DocumentManager 可提供 Job Detail 入口。

## 13. Job List

顯示 Job ID、Source Name/Thread ID、Source Type、Bot、Status、Current Stage、Attempt、Duration、Error Code、Updated At。支援 Pagination、Bot/Source Type/Status Filter、基本 Source 搜尋。執行中約每 5 秒 Polling，離頁或 Job 結束即停止；不新增 SSE/WebSocket。

示意：

| Source | Bot | Stage | Status | Error |
|---|---|---|---|---|
| architecture.md | Researcher | Parser | Needs Review | SEMANTIC_UNCERTAIN |
| thread-8A1 | Reviewer | Embedding | Running | — |
| api-design.md | Researcher | Parser | Failed | OUTPUT_TRUNCATED |

## 14. Stage Timeline

逐 Stage 顯示 Status、Attempt、開始/結束時間、Duration、Model/Provider、Token Usage、Verdict、Error Code、Checkpoint Reused。點擊 Stage 開啟 Inspector，支援歷史 Attempt Selector。

```text
✓ Source Admission       12 ms
✓ Parser                 42.8 s  (Checkpoint reused)
✓ Subject Matcher         8.2 s
! Relation Abstractor   31.5 s  (SEMANTIC_UNCERTAIN)
○ Wiki Merge            Not started
○ Publication           Not started
○ Embedding             Not started
```

## 15. Stage Output Inspector

| Tab | 內容 |
|---|---|
| Validation | Verdict、Issue Code、Path、Evidence 候選位置 |
| Raw Output | 原始模型輸出，含截斷 JSON，支援 Copy |
| Normalized JSON | 正規化候選結果；解析失敗顯示 unavailable |
| Token Usage | Input、Output、Reasoning、Visible、Total、Max Tokens；未知值標示 Unknown |
| Metadata | Model、Provider、Release、Prompt Hash、Attempt、Finish Reason、Retry |

示例：Attempt 1 OUTPUT_TRUNCATED（length，8192 預算、7200 Reasoning、992 Visible）；Attempt 2 SEMANTIC_UNCERTAIN（quote 出現兩次）。前者提示調整配置後 Regenerate，後者提示選擇 Evidence Span 後 Revalidate。

操作：Copy Raw Output、View Source（需 ACL）、Revalidate（可重新驗證候選）、Resolve Evidence（可處置歧義）、Regenerate Stage（Failed/Needs Review）、Resume Job（合法恢復路徑）、Retry Embedding（已 Publication、未完成索引）。禁止 Force Accept、Skip Validation、Force Publish。

## 16. Runtime API

沿用 Graph API Router、Frontend Client、Authorization Middleware。以下 URL 為建議，依既有前綴調整。

| Method | Endpoint | 功能 |
|---|---|---|
| GET | /graph/ingest/jobs | Job List |
| GET | /graph/ingest/jobs/:jobId | Overview |
| GET | /graph/ingest/jobs/:jobId/stages | Timeline |
| GET | /graph/ingest/jobs/:jobId/stages/:stage/attempts | Attempt List |
| GET | /graph/ingest/artifacts/:artifactId | Detail |
| POST | /graph/ingest/jobs/:jobId/revalidate | Revalidate |
| POST | /graph/ingest/jobs/:jobId/regenerate | Regenerate |
| POST | /graph/ingest/jobs/:jobId/resume | Resume |
| POST | /graph/ingest/jobs/:jobId/retry-embedding | Retry Embedding |

Job List 不回傳完整 Raw Output；Detail 按需載入。優先擴充既有 Retry Endpoint，不重複建 API。

```json
{"artifactId":"artifact-123","expectedSourceVersion":"v2","corrections":[{"path":"narratives[0].evidence","startOffset":420,"endOffset":441}]}
```

Backend 驗證 Offset 與原始 quote 相符，沿用既有 Source Span 座標語義。Write API 使用 Lease、Transaction 或 CAS，防止連續 Retry、並行 Revalidate、Worker 執行時修改、Source 更新後 Resume 舊版本、舊 Attempt 覆寫新結果。衝突回傳明確 Conflict，Frontend 重新讀取。

## 17. 資料安全與生命週期

Artifact 可能含敏感 Session/Document；不能當一般 Log。所有 API 檢查 Source Ownership、Bot Namespace、原始內容讀取權限。能讀 Shared Graph 不等於能讀其他 Bot 原始來源。

| 資料 | 保存策略 |
|---|---|
| 未完成 Job 有效 Checkpoint | 保留，不自動清除 |
| Needs Review Candidate | 保留至處置或取消 |
| Completed Job Raw Output | 預設 30 天 |
| Failed Job Raw Output | 預設 30 天，可恢復必要資料除外 |
| Job Summary / Error Metadata | 既有 Job 政策 |
| Publication Completion Record | 保留至不再需要冪等性與恢復保證 |
| Embedding Vector | 不重複保存 |

`GRAPH_INGEST_ARTIFACT_RETENTION_DAYS=30`。沿用 Maintenance/Reconcile 清理，若無適合入口則提供可重複執行管理腳本，不新增 Service/Scheduler。Source Revoke/刪除立即禁止一般讀取及 Resume，依既有刪除政策清理。禁止保存 API Key、Authorization Header、Secret Credential、DB Password、完整 Provider Request Header、完整 Reasoning Trace。

### Part 3 完成條件

- [ ] Ingest Jobs 分頁支援 Session/Document、Filter、Pagination。
- [ ] Job Detail、Timeline、歷史 Attempt、Raw/Normalized JSON、Validation、Usage、Metadata 可查看。
- [ ] Revalidate、Regenerate、Resume、Retry Embedding 可操作。
- [ ] ACL、Job State、Concurrency 保護有效。

# 19. 建議程式碼修改範圍

主要根目錄 `examples/copilotkit/`；路徑及新增檔名為建議，Codex 須核對最新 main。

| 模組 | Part | 工作 |
|---|---|---|
| server/graph/parser.ts | 1 | Candidate、Evidence Resolution |
| server/llm/config.ts | 1 | Token、Reasoning |
| server/llm/client.ts | 1 | Metadata、Retry |
| server/llm/validation/compiler.ts | 1 | Capture、Size Budget |
| 既有 OpenAI-compatible / Vertex Adapter | 1 | Finish Reason、Usage、Reasoning |
| server/graph/stage-artifact-store.ts | 1–2 | Artifact Contract |
| server/graph/postgres-stage-artifact-store.ts | 1–2 | Persistence |
| server/graph/compiler-v2.ts / compiler.ts | 1–2 | Stage Execution、Checkpoint |
| server/graph/postgres-ingest-queue.ts | 1–2 | Retry、Review |
| 既有 Matcher/Abstractor/Publication/Embedding | 2 | Artifact、Atomic Commit、Resume |
| 既有 Graph API Router | 2–3 | Read/Write API |
| 既有 LLM Management Tasks | 1 | Token/Reasoning UI |
| frontend/memory/MemoryExplorer.tsx | 3 | Ingest Jobs Tab |
| frontend/memory/DocumentManager.tsx | 3 | Job Detail 入口 |
| frontend/memory/IngestJobList.tsx | 3 | Job List |
| frontend/memory/IngestJobDetail.tsx | 3 | Job Detail |
| frontend/memory/StageTimeline.tsx | 3 | Timeline |
| frontend/memory/StageInspector.tsx | 3 | Inspector |
| 既有 Frontend API Client | 3 | API Contract |

Migration：`NNN_graph_ingest_stage_artifacts.sql`、`NNN_graph_ingest_review_resume.sql`。依現有序號新增 additive migration，不重建 Graph Nodes、Edges、Wiki 或 Embedding。

# 20. 測試與驗收

不建立 LLM 抽取品質 Benchmark。使用 Mock Provider 與既有 PostgreSQL Integration Tests，聚焦功能、持久化、恢復、冪等性。

| ID | 情境 | 預期 |
|---|---|---|
| T01 | Parser 正常 | 保存並繼續 Matcher |
| T02 | SEMANTIC_UNCERTAIN | 保存，進入 Review |
| T03 | 重複 Quote | 保存候選，不任意選擇 |
| T04 | Token 耗盡 | 保存不完整輸出，不自動重跑 |
| T05 | 無效 JSON | 保存 Raw Output、報錯 |
| T06 | HTTP 429 | 有限 Retry |
| T07 | HTTP 401 | Failed |
| T08 | 32768 Tokens | 前後端 Registry 驗證通過 |
| T09 | Usage 缺失 | Unknown |
| T10 | Matcher 失敗 | Resume 重用相容 Parser |
| T11 | Source 更新 | 舊 Checkpoint 失效 |
| T12 | Graph Dependency 變更 | Matcher Checkpoint 失效 |
| T13 | Evidence 修正 | Revalidate 不呼叫 Parser |
| T14 | Revalidate 仍不確定 | 維持 Needs Review |
| T15 | Regenerate | 新 Attempt、保留舊輸出 |
| T16 | Publication 後 Worker 中斷 | 不重複發布 |
| T17 | Embedding 部分完成 | 只補缺失向量 |
| T18 | 重複 Cloud Tasks | 不重複完成工作 |
| T19 | 未授權 Artifact | 拒絕 |
| T20 | Source Revoked | 禁止 Resume |
| T21 | 超過 Size Limit | 有界診斷、不發布 |
| T22 | Worker 重啟 | Retry Budget 不重置 |
| T23 | 舊 Job 無 Artifact | 顯示歷史資料不可用 |

四個核心驗收：A Parser Needs Review 可查 Raw/Issues、自動 Retry=0；B Token Exhausted 可查 Finish Reason/Usage/截斷輸出、不以相同配置重跑；C Matcher Failure 恢復時相容 Parser 呼叫=0；D Embedding Failure 只補缺失向量、不重跑 Compiler/Publication。

# 21. 部署與相容性

沿用 Codex 直接部署 GCP 方式，不重新引入舊 CI/CD Recovery。

1. 執行 TypeScript、Python、PostgreSQL、Frontend 相關測試。
2. 暫停或排空 Ingest Worker，確認沒有執行中的 Publication。
3. 執行 additive Migration。
4. 部署新版 Runtime / Worker。
5. 部署新版 Frontend。
6. 恢復 Queue / Scheduler。
7. 透過 LLM Management 調整並 Publish Parser 配置。
8. 執行四個核心驗收場景。

不 Clean Bootstrap、不清空 Graph、不重建 Cloud SQL、不重生成全部 Embedding、不新增 Service Account/Cloud Run Service。舊 Job 顯示 `Stage details unavailable. This job was created before Ingest Inspector was enabled.` 不偽造歷史資料或重新呼叫 LLM 補齊。

更新既有 `CODEX_DEPLOYMENT.md`（依實際路徑），包含 Migration 順序、配置、Worker 暫停/恢復、Smoke Test、新舊版本相容性。

# 22. 排除範圍

不新增 Workflow Engine、Cloud Run Service、獨立 DB、Prometheus/Grafana；不重寫 Parser Prompt、Abstractor Schema、Retrieval；不做自動 Self-repair、無限 Token Retry、自動 Document Chunking、多模型 Judge/Voting、完整 Reasoning Trace、任意 JSON 編輯、Force Accept/Publish、Embedding Dimension Migration。

# 23. Codex 交付要求

依 Part 1 → Part 2 → Part 3 實作，每 Part 完成後執行相關測試及 Regression Check。可在三個 Part 完成後統一部署，不要求分別部署 Production。

建立 `docs/GRAPH_MEMORY_INGEST_RELIABILITY_MVP_REPORT.md`，記錄 Base/Final Commit、各 Part 完成狀態、修改檔案、Migration/Schema、Registry Contract、Retry 實際行為、Checkpoint Compatibility、API、Frontend、測試結果、部署注意事項、未完成項目及已知限制。

# 24. 預期成果

Parser 原始輸出可持久化；Token 上限 65536；Reasoning 由 LLM Management 管理；逐 Stage/Attempt 顯示 Usage/Finish Reason；Error-aware Retry；正式 Needs Review；Evidence Revalidate；相容 Checkpoint 重用；Embedding 獨立 Resume；Explorer 可觀測與處置完整 Ingest Pipeline；既有 GCP 基礎設施不變。

# 25. Codex 執行指令

請先盤點最新 main，確認本計畫的建議檔案、型別與 API 是否可重用或需調整。以既有程式碼慣例為準，不為符合建議名稱建立重複模組。依序完成三個 Part，逐項滿足完成條件與測試。維持既有 Graph 驗證、ACL、Job Lease、Publication 正確性及 2048 維 Embedding。禁止 Force Accept、Skip Validation、Force Publish、保存 Credential 或完整 Reasoning Trace。不執行 Clean Bootstrap 或清除既有 Graph。完成後提交實作報告並更新部署文件。

## 工程預設與限制

65536 Token 上限、1 MiB Candidate Budget、三次應用層呼叫預算、30 天保存期限及 5 秒 Polling 是計畫選定的 MVP 工程預設，非實測最佳值。Provider 支援、實際檔案路徑、資料庫限制與最新 main 相容性由 Codex 實作前核對。本文件將前次互動 UI 示意轉成靜態表格及文字流程，未變更核心方案。尚未修改 Repository、執行 Migration 或部署 GCP。
