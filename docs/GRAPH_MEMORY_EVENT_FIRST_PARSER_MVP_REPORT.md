# Graph Memory Event-first Parser MVP 實作報告

基準：`ed941d14cfb1683896909d8623ed84add1f18014`。本次範圍是程式實作、合成資料驗證與提交；未部署服務、重新解析正式來源、刪除歷史記憶或執行正式資料庫回填。

## 實作內容

- Parser 單次呼叫輸出必填的 `events / wikis / narratives`。Event Draft 是 strict `{ref,title,summary}`，最多 96 筆，title/summary 各 1–1000 字元。空陣列合法；Wiki-only 不需建立事件。每個 Event 至少一條 Narrative，ref 唯一且全部關聯有效。
- State 必填 `narrativeRef`，owner 必須在支援 Narrative 的 subjectRefs 中。未過濾資料的 schema、parents（含循環）、refs、anchor 與時間原文支持先驗證；錯誤不能藉由排除引用而消失。
- `quote-resolver.ts` 先選第一個 UTF-16 邊界合法的 exact span；失敗才使用 NFC、CRLF/同區塊空白、配對 Markdown emphasis 和明確標點 allowlist。數值附近標點不轉換，不做模糊比對。唯一且可重新正規化驗證的原文候選才修復，保留原始 slice、position、hash。跨段落/標題/列表不修復；session provenance 使用 exact-only；含 backtick、縮排程式、tilde fence 或 HTML code/pre 的文件也保守使用 exact-only。
- 無法定位的 Attribute/State 單筆排除，Wiki 保留；Wiki/Narrative 失敗仍整批拒絕。授權 Inspector artifact 保留原始 provider output、接受後 normalizedOutput/checkpoint、原 index path、類別、exact/normalized/excluded 原因及按類別統計。成功階段與 checkpoint 重用不會清除診斷；UI 顯示 **Accepted with warnings**。公共執行紀錄不新增原文。
- Event Assembler 直接使用 Parser Draft 的 title/summary；詳細 Narrative 去重串接仍保留給 activated context 和 Storyteller，Membership 仍依 Narrative 生成。多條時間不再任取首筆：同一確定觀測保留 precision，不同已知觀測使用 `relative` + uncertain 的觀測上下界；未知端點不捏造。排序不影響 Event summary/time。
- State 優先使用有原文支持的觀測時間，否則使用自己的 Narrative 時間；必要時只繼承唯一確定的 Event 觀測時間（保留原粒度）。相對時間使用 Narrative anchor/source referenceTime，不使用 wall clock。超出完整且確定的成員觀測時間界線會回報 TEMPORAL_INVALID。新 State 必須具 eventId 及 owner membership，State ID 與 Edge semantic hash 含 Event 身分，避免不同事件合併。
- Abstractor contract 不變；無跨 Subject Narrative 時略過呼叫。0-edge Event 仍發布、建立 membership 並索引。未修改 Matcher/BFS/threshold/Dreaming 模型流程。
- Event embedding 唯一使用 `queryEmbeddingTextV3(event.summary, event.time)`，key suffix 為 `event-summary-v1`；encoder fingerprint/model/dimension 與 query template 不變。舊 key 不讀取。pending/readiness 改為每頁最多 4096 筆的 keyset traversal；每次 update 最多編碼 32 筆，保留 revoke/liveness 再檢查和 namespace 範圍。

## 契約與恢復

Parser schema version **2**、validator **3**、stage/checkpoint identity **event-first-1**。protected Parser prompt 明確定義 Event/Subject/Narrative/Attribute/State、Event-first 私下分析順序、完整摘要、modality/否定/不確定性與原文證據要求，保留不可信來源安全指令。實際 schema/prompt 分別在 `server/llm/schema/v5-parser.ts`、`server/llm/prompts/registry.ts`。

新的 code task fingerprint：

```text
6497381caa43b859b41cecf5fb15007fc75fdfb99ae065b8a3fa970fff11c788
```

Host 的 `hermes_agui/core/llm_task_contract.json` 已由實際 `deployedTaskContract()` 同步；有效 editable prompt version 仍由既有 `p2-<prompt hash>` release 機制產生。舊 published snapshot/pin 不修改、不宣告相容。相容 raw candidate 可 Revalidate；缺少 Events 等舊 contract 明確回覆 **Regenerate required**。Resume 只重用 identity 完全相同的 accepted checkpoint；既有 source version/hash、租約、ACL、release fence 和 publication transaction 維持。

無新增 Graph 主表或 SQL migration。diagnostics 存入既有 artifact JSON 的 validation additive 欄位；持久化 State eventId 的 optional schema 仍支援歷史讀取，新 compiler/publication 嚴格要求 eventId。

## Fixture 與功能驗證

沒有取得實際 Agentic UI 四筆失敗的原文，以下皆為**明確合成 fixture**，不宣稱已修復該正式來源。

