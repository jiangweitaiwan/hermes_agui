# Graph Memory Document Ingest MVP — 實作報告

日期：2026-12-07（Asia/Taipei）

## 版本與範圍

- Base commit：`7661c5877fd24d5c47711d1445220a813803a85c`。
- 開始時工作目錄乾淨；已 fetch 並確認遠端 `main` 與 base 相同。
- Implementation commit：`398cc491ade060b65fd14b4552a6d8a5dc35840c`。
- 實作 TXT / Markdown 的 Runtime API 與前端管理；沿用既有來源、版本、provenance、queue、compiler、retriever、worker、Cloud Tasks 與 reconciliation。
- 未建立新的知識庫、資料表、queue、worker、GCP 資源或設定項；未操作 Production。

## 功能與 API contract

Graph Memory 頁面增加 Graph Explorer / Documents 切換。保留 Bot 選擇、Private / Shared 範圍及原有 Explorer 功能。Documents 可上傳、更新、查看狀態、重試失敗 job、確認後撤銷；其他 Bot 所有的共享文件只顯示資料。

所有 API 沿用管理登入、same-origin、Bot ownership 與 Runtime 產生的 namespace。回應使用 `Cache-Control: no-store`。

| Method | Endpoint | Contract |
| --- | --- | --- |
| POST | `/api/graph/:botId/documents` | JSON `{title,mime,content,visibility,idempotencyKey,sourceId?}`；202 `{jobId,sourceId,version,visibility,status:"accepted"}` |
| GET | `/api/graph/:botId/documents` | `scope=all\|bot_private\|project_shared`、`limit=1..100`（預設 50）、`after`；回傳 `{documents,nextCursor?}` |
| DELETE | `/api/graph/:botId/documents/:sourceId?visibility=...` | 200 `{status:"revoked"}` |
| GET | `/api/graph/:botId/jobs` | 沿用既有唯讀 Jobs API |
| POST | `/api/graph/:botId/jobs/:jobId/retry` | JSON `{visibility}`；202 `{jobId,status:"pending"}` |

文件清單只查最新 active Document version，包含 title、sourceId、version、visibility、ownerBotId、jobId、status、canManage；不下載或回傳文件全文，不列 Session sources。分頁是以 `visibility:sourceId` 為游標的有界查詢。

輸入限制：UTF-8、非空白、無 NUL / 孤立 surrogate、內容最多 1 MiB、title 最多 512 bytes、副檔名 `.txt/.md/.markdown`、MIME `text/plain/text/markdown`。JSON body 上限為 `6 × 1 MiB + 8192 bytes`，涵蓋 JSON escaping overhead，並在串流讀取時限制。

錯誤採 400（格式／文件類型）、401（未登入）、403（Origin）、404（Bot／source／job 權限）、409（idempotency、撤銷、immutable session、不可重試）、413（大小）、415（非 JSON）、503（停用／暫不可用）。不回傳內部 stack trace 或連線資訊。

## 實際 ingestion 與一致性

1. Runtime authenticate → owned Bot → 驗證 active 與 principal/project → 產生 namespace。
2. API 驗證輸入，直接呼叫既有 `queue.enqueue()`；不開 CLI subprocess、不等待模型編譯。
3. PostgreSQL 模式先寫既有 immutable source object，再在 namespace transaction 內寫 source/version/owner、job、idempotency key。
4. Managed mode 沿用 enqueue 時的 active LLM release pin；既有 deployment admission trigger 決定是否允許新增 job。
5. 既有 `schedule_graph_job` trigger 建立 durable `task_deliveries`。文件 API 不依賴 Host completion 的即時 dispatch，交由既有 reconciliation 派送；首次處理可能等待既有 Scheduler 週期。
6. 既有 Graph Worker claim/lease → compiler → provenance validation → 原子 publication/job completion → 既有 lexical/embedding indexing。
7. Local mode 沿用 MemoryEvolution timer。前端在 pending/running 時每 2 秒查 Documents / Jobs，最多 60 次；停止後可手動重新整理。切換 Bot、scope、tab 或登出會 abort 舊請求及 polling。
8. Retry 沿用 queue 的 failed/cancelled 條件；來源須仍有效。HTTP retry 額外在同一交易內檢查文件 ownership 及既有 deployment consumer fence，保留原 release pin。
9. Revoke 沿用 source withdrawal 與 job cancellation。namespace transaction / claim token 阻止執行中的 job 重新發布撤銷來源；歷史物件依既有生命週期保留。

