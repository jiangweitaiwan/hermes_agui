# Graph Memory Ingest Simplification MVP — 實作報告

- 日期：2026-12-12
- 基底：`origin/main`，`d0cc574`；實作分支：`graph-memory-ingest-simplification`。
- 依序完成 Part 1 → Part 2 → Part 3，各部分先執行相關回歸再進入下一部分。

## 實作結果

### Part 1 — Minimal Parser Validator

Quote 搜尋現在接受重複及重疊內容，逐個檢查 UTF-16 boundary、非空 quote 與精確 substring，採第一個有效位置；無匹配仍是 `SPAN_INVALID`。人工 correction 仍必須通過 `validateSpan`。移除 identity/name/alias 文字比對、component subsequence 與 parent name 必須出現在 child quote 的限制。保留 schema、ref、parent/grouping、timeText、anchorRef、Evidence hash/version/attribution；parent cycle 由 Matcher 拒絕。

Parser prompt 允許有來源支持的語意正規化與 contextual parent，要求穩定 identity，並保留精確連續 quote 與其他抽取規則。

### Part 2 — Identity Key Matcher

`matchSubjects(parsed, existing)` 為純函式，不接受 LLM、selected candidate 或 allowCreate。identity 使用 `NFKC → trim → lowercase`，缺少時 fallback name；正規化後空字串拒絕。沿用原 deterministic ID/key 格式與 component 共用 parent wiki。

同 key 精確匹配，異 key 建立；aliases 只作 metadata，不覆寫 canonicalName。同批建立立即加入集合，同 Subject 的多 ref 共用累積後 aliases，publication 不遺失早期 alias。拒絕重複 key 對應不同 ID、ID 衝突、缺失/循環 parent、不一致 type/parent/grouping。namespace 仍由 `graphSubjects(ns)` 隔離。

Compiler 保留 `subject_matcher` stage、abort 與錯誤正規化，移除 LLM 消歧與 unresolved 分支，以及只供舊 Matcher fingerprint 使用的 Wiki revision 查詢。Wiki Merge 仍讀 current revision，Publish 的 transaction/lease/CAS/idempotency 保留。

### Part 3 — Integration & Compatibility

`assistant_unverified` 不再單獨阻擋 relation 發布；Edge 與 Evidence 原標記保留，state/event/ref/time/integrity 檢查不變。

Ingest 活躍生成 task 僅 `v2-parser`、`v2-relations`；embedding 獨立。舊 Matcher registry/schema/prompt/模型設定及 playground mode 保留，mode 現在預覽 deterministic Matcher。前端 Task/Prompt/Playground 標示 Inactive / Deprecated；Inspector 顯示 matched/create 數量及 LLM calls 0，Token Usage 顯示不適用，沒有偽造 provider metadata。

Published Config 驗證仍檢查完整 snapshot fingerprint、部署 provider/model approval、schema 與完整 task manifest；接受目前或明確重建的上一版 ingest prompt 契約，沒有放寬為接受任意歷史 prompt。保留原 task/native 契約版本以載入舊 release；執行期 Validator 與 Inspector schema view 顯示版本 2。已發布設定與歷史資料不回寫。Python Host 同樣只接受由程式打包的目前/上一版契約 fingerprint，YAML 不可擴張相容清單；部署需重建既有 Host 映像。

## Checkpoint 與舊 Job 恢復

全域 Validator 由 1 升至 2，Matcher Algorithm 為 2。`stage-runtime.ts` 使用實際版本計算 identity，不只是顯示 metadata；Matcher 的 algorithm 同時進入 deterministic config fingerprint，且不再依賴 Matcher provider/prompt。Parser/Relations 保留 prompt hash、task config、source hash/version、namespace 與 upstream artifact IDs。上游重建產生新 artifact ID，下游同步失效。

