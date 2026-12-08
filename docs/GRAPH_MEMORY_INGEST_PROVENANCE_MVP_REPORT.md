# Graph Memory MVP：Phase 1–5 實作報告

日期：2026-12-08（Asia/Taipei）。基準：`195170616de3bc63a913561779c56b3a1b96f98c`。
分支：`codex/graph-memory-phase1-2`；工作目錄：`/workspace/work/hermes-memory-mvp`。
以下第 1–6 節保留 Phase 1–2 的階段記錄；本輪接續的 Phase 3–5 結果見第 7 節。兩輪均未部署或 push。

## 1. 實作範圍與檔案

下列路徑除另註外皆相對 `examples/copilotkit/`：

| 檔案 | 變更 |
| --- | --- |
| server/graph/session-ingestor.ts | 移除 assistant 40 字元門檻與知識關鍵字白名單；細分 empty、sensitive、unauthorized metrics |
| server/graph/document-api.ts | Upload／Update 的 title、content 使用既有 sensitive 檢查，拒絕後不寫 Raw Source |
| server/llm/prompts/registry.ts | 明示偏好、簡短決策、上下文支持的確認／否定與合法空抽取；排除寒暄、致謝、猜測 |
| server/graph/compiler-v2.ts | 已通過 schema／evidence／domain 驗證的完整空結果短路 |
| server/graph/relation-abstractor.ts | 無 Narrative 時略過 relations LLM，仍允許 attribute-only Wiki |
| server/graph/compiler.ts | 經原子 publish 完成後記錄 completed_no_knowledge |
| server/graph/ingest-queue.ts、postgres-ingest-queue.ts | 既有去重命中記錄 skipped_duplicate；不輸出來源文字 |
| server/graph/task-dispatch.ts（新增） | 共用小型 enqueue／retry wrapper；commit 後檢查 eligibility 並等待派送 |
| server/bootstrap.ts | 以 helper 取代原 Session enqueue wrapper；保留所有 store 參數 |
| tests/graph-admission-mvp.test.ts（新增） | 短回覆、空結果、失敗不可偽裝成空結果、attribute-only 短路 |
| tests/graph-task-dispatch.test.ts（新增） | commit 順序、documentOnly、Retry、失敗與不合資格 Job |
| tests/document-api.test.ts | 敏感文件及可選 PostgreSQL API／outbox 整合測試 |
| tests/cloud-tasks.test.ts | 既有 PostgreSQL transport failure 測試改由 reconcile 補派 |
| tests/wiki-evolution.test.ts | 寒暄不再被 admission 拒絕，留給 Parser 決定 |
| repository tests/fixtures/llm-control-golden.json | 依新 protected prompt 重建 release snapshot 與 hashes |
| repository docs/GRAPH_MEMORY_INGEST_PROVENANCE_MVP_PLAN.md | 記錄 Phase 1–2 狀態 |
| repository deploy/gcp/README.md | 更新既有部署文件，沒有建立重複 CODEX_DEPLOYMENT.md |

## 2. Admission 與 Parser

前：非空 user + assistant 至少 40 字元 + 知識關鍵字 + sensitive 檢查。
後：user／assistant 皆有有效內容且通過 sensitive 檢查即可交由 Parser；不建立新的價值分類器。
既有 Completion schema 大小上限、observer 的完成／error／resume／replay 與訊息大小檢查、Bot／Namespace 授權、
Run idempotency、deployment epoch／admission fence 保留。敏感 REGEX 沒有放寬，疑似 credential 繼續保守拒絕。
Document 的 UTF-8、MIME、extension、1 MiB、ownership／shared scope 限制保留。

Parser schema 原本即接受三個空陣列，因此沒有變更 schema。空結果必須先完整通過 parseSource 驗證，
再回傳空 GraphPublication；不讀取候選 Subject、不呼叫 Matcher／Abstractor、不產生 Wiki／Subject／Event／Edge。
Worker 仍走 validatePersistence 與原本 queue.publish，沿用 claim、lease、取消檢查及原子完成狀態。
沒有新增 Job state；schema、span、domain、provider failure 不被轉成成功空結果。
無 Narrative 的 attribute-only 輸入略過 relation LLM，保留正常屬性／Wiki publication；不新增 LLM 階段。
空 publication 沒有任何待 embedding 的新頁面／Edge；既有 timer 的 namespace indexing 補償不取消。

accepted／skipped_empty／skipped_sensitive／skipped_unauthorized 可由 SessionIngestor metrics 區分，
skipped_duplicate 與 completed_no_knowledge 使用既有 console structured logging。accepted 是 enqueue 嘗試計數，
不是唯一新增 Job 數；重複判定仍由 store 負責。新增 log 只含 outcome、Job ID，不含文字或 error.message。

