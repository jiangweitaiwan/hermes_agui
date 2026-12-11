# Graph Memory Ingest Reliability & Inspector MVP 實作報告

## 版本與交付

- Base Commit：`fdc0396f1872bd43df7c55d8662ca70758db66c8`（同步後的 `origin/main`）。
- Final Implementation Commit：`3dd58593fbe586175e0f4d76f229591f1efa5e0e`。
- 交付分支：`main`；本報告為上述實作的後續文件提交。
- 範圍：依 `GRAPH_MEMORY_INGEST_RELIABILITY_MVP_PLAN.md` 完成三個 Part，重用 Compiler、Queue、Lease、Release、Graph Publication 及現有索引。
- 沒有執行正式部署、正式資料庫 Migration、Cloud SQL 清理或向真實 LLM 發送測試資料。Migration 僅在臨時 PostgreSQL 16 + pgvector 測試資料庫執行。

## 完成狀態

| Part | 狀態 | 實作 |
|---|---|---|
| 1 Parser Reliability | 完成 | 驗證前保存 Raw Candidate、部分正規化輸出與 Issues；65536 上限；Reasoning 配置；Finish Reason／Usage；錯誤分類與持久化呼叫預算 |
| 2 Checkpoint / Resume | 完成 | Parser／Matcher／Abstractor 持久化與相容重用；正式 Review；Evidence Revalidate；Regenerate；原子 Publication Record；Embedding 獨立恢復 |
| 3 Inspector | 完成 | Ingest Jobs、Filter／Pagination、Detail／Timeline／歷史 Attempt、按需 Output Inspector、處置 API、ACL／Lease／Conflict 保護 |

## 儲存與 Migration

新增 `020_graph_ingest_reliability.sql`，沿用 `hermes_agui_runtime` 與既有 Pool：

- `graph_ingest_stage_artifacts`：UUID PK、Job FK、Stage、Attempt、Status、Identity、`raw_output TEXT`、`data JSONB`、Created At。唯一鍵 `(job_id,stage,attempt)`，另有 Job/Stage、Created At 索引。
- `data` 保存 Source Version/Hash、上游 Artifact IDs、Normalized Candidate、獨立 Accepted Checkpoint、Validation、Provider Metadata、Release、Prompt/Task Config Hash、Schema/Validator Version、時間與操作稽核。這與既有 Graph 的 JSONB data 慣例一致。
- `graph_ingest_call_budgets`：每個 Job／Stage Identity 的應用層呼叫計數，最多三次；不因 Worker／Store 物件重建而清零。
- `graph_jobs` 增加 `publication`、`embedding_status`，並允許 `needs_review`。
- Publication 的 Graph／Wiki／Job Completion／Accepted Publication Artifact 在同一既有 PostgreSQL Transaction 完成。失敗的 Publication 另留診斷 Attempt。
- Release Pin Trigger 僅為明確的 Regenerate 開放窄路徑：有效私有 Lease、未 Publication、合法終止狀態、相同 Scope、且目標為 Active Release。一般更新仍不可修改 Pin。
- Embedding Identity Fence 也涵蓋 Review Jobs；沒有變更 2048 維或重建 Vector Tables。
- `deploy/gcp/database-grants.sql` 已加入兩個新表的 Runtime 權限。

Production 使用 PostgreSQL；SQLite adapter 支援本機與行為回歸。Artifact Raw Output 不使用本地檔案作為正式持久化。

## Generation／Registry Contract

TypeScript 共用 `MAX_OUTPUT_TOKENS=65536`、`CANDIDATE_BYTES=1048576`；Python Registry 與部署 JSON Schema 同步上限。Frontend 的 Max Output Tokens 使用相同 TypeScript 常數。Legacy Chat 的上限同步，但 V1 的既有 backoff 契約保留。

Reasoning 是可選且互斥的 `effort` 或 `maxTokens`；沒有設定代表 Provider Default。共享預算不得大於或等於生成預算。OpenRouter 使用 `reasoning`、`exclude:true` 與既有 required-parameters 路徑；Vertex Gemini 2.5 映射自訂 Thinking Budget。Unsupported Mapping、不能關閉的 Pro Thinking、Native Agent Override 等會明確拒絕，不假裝生效。沒有改寫已發布 Release，也沒有保存 Reasoning Trace。

Provider Adapter 在 JSON Parse／Schema Validation 前 await 保存輸出。Metadata 包含 Provider、Model、可取得的 Request ID、原生／正規化 Finish Reason、Usage、Requested Max Tokens 與 Duration。OpenAI-compatible 的 Output 包含 Reasoning，Visible 只在兩者均已知時相減；Vertex 的 Visible/Thoughts 分開正規化，避免重複計算。缺失 Token 數維持 Unknown。