| 案例 | 結果 |
|---|---|
| 2 Wiki / 10 Attributes，四筆無原文 | 保留 2 Wiki / 6 Attributes；四個原始 index 的 exclusion 可見，accepted checkpoint/SQLite 無無效 span；rawOutput 不變 |
| 2 Wiki / 10 Attributes，四筆格式差異 | 全部保留 2 / 10，使用原文 slice |
| NFC、CRLF、粗體、中文標點、emoji | 正確回映 UTF-16，exact 優先 |
| 歧義、否定/版本差異、乘法/程式碼、跨段落、過長原文、surrogate split | 不自動修復 |
| FeatureHub v2.1 → 隔日 v2.0 | 完整事故 Summary 來自 Draft，兩筆 State 各保留觀測日期與 eventId |
| 未知時間、超出事件界線、未知 State owner/ref | unknown 不變成 recordedAt；確定衝突或無效 ref 拒絕 |
| 同一天同主體的不同事件 | 分離 Events/State IDs/Edge IDs；同事件重複 Edge 仍去重 |
| 4100 Events，前 4096 已 ready、後四筆只有舊 key | pending 找到後四筆；回填後 eligible=ready=4100、missing=stale=0；再次執行不編碼；來源撤銷後不再 eligible |
| Inspector 真實 API + Chromium | 歷史 evidence correction/revalidate/resume、raw/token usage/history/mobile、Accepted with warnings/排除前後 JSON 通過 |

## 測試命令與結果

Node 工作目錄：`examples/copilotkit`；Python 使用 `pm.build_env` 建立的隔離環境 `work/test-env`，沒有改動專案依賴或 lockfile。

| 命令 | 實際結果 |
|---|---|
| `HERMES_PYTHON=... AGUI_LLM_TEST_HOST_PYTHON=... npm test -- --maxWorkers=2 --testTimeout=15000` | 263 passed、52 skipped、1 failed（既有 CLI 60 秒 timeout；當時與前端 build 並行）。完整這次 run 的 exit code 是 1，不宣稱全 suite 單次 PASS |
| `HERMES_PYTHON=... npm test -- --maxWorkers=1 tests/wiki-ingest-cli.test.ts` | CLI 單獨重跑 **1 passed**，20.07 秒；未放寬 timeout 或改動測試斷言 |
| `npm test -- --maxWorkers=1 tests/graph-event-first.test.ts` | **26 passed**；包括 DB span/filtering/raw artifact、事件/State/時間與保守 quote 邊界 |
| `npm test -- --maxWorkers=1 --testTimeout=15000 tests/graph-event-first.test.ts tests/graph-v4-event-activation.test.ts` | 當次新增回歸 **27 passed**（當時 Event-first 22 + Activation 5；之後 Event-first 擴至 26 並重跑），包含 4100 Event 分頁與舊 key 隔離 |
| `HERMES_PYTHON=... PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium npx playwright test --config playwright.ingest-inspector.config.ts` | **2 passed**，真實 HTTP/API/Chromium，含 mobile 及 accepted warnings |
| `npx tsc --noEmit` | PASS；最終 `npm run build` 亦重新執行型別檢查 |
| `npm run build` | PASS，Vite 9094 modules；保留既有大 chunk 提示，未調整 bundle 閾值 |
| `HERMES_PYTHON=... HERMES_HOME=... HERMES_RUNTIME_DIR=... scripts/run_tests.sh tests/hermes_agui/test_managed_llm.py tests/hermes_agui/test_managed_instruction.py tests/hermes_agui/test_llm_registry.py tests/hermes_agui/test_openrouter_managed.py -j 1` | **22 passed**、0 failed，4 files |
| 讀回 Host JSON 並與實際 `deployedTaskContract()` deepStrictEqual；desired deployment JSON parse；`git diff --check` | PASS |

同一最終程式的可執行 Node 案例共 264 項均已得到通過結果（263 項完整 run + CLI 獨立重跑）；52 個依環境條件 skipped 的案例沒有當作 PASS。完整 run 期間的 CLI timeout 如上保留，沒有隱藏或提高 timeout。最終 quote resolver 另驗證：即使其中一個 normalized 候選因超過 Evidence 長度不能保存，也不能藉此把另一候選當作唯一可信修復。

本地驗證紀錄留於 ignored `work/`，報告中的資料皆為合成或測試統計，不包含正式原文、憑證或 DSN。

## Legacy coverage、部署與待驗證條件

本次僅驗證隔離的本地合成資料；未連接正式資料庫。正式 private/shared namespaces、來源與 Events 數、舊 key coverage、active release/encoder identity、retry jobs、容量和新版 ready coverage 均為**尚未盤點**，不是 0，也未宣稱正式 Retrieve 已可切換。

`legacyNarrative` 現有 readiness 欄位只表示缺少 detailed narrative，**不能**當作 Event-first summary provenance。歷史 summary 必須依來源/發佈 artifact 清冊辨識；本版 parser artifact 的 schemaVersion 是 event-first-1。缺少可證明新契約的歷史紀錄應標為 legacy-summary/unknown。回填舊 summary 不代表獲得完整新版摘要，也不會重跑 Parser/Abstractor。

`docs/CODEX_DEPLOYMENT.md` 與 desired deployment compatibility 已同步：實際部署需既有 fence/leases、Host task contract、新相容 release 和所有 Runtime/Worker/scheduler Graph consumers 一致。逐 namespace 執行既有 event-vectors/event-readiness；全範圍 ready=eligible、missing=stale=0，並處理失敗工作後才開放新版 Retrieve。不完整時維持 maintenance，報告缺漏。Rollback 需舊 code/key 覆蓋與新資料/artifact 相容性，不能只切 suffix。來源重解析及正式部署操作另依既有授權流程執行。

PostgreSQL integration（含 managed release pin、026 self-hosted embedding guard）、正式 live inventory/backfill、實際 LLM 摘要完整性/檢索品質 smoke 仍須在具備相應環境的部署驗收執行；目前不宣稱品質改善或 PostgreSQL PASS。完整 Basic CI `scripts/test.sh` 需要 disposable pgvector PostgreSQL，未以跳過該需求的方式宣告通過。