## 3. Document 即時派送

追蹤結果：原 bootstrap 已包裝 queue.enqueue 服務 Session completion，所以原本雲端 Document Upload
也會經過這個 wrapper；問題在於 wrapper 丟掉第四個 documentOnly 參數，且沒有處理 Retry。
這次修復參數轉送，確保文件專用 owner／maintenance 檢查在 production 仍會執行。

現在的路徑：

1. HTTP API 完成 authentication、Bot ownership、格式與敏感檢查。
2. enqueue 原方法持久化 Source/version、Job、idempotency key；008 trigger 建立 durable delivery。
3. store transaction resolve（已 commit）後，helper 查 pending、available、有效來源、delivery row 與 consumer fence。
4. 合資格才等待既有 CloudTasksDelivery.enqueue；沿用 deployment epoch、OIDC、queue 與 Worker payload。
5. 派送失敗記錄 Job ID 後保留 accepted，Scheduler 依 outbox 補派；不使用 background Promise。

Update 使用既有 sourceId + 新 idempotencyKey 的 Upload 路徑。Retry 先成功完成 owner／fence／可重試狀態
檢查與 DB commit，再檢查 eligibility 並派送。completed／cancelled 的 enqueue 重送不會正常即時重啟 Job；
明確 Retry 仍可依既有契約將 failed／cancelled 改回 pending。競態以 Worker claim／lease／publication fence 作最終保護，
不宣稱 exactly-once delivery。

Revoke 已檢查 postgres-source-store.withdraw：取消被撤銷來源的 Job，部分受影響的其他來源 Job 會回到 pending。
本輪不改 withdrawal transaction、不做全 namespace 即時掃描；這些衍生 Job 保留既有 outbox／Scheduler 補派。
SQLite 未掛載 Cloud Tasks helper，沿用 MemoryEvolution timer。

## 4. 保留給下一個 Session 的範圍

- Session deduplication：跨 Run knowledgeHash 重用完全保留，本輪只是新增去重 log；Phase 3 再同步修改 PostgreSQL／SQLite。
- Event-based Provenance query：未新增，後續沿既有 Edge Evidence／Attribute Evidence → Source → Session Origin。
- Event／Edge membership：尚未執行計畫要求的雙 Event 共 Edge 最小驗證；不能宣稱既有模型已正確或必須加表。
- 沒有新增 migration、event-edge table、graph_node_evidence 或 graph_event_sources。
- Frontend Open Session、Thread 聚合、ACL／來源分頁都留到 Phase 3／4，UI 未修改。
- 沒有歷史 re-ingest、LLM benchmark、新 Queue／Service 或索引重建。

## 5. 測試與限制

測試命令皆於 examples/copilotkit 執行，Python guards 於 repo root 執行。

| 檢查 | 結果 |
| --- | --- |
| 新增 Admission tests 在未修改基準執行 | 3 failed、1 passed：短回覆 admission、空抽取短路、attribute-only 短路均能重現缺口 |
| 最終 targeted：graph-admission-mvp、graph-task-dispatch、document-api、cloud-tasks、wiki-evolution | 31 passed、3 skipped（PostgreSQL 未配置） |
| `npm exec tsc -- --noEmit` | 通過，包含新增可選 PostgreSQL 測試 |
| `npm run build` | 通過；Vite 有現有大型 chunk warning |
| 完整 `npm test`（設定 HERMES_PYTHON 指向可用 Python） | 255 passed、35 skipped、1 failed，共 291 tests／54 files |
| 唯一失敗 llm-vertex-flow native fixture | Python 缺少 ruamel.yaml；在原始基準以相同 interpreter 重跑亦同樣失敗，非本輪引入 |
| `python scripts/check --base 1951706` | 啟動受阻：缺少要求的 ruff 0.15.22，ruff／health 未完成 |
| 排除 ruff／health 的其餘 15 個 guards | 14 通過；no-tmp 因既有 host-config.yaml 與 artifacts 的 6 處 literal 路徑失敗，相關檔案本輪未改 |
| `git diff --check` | 通過 |

第一次全量未設定 HERMES_PYTHON 時另外有 5 個跨語言測試因不存在的 `.venv/bin/python` 失敗；
已使用可用 interpreter 重跑，並修正 Parser prompt 引起的 golden snapshot mismatch。
最終結果以上表為準；沒有把 full suite 宣稱為全綠。