舊 parser needs_review 可在 Inspector 選原 artifact → Revalidate Evidence，不必修正重複 quote。操作先取得既有 inspection lease，核對 artifact 歸屬及 source hash/version，完整 Raw JSON/schema 才用新版 validator 重新驗證；建立 accepted 新 artifact，舊 artifact 保留 raw 並標 superseded。不存在或不完整/無效 schema 的 Raw Output 會使該 stage 及下游失效並排入 Parser 重跑。非法 correction 不接受；Revalidate 不修改原 JSON。完成後可由 worker 繼續，不需直接 promote 或改資料庫。

Resume 沿用 job pinned release；明確 Regenerate 保留既有 repin 規則。已 completed/published job 不進 compiler 批次重跑；embedding-only retry 仍使用獨立 lease 與缺失 fingerprint 檢查。已測試重複 dispatch/retry 不重複 publish。

## 實際修改檔案

以下路徑除文件外相對於 `examples/copilotkit/`：

- Parser：`server/graph/parser.ts`、`server/llm/validation/evidence.ts`、`server/llm/prompts/registry.ts`。
- Matcher/Compiler：`server/graph/subject-matcher.ts`、`server/graph/compiler-v2.ts`、`server/graph/compiler.ts`、`server/llm/playground.ts`。
- 相容/Checkpoint：`server/graph/relation-abstractor.ts`、`server/graph/stage-runtime.ts`、`server/graph/ingest-actions.ts`、`server/llm/validation/pipeline.ts`、`server/llm/control-contract.ts`、`server/llm/prompt-contract.ts`。
- 前端：`frontend/LLMManagement.tsx`、`frontend/LLMPrompts.tsx`、`frontend/memory/StageInspector.tsx`。
- 回歸：`tests/graph-ingest-parser.test.ts`、`tests/graph-ingest-reliability.test.ts`、`tests/graph-ingest-simplification.test.ts`、`tests/graph-v2.test.ts`、`tests/ingest-inspector-api.test.ts`、`tests/llm-validation.test.ts`、`tests/llm-validation-persistence.test.ts`、`tests/llm-validation-cloud.test.ts`、`tests/llm-vertex-flow.test.ts`；更新既有 `server/llm/prompts/regression-v1.json` 的 identity 預期。
- Host 相容：`hermes_agui/core/managed_llm.py`、`hermes_agui/core/llm_task_contract.json`、`Dockerfile.agui`；測試 `tests/hermes_agui/test_managed_llm.py` 與 `examples/copilotkit/tests/llm-prompts.test.ts`。沿用既有 Docker contract 打包階段，未修改部署服務或基礎設施。
- 文件：本報告、根目錄 `CODEX_DEPLOYMENT.md`。

## 驗證命令與結果

Node 命令均於 `examples/copilotkit`；Python 路徑使用環境既有測試 interpreter，未安裝或變更依賴。

- Part 1：`npx vitest run tests/graph-ingest-parser.test.ts tests/llm-validation.test.ts`：28 passed。
- Part 2：`npx vitest run tests/graph-ingest-parser.test.ts tests/graph-v2.test.ts`：20 passed。
- Part 3 核心回歸：Parser、reliability、validation、persistence：45 passed，10 skipped（PostgreSQL）。
- 新增 Document/Session fixture provider E2E：各自通過 source admission、Parser、Matcher、Relations、Wiki Merge、Publish、Embedding；每筆生成呼叫恰為 Parser + Relations，Matcher 0 calls；涵蓋 assistant-only evidence、namespace isolation 與再執行不重複發布。
- 最終全套、build、專案檢查結果見下方驗證紀錄。

第一次全套執行因預設 `.venv/bin/python` 不存在及舊政策預期失敗；改用既有 `HERMES_PYTHON` 並更新政策回歸後重跑。全套另外捕捉到舊 published prompt 相容問題與 Inspector 舊 review fixture，已修正並通過專項測試。

## LLM 呼叫變化