只有可靠的 `length`／`MAX_TOKENS` 證據會產生 `OUTPUT_TRUNCATED`。無效 JSON 為 `OUTPUT_INVALID`。Candidate 以 UTF-8 bytes 計量，超過 1 MiB 保存有界片段及已知大小／截斷資訊，不建立 Accepted Checkpoint。Provider Envelope 另設 8 MiB 界線；Envelope 超限只保存安全的有界診斷，不保存完整 Envelope 或隱藏 Thoughts。

## Retry 實際行為

- Registry 的 429／5xx 與明確網路錯誤採有限 backoff；主路由、fallback 及 Worker 重啟共用最多三次 Stage Identity 呼叫預算。
- Provider Retry 用完後不再疊加 Job Retry。401／403、Schema／JSON Invalid、Truncation、Size Limit、Review 與未知錯誤直接終止或進入 Review。
- 已辨識的暫時 PostgreSQL／基礎設施錯誤，以及正常 Worker Shutdown，可在既有 Job Attempt 限制內回到 pending；Deadline 不會開啟相同配置的無限重跑。
- Review 不會被 Claim、Cloud Tasks Reconcile 或 Scheduler 當作 pending。明確投遞的 Review Job 會被 Worker 確認為終止狀態。
- Inspector 使用私有 Lease，但保留 failed／needs_review／cancelled 狀態；操作中斷或 Lease 過期也不會讓 Review 自動流入 Compiler。

## Checkpoint 與操作

`source_admission` 保存已通過既有 Admission 的來源 Hash Checkpoint；Admission Classification／Reference Time 參與 Identity，不重寫 Admission 流程。Parser／Matcher／Abstractor 保存已驗證 Domain Result。Wiki Merge 會保留 Artifact，但恢復時重新讀取當前 Wiki 並驗證 Merge，不盲目重用舊 Revision。

Identity 涵蓋 Namespace、Source Version/Hash、輸入、上游 Artifact IDs、實際 Stage Prompt Hash、Schema／Validator Version 與該 Stage 的模型／Provider／Fallback 設定。Matcher 另納入現有 Subjects 和 Wiki Revisions；無法確認相容時保守重跑。來源更新在執行前與 Publication 前檢查，Publication Transaction 也拒絕較新的 Source Version。

- **Resume**：使用原 Pin，只重用相容且 accepted 的 Checkpoint；不允許帶著未處置 Review 或已 Publication 的 Job 重生成上游。
- **Revalidate**：只允許結構化 Evidence Path／UTF-16 Offset 修正；必須與原 quote 相符，仍執行既有 Span／Domain Validator。建立新 Candidate Attempt，保留原 Raw Output，記錄 Actor、時間、原 Artifact ID 與修正。不呼叫 Parser LLM。歧義未解決則繼續 needs_review。
- **Repeated Quote**：保存候選位置；未決的部分正規化 Candidate 使用 `position=-1`，不得成為 Accepted Checkpoint，沒有任意取第一個位置。
- **Regenerate**：保留歷史，Supersede 目標與下游，建立新 Attempt／呼叫預算 Identity。Managed Job 固定到新 Active Release；原 Attempts 保留舊 Release ID。
- **Embedding**：已 Publication 的 Job 直接進入索引恢復，檢查 Model、Dimension、Content Hash 與 Index Status，只補缺失／過期 Fingerprint。獨立 Lease 與 Artifact，不重跑 Compiler／Publication。Namespace Worker 與 Cloud Tasks 都接入此路徑。

## Runtime API 與 Frontend

沿用 `/api/graph/:bot`、既有管理登入及 Origin 檢查：

| Method | 相對 Endpoint | 功能 |
|---|---|---|
| GET | `/ingest/jobs` | Bot／Visibility、Status、Session/Document、Source/Thread 搜尋與 Pagination |
| GET | `/ingest/jobs/:jobId` | Overview、Stage Summary |
| GET | `/ingest/jobs/:jobId/stages` | Timeline |
| GET | `/ingest/jobs/:jobId/stages/:stage/attempts` | 歷史 Attempts |
| GET | `/ingest/jobs/:jobId/artifacts/:artifactId` | 按需 Raw／Normalized／Validation／Metadata，不回傳內部 Checkpoint 副本 |
| GET | `/ingest/jobs/:jobId/source` | 受 ACL 保護的來源 |
| POST | `/ingest/jobs/:jobId/revalidate` | 重新驗證 Evidence Candidate |
| POST | `/ingest/jobs/:jobId/regenerate` | 重生成 Stage |
| POST | `/ingest/jobs/:jobId/resume` | 合法恢復 |
| POST | `/ingest/jobs/:jobId/retry-embedding` | 獨立索引恢復 |