PostgreSQL、Cloud Tasks transport／Scheduler／publication 的實際 DB 整合測試因未設定
HERMES_AGUI_TEST_RUNTIME_DATABASE_URL 跳過；即時派送 helper 的 commit 順序及參數傳遞以 mocks 驗證，
DB eligibility SQL 與真實 IAM 尚待 disposable PostgreSQL／staging 驗證。既有 duplicate claim／lease tests 保留，
新增 PostgreSQL API 測試待下一輪補跑。不安裝大型 Python runtime、不更動 lockfile來掩蓋環境缺漏。

## 6. 部署與接手

見 `deploy/gcp/README.md` 新增的 Phase 1–2 段落。需重新 build Runtime／Worker；
protected prompt 改變 code task fingerprint，managed release 與 Host policy 需走既有 maintenance rollout 同步。
新 code fingerprint：`ab189d8e8195de90c23d3399644c998722886b5a80505ebab9b411dec649d5eb`。
沒有新增 migration／grant；仍依賴基準既有 migration 008、015、runtime Tasks IAM 與 Scheduler。

下一個 Session：

1. 在此分支／交付 patch 上接續，先看本報告與原計畫第 30 節，不要重新實作 Phase 1／2。
2. 先配置 disposable PostgreSQL runtime database，執行本輪 skipped 的 document-api、cloud-tasks、event-driven-postgres 測試。
3. 實作雙 Event 共 Edge 的最小測試，確認 membership 與 evidence 歸屬後才決定是否加最小關聯結構。
4. 同步取消 PostgreSQL／SQLite 跨 Run knowledgeHash Job 重用，保留 Run idempotency。
5. 實作 provenance query、來源有效性／ACL／分頁，再進入 UI；不要將本輪範圍擴成全量 re-ingest。


## 7. Phase 3–5 MVP（2026-12-08，Asia/Taipei）

基準：`5cb7abb3e790eed2d0f5c17818af1142c6f24533`；分支：`codex/graph-memory-phase3-5`。
遠端指定分支已確認正好指向此基準；保留 Phase 1–2 實作。沒有新增 LLM 呼叫階段、Secret service、Cloud infrastructure 或全量 re-ingest。

### 7.1 修改檔案

除部署／計畫／本報告外，以下路徑相對 `examples/copilotkit/`：

| 檔案 | 變更 |
| --- | --- |
| server/graph/ingest-queue.ts、postgres-ingest-queue.ts | 移除跨 Run knowledgeHash Job 重用／寫入；保留 Run key、衝突檢查及 revoked replay acknowledgement |
| server/graph/v2-store.ts | 同一 publication transaction 寫 Event–Edge–Evidence membership；SQLite numbered placeholder 正確映射到參數 |
| server/graph/v2-sqlite-schema.ts | 最小 membership、必要索引及一次性保守回填 |
| server/storage/migrations/017_event_edge_evidence.sql | PostgreSQL 相同結構與保守歷史回填 |
| server/graph/v2-retrieval-store.ts | Event expansion 使用完整 membership；Event-scoped read 只取精確 evidence |
| server/graph/provenance-browser.ts（新增） | metadata-only Edge／Event／Subject＋Attribute sources、Related Events、ACL、分頁與回應前重驗 |
| server/graph/browser-query.ts、browser-types.ts、api.ts | events／sources GET 契約、輸入驗證與 ownership 檢查 |
| server/graph/browser.ts、v2-browser.ts | 現有 Wiki／facts／network response 的私人 Session metadata 同步套用 owner ACL；Event browser 維持正確 eventId |
| server/graph/postgres-wiki-store.ts | readiness probe 新 membership 表 |
| server/storage/thread-mappings.ts、server/thread-api.ts、server/application.ts | 批次 Host → browser Thread mapping；不建立 mapping，不改原 history 授權 |
| frontend/memory/SourcePanel.tsx（新增） | Related Events、Event details／members、分頁 Sources、Thread／Run 聚合、Open Session、不可用狀態 |
| frontend/memory/FactTimeline.tsx、frontend/api/graph.ts | Subject／Edge 接入來源與事件，展開時才查詢 |
| frontend/workspace/AppShell.tsx、frontend/BotThreads.tsx、frontend/ThreadChat.tsx | 沿用 Bot／Thread 選擇與 history 載入；保留既有對話操作 |
| tests/graph-provenance-mvp.test.ts（新增） | SQLite Run 冪等、membership、精確 evidence、歷史回填限制、來源分頁／ACL／撤銷／Attribute／Thread 聚合 |
| tests/graph-v2-postgres.test.ts | 同步 PostgreSQL contracts 與批次 Thread mapping 隔離 |
| tests/graph-browser.test.ts | 真實 Application API 輸入／ownership／no-store／revocation，以及跨 owner 私人 metadata 隔離 |
| tests/wiki-evolution.test.ts | 舊跨 Run 去重預期改成保留兩筆 Job；原 revoked replay 行為保留 |
| tests/browser/graph-provenance.spec.ts、playwright.provenance.config.ts（新增） | 真實 Browser API 與 Open Session／deleted history UI contracts |
| repository deploy/gcp/database-grants.sql、deploy/gcp/README.md | 新 membership grants、migration／image／maintenance 與 Scheduler 文件 |