Matcher 固定為 0 次，不再消耗 Matcher provider token/call budget。舊流程只在 lexical/identity 不確定時呼叫 Matcher，所以不是每一筆都固定省一次。非空 narrative 的新 ingest 通常只有 Parser + Relations；無 narrative 時 Relations 仍可跳過，Wiki Merge 仍為既有 deterministic 合併。Embedding 呼叫與政策不變。

## 限制與已接受風險

未執行 production deploy、資料清除或歷史 Graph 重寫。未執行真實外部 LLM/PG/GCS 的部署 smoke；此環境未提供測試資料庫與 smoke config，相關條件式測試跳過。可重現 provider mock 與本機 SQLite 的 Document/Session Publish + Embedding 驗證已執行。

未新增 migration、Retrieve 重構、embedding 維度變更、token/retry/budget 變更、部署基礎設施或額外語意品質評估框架。identity 變化可能重複建 Subject，缺少 identity 的同名 Subject 可能誤合併；quote 存在不保證語意支持，重複 quote 的第一個位置可能非模型原本參考位置，assistant_unverified 可進記憶但不保證真實性。這些皆為本次接受的 MVP 取捨。

### 最終驗證紀錄

- `HERMES_PYTHON=/workspace/scratch/hermes-agui/test-env/bin/python npx vitest run`：**55 test files passed、12 skipped；328 tests passed、49 skipped，0 failed**。條件式 PostgreSQL/GCS/live smoke 未提供配置而跳過；native Python/TypeScript mock HTTP 整合已通過。
- 最後將完整性預檢分離為小函式後，`npx vitest run tests/graph-ingest-parser.test.ts tests/graph-ingest-reliability.test.ts tests/graph-ingest-simplification.test.ts`：**29 passed、10 skipped，0 failed**。
- `npm run build`（含 `tsc --noEmit` 與 Vite）：通過；Vite 既有大 chunk 提示保留。
- `PATH=/workspace/scratch/hermes-agui/test-env/bin:$PATH python scripts/check`：17 checks 中最初 health 與 no-tmp 失敗；已將新增邏輯拆成小函式，`python scripts/check --only health` 重跑為 **0 blocking / 0 advisory**。no-tmp 剩餘 6 筆皆是 main 已存在且本次未修改的 `host-config.yaml` 與 `artifacts/graph-memory-v2-part-1/verification/{baseline-no-tmp,check}.txt`，未為本次任務改動這些既有檔案。
- `git diff --check`：通過。

未完成的環境驗證僅為需要外部測試服務的條件式測試與 production smoke；部署步驟已記入 `CODEX_DEPLOYMENT.md`。專案全域 no-tmp 既有失敗另列為限制，不視為本次已全綠。

- Base-red：將新版 Parser/Matcher 行為測試套在隔離的 `origin/main` 原始碼（共用既有 node_modules）執行：7 failed / 3 passed，失敗涵蓋重複 quote、identity fallback、同批 alias、normalized parent 與 assistant attribution；實作版本相同測試全通過。
- Host 相容補驗：`HERMES_PYTHON=/workspace/scratch/hermes-agui/test-env/bin/python npx vitest run tests/llm-control.test.ts tests/llm-prompts.test.ts`：14 passed；`npx tsc --noEmit` 通過。現在與上一版 snapshot 可驗證，未知 code fingerprint 與 YAML 擴張相容清單均拒絕。
- `HERMES_PYTHON=/workspace/scratch/hermes-agui/test-env/bin/python scripts/run_tests.sh tests/hermes_agui/test_managed_llm.py`：**7 passed**。初次 sandbox 讓 runner 固定使用的 `/var/tmp` 成為唯讀，未收集到測試；允許該測試 runner 存取所需目錄後重跑通過，未改 runner 或測試隔離政策。
- 最後專案檢查再次執行：17 checks，僅上述 main 既有 no-tmp 失敗；health 0 blocking / 0 advisory，其餘通過。確認這三個既有失敗檔案與 `origin/main` 完全相同。
- Host 相容修改後再跑完整 Vitest：**55 files passed、12 skipped；328 tests passed、49 skipped，0 failed**（最終版本）。
