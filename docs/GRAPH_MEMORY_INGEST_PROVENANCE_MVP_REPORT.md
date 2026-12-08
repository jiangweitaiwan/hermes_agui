# Graph Memory MVP：Phase 1–2 階段報告

日期：2026-12-08（Asia/Taipei）。基準：`195170616de3bc63a913561779c56b3a1b96f98c`。
分支：`codex/graph-memory-phase1-2`；工作目錄：`/workspace/work/hermes-memory-mvp`。
本輪只實作 Admission 與 Document Event-driven，沒有實作 Phase 3／4，沒有部署或 push。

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