### 7.2 Membership 檢查與最小結構例外

舊 writer 以 semantic hash 去重 Edge，`INSERT ... ON CONFLICT DO NOTHING` 只保留第一筆 `event_id`。
雙 Event 共用已知時間、相同語意 Edge 的實驗證實：第二個 Event 雖存在，無法由 `graph_fact_edges.event_id` 找到該 Edge；
`graph_edge_evidence` 則保留不同 Run 的 evidence。直接將全部 evidence 當成任一 Event 的來源會錯誤混合。

因此依計畫第 24 節允許的 integrity 例外，新增 `graph_event_edge_evidence`：
`(ns,event_id,edge_id,source_id,source_version,quote_hash)`。
它只連接 Event 與既有 Evidence 的完整主鍵，具有 Event FK 與 Evidence FK，沒有 Session／Thread／Run 欄位，
不是 `graph_event_sources` 或 `graph_node_evidence`。與 Source、Graph publication、Wiki CAS、Job lease completion 共用 transaction。
原 edge.event_id 留作既有相容欄位，Event Browser 查詢改用完整 membership；不重構 Retriever／Storyteller。

索引：membership PK 覆蓋 namespace＋event；反向 index 覆蓋 namespace＋edge；新增 Attribute subject index。
原 from／to、edge evidence、source version 索引保留。沒有 materialized view、cache service 或 source 副本。

歷史只有單一 Source/version 的 Edge 可從儲存的 event pointer 確定回填。
混合多來源 Edge 不回填未知 Event 歸屬，其 Edge Sources 仍可查詢；已遺失的 membership 不猜測復原。
SQLite 初次建立 membership 時才回填，與建表同 transaction，不在每次 Browser 請求掃描歷史。

### 7.3 去重與查詢契約

SQLite／PostgreSQL 新 Session 都只由原 Run idempotency key 決定重送；相同內容的不同 Run 建立各自 Source／Job。
`knowledgeHash` 保留作既有 fingerprint 相容輸入，但不再讀寫 knowledge Job mapping；不刪既有資料表／keys。
舊版已因 knowledgeHash 合併的歷史 Run 不能憑空還原。已撤銷 Run 重送只 acknowledge 原 Job，不重新發佈。
文件 content／version／idempotency 去重契約維持原狀。

- Edge Sources：Edge → 有效 Evidence → Source/version → Session Origin。
- Event Sources：Event → 精確 membership → 有效 Edge／Source/version → Session Origin，distinct Source/version。
- Subject Sources：相關 Edge 的 Events → 全 Event Sources，再 union 該 Subject Attribute Evidence；不追蹤所有 mention。
- Attribute-only Subject 不需 Event／Edge 即可有來源。

來源與事件皆有 filter-bound cursor、最多 300 candidates／request、nextCursor／partial。
Event metadata 批次查 owner；Source metadata 以 JOIN／UNION 批次讀取，Thread mapping 批次反查，均不下載 Raw Source。
Source validity 沿用 deleted／version 語意，撤銷後立即從有效查詢消失；metadata／mapping／ownership 在回應前再驗一次。
來源列表僅回傳有權擁有該 Bot 的 Session metadata；既有 Shared Wiki／facts namespace 授權不變，另外過濾無權擁有的 Bot 之私人 Thread／Run metadata；
原有 composition 仍要求 project 內各 owner 使用不同 principal，不放寬跨 principal 存取。
既有 `ProvenanceSchema` 不變，新的 SourceReference 包裝 sourceId／version、visibility 與 availability，避免要求 LLM 產生來源欄位。

### 7.4 前端與 Session navigation

Subject Detail 顯示 Wiki／Relations、Related Events、Sources；Event 顯示 title／summary／time、member Subjects／Edges 及 Sources。
Edge Detail 保留 evidence 並增加來源操作。查詢依展開動作發生，來源清單每頁依 `(botId,threadId)` 去重，保留 Run 集合；
下一頁取代視窗，不預載所有歷史 Session。MVP 不新增 Run message 定位或 LLM Thread title。