Job List 不回傳 Raw Output。所有 Detail／Write 都檢查 Source Bot Ownership；Shared Graph 閱讀權不會授予其他 Bot 的 Raw Source。Session 另要求原始 Session Access。Source Revoked、Version Changed、舊 Artifact、運行中或並行操作會拒絕；Conflict 回傳 409。API 不接受任意 JSON、Force Accept、Skip Validation 或 Force Publish。

Explorer 新增 Ingest Jobs；沿用外層 Bot 篩選。Timeline 顯示時間、Attempt、Model/Provider、Usage、Verdict、Error、Checkpoint Reused。Inspector 有 Validation、Raw Output/Copy、Normalized JSON、Token Usage、Metadata；可選 Evidence Span 再 Revalidate。執行中約五秒輪詢，離頁取消，終止後停止；Embedding 狀態獨立納入輪詢。舊 Job 無 Artifact 時顯示計畫指定的 unavailable 提示，不呼叫 LLM 補造歷史。

## 保留政策

`GRAPH_INGEST_ARTIFACT_RETENTION_DAYS` 預設 30 天。`scripts/prune-ingest-artifacts.ts` 是可重複執行的既有 Runtime Database 管理腳本，沒有新 Service／Scheduler。只清除過期 Completed Raw Output 與不作 Checkpoint 的 Failed/Rejected/Superseded Terminal Raw Output；保留活躍／Review Candidate、Failed Job 的有效 Accepted Checkpoint、Publication 記錄與呼叫計數。Source Revoke 立即阻止一般讀取與恢復。

## 驗證結果

| 驗證 | 最終結果 |
|---|---|
| 全套 CopilotKit Vitest（含跨 Python Contract） | 54 個檔案通過；320 tests passed，49 skipped（Live／未設定外部 Integration Resource） |
| 真實 PostgreSQL／Inspector／Worker 最後回歸 | 41 tests passed；另一次乾淨資料庫六檔整合回歸 40 tests passed |
| Python Registry（`scripts/run_tests.sh`） | 10 tests passed |
| TypeScript + Vite Production Build（`npm run build`） | 通過；既有大型 Bundle 提示保留 |
| Headless Chromium Inspector E2E | 1 passed；含 Usage、截斷 Raw、Evidence Revalidate、Checkpoint Reused、歷史 Attempt、Source、Mobile View、Legacy unavailable |
| Migration | 臨時 PG 16 + pgvector 正常執行 001–020；Managed Pin Test 另建獨立測試 DB 驗證 Trigger 與新 Active Release |
| `git diff --check` | 通過 |
| Staged Code Health | 0 blocking、0 advisory |
| 全部 `scripts/check` | 16/17 通過；唯一失敗為 Base 已存在的 no-tmp（見下） |

全量靜態檢查的既有問題在 `host-config.yaml`、`artifacts/graph-memory-v2-part-1/verification/baseline-no-tmp.txt`、`artifacts/graph-memory-v2-part-1/verification/check.txt` 共六處暫存路徑字串。三檔與 Base 完全相同；沒有繞過、放寬或改寫檢查規則。

全套回歸後另外補上 Vertex Pro 自訂零 Thinking Budget 的拒絕邊界；相關 TypeScript 23 項補測及 Python 10 項均通過，正式建置再次通過。

四個核心驗收均通過：A Review 的 Raw/Issues 可查且自動 Retry=0；B Truncation 的 Raw/Finish/Usage 可查且同配置不自動重跑；C Matcher 恢復時 Parser 新呼叫=0；D 已完成向量不重算、過期 Fingerprint 只補一筆，Parser／Publication 不重跑。另驗證持久化三次預算、Store 重建、舊 Lease、Source 更新／Revoke、並行操作、跨 Bot ACL、Revalidate 仍不確定、Publication Failure 與重複投遞。

## 已知限制與部署注意事項