### Private / Shared ownership

文件 idempotency key 以 Bot ID 區隔，內容去重也限制在文件作者範圍。兩個 Bot 上傳相同 title/content/key 的 Shared 文件會有不同 source，不會轉移管理權。Shared 的 canManage 及 API 更新／撤銷／重試檢查全部版本作者；歷史上跨作者的來源採拒絕管理。

HTTP 更新／撤銷／重試的檢查與實際修改位於同一 namespace transaction。PostgreSQL 沿用 publication authorization 的 registry lock。既有具管理權的 CLI 跨作者維護流程仍可使用；`IngestStore` 的基本 enqueue contract 未重構。

### 更新與 retrieval 的實際語意

更新保留 source ID，內容變更產生新 version；重複內容沿用既有去重語意。舊版衍生知識不會自動全部刪除。直接測試兩版「FeatureHub 部署 v1 / v2」：history 保留兩版，明確日期下 current view 選 v2；這不代表所有無日期或模糊事實都能自動覆蓋。UI 已說明此限制。需要停止整份來源時應 revoke。

直接檢查 retrieval hits 與組裝後 Context，確認 A Private 不被 B、不同 project 或不同 principal 檢索；Shared 可由同專案 B 檢索；撤銷後來源不再回傳。

既有 compiler / Storyteller 將文件內容放在 untrusted data envelope；Host 的 `agent/runtime_reference.py` 將資料加入目前 user request 的 untrusted reference block，不改寫持久 system prompt、identity 或工具權限。本次未更改核心安全邊界與演算法。

## 驗證結果

以下皆為實際執行結果；未執行的雲端測試不列為 PASS。

| 驗證 | 結果 |
| --- | --- |
| Backend / SQLite / PostgreSQL 回歸 | PASS：11 files、82 tests；`--maxWorkers=2 --testTimeout=30000` |
| 文件 API、輸入、ownership、maintenance、版本、撤銷 | PASS：`document-api.test.ts` 4 tests；含兩個 backend、歷史多作者來源拒絕接管 |
| V2 publication、衝突版本、Private/Shared 直接 retrieval | PASS：`document-retrieval.test.ts` 2 tests，SQLite / PostgreSQL |
| Durable delivery failure/reconciliation、release pin、restart/retry、worker publication | PASS：`document-delivery.test.ts`；既有 PG source / V2 / V3 suites 亦通過 |
| Frontend 文件操作與既有 Explorer / Session ingestion | PASS：4 個 Playwright tests，包含 3 個 real application tests 與 1 個獨立 static fixture 的 mocked UI test |
| Python Runtime memory / native Context | PASS：canonical `scripts/run_tests.sh tests/hermes_agui/test_runtime_memory.py`，7 tests |
| Typecheck / build | PASS：`tsc --noEmit` 與 `npm run build`；既有 large chunk warning |
| `python scripts/check` | health PASS（0 blocking / advisory）；完整 17 checks 僅 no-tmp 失敗，六處皆在未修改的既有 host-config / artifacts |

新增 API tests 另在 base commit worktree 實跑：3 tests 因舊 API 回 405 而失敗、1 PG test 未設定 DB 而 skip，確認新功能在 base 不存在。

後端重現命令（於 `examples/copilotkit/`、設定隔離測試 DB 後）：

```sh
npm test -- --maxWorkers=2 --testTimeout=30000 tests/document-api.test.ts tests/document-retrieval.test.ts tests/document-delivery.test.ts tests/wiki-postgres-sources.test.ts tests/graph-v2-postgres.test.ts tests/graph-v3-postgres.test.ts tests/wiki-ingest.test.ts tests/wiki-evolution.test.ts tests/wiki-evolution-runtime.test.ts tests/wiki-evolution-lifecycle.test.ts tests/graph-browser.test.ts
```

DB 由 `HERMES_AGUI_TEST_RUNTIME_DATABASE_URL` 指定；先以既有 `server/storage/migrate-cli.ts` 準備 disposable database。真實 UI 測試使用 `GRAPH_MEMORY_TEST=1`、可用的 AG-UI 測試 Python 與 headless Chromium，執行 `documents.spec.ts` 及 `memory-explorer.spec.ts` 的三個 real application tests。mocked UI test 在 static fixture 模式另跑。早期併行驗證曾因既有 5 秒 test timeout 失敗，最終以明確 30 秒上限重跑 82 tests 全數通過。