Open Session 使用 server-resolved browserThreadId，先 GET 原 history API 成功才選 Bot／Thread 並載入該對話。
原 history API 仍檢查 Bot ownership，改用 scope＋browserThread 的精確 mapping 查詢，不受最近 100 筆 list 視窗限制、不建立 mapping。
無 mapping 時不提供開啟按鈕；history 刪除／撤權／讀取失敗時不導航，顯示不可用。
Local Mode 未保存 history mapping 時維持不可用，不假造新 Thread。其他 Thread 操作與原 history API 授權保留。

### 7.5 驗證

在獨立 `5cb7abb` worktree 執行最小基準 probe，兩項契約都失敗：不同 Run 重用同一 Job、共用 Edge 只保存一個 event pointer；修改後由 SQLite／PostgreSQL regression 覆蓋。

| 最終檢查 | 結果 |
| --- | --- |
| 基準 `5cb7abb` 最小 probe | 兩項預期失敗：跨 Run 合併 Job、共用 Edge 喪失第二個 Event pointer |
| disposable PostgreSQL migration 001–017 | 全部成功；新表 SELECT／INSERT 最小角色 smoke 成功 |
| 相關 11 個 Vitest files（含 Phase 1–2／SQLite／PG／Browser API／Thread mappings） | **78 passed**，沒有 skipped |
| Event member association 相容性與最後 storage 變更（4 files） | **25 passed** |
| 其餘全量：`npm test -- --exclude tests/llm-vertex-flow.test.ts`，使用全新 PostgreSQL DB 與可用 HERMES_PYTHON | **290 passed、8 skipped**；50 passed files、4 skipped files，沒有失敗／未處理 error |
| `llm-vertex-flow.test.ts` 單獨執行（包含未修改基準） | 1 failed、1 skipped；native fixture 缺 `ruamel.yaml`，基準相同，未宣稱完整 suite 全綠 |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium npm exec playwright -- test --config playwright.provenance.config.ts` | **2 passed**；Subject／Event／Edge UI、Open Session 與 deleted history |
| `npm run build` | 通過；保留既有 Vite 大型 chunk warning |
| `npm exec tsc -- --noEmit` | 通過 |
| `python scripts/check --base 5cb7abb` | 缺 ruff 0.15.22，ruff／health 無法執行 |
| 其餘 15 個 guards | 14 通過；no-tmp 為基準既有 host-config.yaml／artifacts 共 6 處 literal，未改相關檔案 |
| `git diff --check` | 通過 |

8 skipped 分別為：event-driven-postgres 2（缺 AGUI_LLM_TEST_HOST_PYTHON）、llm-embedding-durable 1、
llm-validation-cloud 2、migrations 3（未配置各自的 Host／cloud 整合環境）。Runtime migration 另以本輪 disposable DB 實際執行。
Cloud Tasks tests 使用 mock transport；沒有用 mock 結果宣稱真實 IAM／Cloud delivery 已通過。
沒有安裝大型 Python runtime、變更 lockfile 或修改非本次範圍的失敗來掩蓋環境限制。

Browser 第一個測試使用真實 Application／Graph API／SQLite 與 fixture LLM。
Open Session 測試沿用真實 Graph 回應，但以明確 route fixtures 提供 availability、browser Thread mapping 與 Host history，
驗證 UI 導航／內容載入／刪除處理；不是 live GCP 或完整 Host end-to-end。
PostgreSQL 使用 disposable local PostgreSQL 16 與 FilesystemGraphObjects（mock GCS），沒有接觸遠端資料庫或真實 Tasks。

### 7.6 部署與限制

需重新 build Runtime（含前端）與 Graph Worker；先由 schema owner 執行 migration 017，再套用新增 membership `SELECT,INSERT` grants，
依既有 maintenance／consumer fences 排空／凍結及恢復，避免舊 writer 混跑。
Python Host、IAM、Cloud Tasks queue、OIDC、Scheduler 維持既有設定；Scheduler 繼續補派 outbox、撤銷衍生重建與 indexing。
完整步驟見 `deploy/gcp/README.md`。本輪沒有部署、push、新 GitHub Actions 或 Recovery 設施。

剩餘限制：歷史漏 ingest／跨 Run 舊 Job 重用／多來源已遺失 membership 不可還原；Thread 在各來源分頁內聚合；
沒有可用 mapping／history 的來源只顯示不可用；真實 GCS、Cloud Tasks IAM、staging rollout 需沿原部署流程驗證。