- 沒有做 Production／真實 Provider／Cloud Run Smoke；依本次指示不部署。真實模型參數支援仍以 Provider 回應為準，不支援時明確失敗。
- Reasoning Mapping 採 MVP 支援面；Vertex Effort 目前拒絕並提示改用 Custom Budget，Native Agent 保留 Provider Default。
- Evidence Revalidate 聚焦 Parser 的定位修正；Matcher／Abstractor 的語義疑慮使用 Regenerate，不提供人工改 JSON 或強制接受。
- Embedding 沿用最多 32 筆的批次；Inspector recovery pass 限 25 秒，超過一批由後續 Reconcile／手動 Retry 繼續。Edge Fingerprint Scan 沿用 4096 筆的有界預算，超出時明確失敗，沒有新增分片系統。
- V1 保留原本編譯與 backoff，完整 Parser／Matcher／Abstractor Checkpoint 僅適用 V2。
- 沒有歷史 Raw Backfill、抽取品質 Benchmark、任意 JSON 編輯、完整 Reasoning Trace、Dimension Migration 或新的基礎設施。
- 未完成的正式部署工作不在本次範圍。未來需先排空 Worker，執行 020 與 Grants，再同步發布 Runtime／Worker／Frontend，最後透過 LLM Management Publish 配置並恢復投遞。詳細步驟已更新根目錄 `CODEX_DEPLOYMENT.md`。

## 修改檔案

以下為 Final Implementation Commit 相對 Base 的完整清單；本報告另以文件提交交付。

```text
CODEX_DEPLOYMENT.md
deploy/gcp/database-grants.sql
deploy/gcp/llm-registry.schema.json
examples/copilotkit/frontend/LLMManagement.tsx
examples/copilotkit/frontend/api/ingest.ts
examples/copilotkit/frontend/memory/IngestJobDetail.tsx
examples/copilotkit/frontend/memory/IngestJobList.tsx
examples/copilotkit/frontend/memory/MemoryDashboard.tsx
examples/copilotkit/frontend/memory/MemoryExplorer.tsx
examples/copilotkit/frontend/memory/StageInspector.tsx
examples/copilotkit/frontend/memory/StageTimeline.tsx
examples/copilotkit/playwright.ingest-inspector.config.ts
examples/copilotkit/scripts/prune-ingest-artifacts.ts
examples/copilotkit/server/graph/api.ts
examples/copilotkit/server/graph/artifact-maintenance.ts
examples/copilotkit/server/graph/browser-types.ts
examples/copilotkit/server/graph/browser.ts
examples/copilotkit/server/graph/compiler-v2.ts
examples/copilotkit/server/graph/compiler.ts
examples/copilotkit/server/graph/edge-embedding.ts
examples/copilotkit/server/graph/evolution.ts
examples/copilotkit/server/graph/ingest-actions.ts
examples/copilotkit/server/graph/ingest-api.ts
examples/copilotkit/server/graph/ingest-inspector-store.ts
examples/copilotkit/server/graph/ingest-queue.ts
examples/copilotkit/server/graph/ingest-store.ts
examples/copilotkit/server/graph/parser.ts
examples/copilotkit/server/graph/postgres-ingest-queue.ts
examples/copilotkit/server/graph/postgres-source-store.ts
examples/copilotkit/server/graph/postgres-stage-artifact-store.ts
examples/copilotkit/server/graph/publication-artifact.ts
examples/copilotkit/server/graph/sqlite-stage-artifact-store.ts
examples/copilotkit/server/graph/stage-artifact-store.ts
examples/copilotkit/server/graph/stage-runtime.ts
examples/copilotkit/server/graph/tasks.ts
examples/copilotkit/server/llm/client.ts
examples/copilotkit/server/llm/config.ts
examples/copilotkit/server/llm/generation-limits.ts
examples/copilotkit/server/llm/generation.ts
examples/copilotkit/server/llm/provider-endpoints.ts
examples/copilotkit/server/llm/providers/http.ts
examples/copilotkit/server/llm/providers/openai-compatible.ts
examples/copilotkit/server/llm/providers/vertex.ts
examples/copilotkit/server/llm/reasoning.ts
examples/copilotkit/server/llm/validation/compiler.ts
examples/copilotkit/server/llm/validation/persistence.ts
examples/copilotkit/server/llm/validation/pipeline.ts
examples/copilotkit/server/storage/migrations/020_graph_ingest_reliability.sql
examples/copilotkit/server/worker-http.ts
examples/copilotkit/tests/browser/ingest-inspector.spec.ts
examples/copilotkit/tests/cloud-worker.test.ts
examples/copilotkit/tests/fixtures/graph-v2-browser-server.ts
examples/copilotkit/tests/graph-ingest-reliability.test.ts
examples/copilotkit/tests/graph-v2-postgres.test.ts
examples/copilotkit/tests/graph-v2.test.ts
examples/copilotkit/tests/ingest-inspector-api.test.ts
examples/copilotkit/tests/llm-review-contract.test.ts
examples/copilotkit/tests/llm-validation-persistence.test.ts
hermes_agui/core/llm_registry.py
tests/hermes_agui/test_llm_registry.py
```