測試使用本機隔離 PostgreSQL 17.7，套用既有 001–016 migrations。PostgreSQL queue / SQL / worker 為實際程式；物件儲存使用既有 FilesystemGraphObjects，模型使用可重現 fixture，Cloud Tasks 外部網路使用 fixture transport。獨立 worker process、lease takeover、publication rollback 與新 application 恢復由既有 PostgreSQL suites 覆蓋。

未執行真實 GCS / Cloud Tasks IAM / Vertex / Production end-to-end。另嘗試既有 `vitest.llm-control.config.ts` 完整 acceptance gate，在初始化 child process 階段失敗，16 tests 未執行，不能標為 PASS；其 `openControl()` 預設要求已有 release，測試卻期待首次自動初始化。本功能另以隔離 PostgreSQL 測試文件 release pin 與 worker 路徑。

### Frontend 截圖

桌面：

![Documents desktop](assets/document-ingest/documents.png)

行動版（表格可橫向捲動）：

![Documents mobile](assets/document-ingest/documents-mobile.png)

## 修改檔案

- `examples/copilotkit/server/graph/document-api.ts`：文件 API、server-owned namespace、驗證與安全錯誤。
- `examples/copilotkit/server/graph/document-list.ts`：SQLite / PostgreSQL 有界 metadata 清單與 canManage。
- `examples/copilotkit/server/graph/api.ts`：將文件路由接到既有 Graph HTTP surface。
- `examples/copilotkit/server/graph/ingest-queue.ts`：本機文件 key / 去重與原子管理檢查。
- `examples/copilotkit/server/graph/postgres-ingest-queue.ts`：durable 文件 key、retry guard / maintenance fence。
- `examples/copilotkit/server/graph/postgres-source-store.ts`：Shared 作者去重、交易內管理檢查。
- `examples/copilotkit/server/http-body.ts`：可選的嚴格 UTF-8 decoding。
- `examples/copilotkit/frontend/memory/MemoryExplorer.tsx`：Documents 分頁及 refresh 接線。
- `examples/copilotkit/frontend/memory/DocumentManager.tsx`、`.css`：上傳、管理、狀態、bounded polling 與行動版表格。
- `examples/copilotkit/tests/document-api.test.ts`、`document-retrieval.test.ts`、`document-delivery.test.ts`：API / ACL / 實際 PostgreSQL / compiler / retrieval / recovery。
- `examples/copilotkit/tests/browser/documents.spec.ts`：真實 API 的文件操作瀏覽器驗證。
- `examples/copilotkit/tests/browser/memory-explorer.spec.ts`：修正既有測試過時的 graph label assertion（畫面已使用 links），並補齊 mocked Facts API 的現有 contract。
- `examples/copilotkit/tests/fixtures/graph-browser-server.ts`：fixture compiler 可處理上傳文件，提供可恢復的失敗情境。
- `docs/assets/document-ingest/*.png`、本報告。

## 部署與限制

1. 使用既有流程建置 Runtime / frontend 及 Worker image。以原有部署機制維持相容的 managed LLM release / prompts。
2. 沿用既有 managed Bot registry、authentication、Graph provider/evolution 與 namespace 授權設定；未啟用 Graph Memory 時 API 回 503。
3. 不需要新增 migration、IAM role、Secret、bucket、queue 或 Cloud Run service；既有 migrations / grants 仍須完整套用，retry 使用既有 `acquire_graph_delivery()`。
4. 確認既有 Scheduler reconciliation 持續運作，以及 Runtime / Worker 使用既有同一資料庫與物件儲存。
5. 非 Production 環境先 smoke test：登入 → 選 Bot → Private / Shared 上傳 → 等待 job completed → 檢查直接 retrieval → 更新 → revoke → 確認 retrieval 不含來源；再依原部署程序發布。

限制：僅單一 TXT/Markdown、1 MiB；無 PDF/URL/批次匯入。Completed 表示編譯發布完成，向量索引可能仍在處理。來源撤銷不等於立即物理清除歷史物件。混合作者的歷史來源須由既有管理流程處理或重新匯入。MVP 的文件首次 Cloud dispatch 等待既有 reconciliation；本次沒有變更 Scheduler 或 CI/CD 架構。
