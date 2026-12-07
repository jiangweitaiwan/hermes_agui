# Graph Memory Ingest Quality — Step 1–3 階段性報告

日期：2026-12-07（Asia/Taipei）  
規劃：`docs/GRAPH_MEMORY_INGEST_QUALITY_PLAN.md`  
起始程式基準：`1d9f35bd3466905971f3219296f64fe9a7c47b81`  
已同步 main：`29fc046042c686cbf822518ddbaa3f1b577d66eb`（僅新增規劃文件）  
交接分支：`codex/graph-memory-ingest-steps-1-3`

## 本次完成範圍

依 MVP 原則完成 Step 1（Parser Schema）、Step 2（Parser Semantic Prompt）、Step 3（Subject Matcher）。Step 4–8 尚未完成；本次只有提前處理前三步所需的測試與相容性維護。

沒有新增 LLM Task、服務、Vector Matcher、SQL Migration 或品質評估流程。正常 ingest 仍使用 Parser、條件式 Matcher、Relation Abstractor，至多三次主要生成式呼叫。沒有存取或改寫 Production Memory。

## Step 1：Parser Schema 與 Normalization

`ParserLLMOutputSchema` 是 Provider、Runtime Output Validation、Schema Registry 和管理介面共同使用的 Zod contract；`ParsedSchema` 保留為內部正規化結果，型別均由 Zod 推導。

| 欄位 | 舊 LLM output | 新 LLM output / 內部處理 |
| --- | --- | --- |
| Subject.identity | 必填 | 選填；未知保持 undefined，不建立空白或固定 placeholder identity key |
| Subject.aliases | 必填 | 選填；內部補 `[]` |
| Subject.grouping | LLM 生成 | 移除；依 parentRef 補 component-of / independent |
| 所有 item.position | LLM 生成 UTF-16 offset | 移除；由 exact quote 在 Raw Source 中定位 |
| Narrative.timeText | 必填 | 選填；內部補空字串 |
| Narrative.timeExpression | 選填巢狀結構 | 從 ingest contract 移除；使用 timeText / anchorRef 與既有 resolveTime |
| ref、subjectRefs、parentRef、eventRef、anchorRef | 保留 | 保留原有格式與關聯檢查 |

保留 strict object validation、array/string 上限及 128 KiB output budget。Quote 不進行 trim，保留原始空白；其他既有文字限制維持。共享 `TimeExpressionSchema` 與 Query Parser 不變。

`normalizeParserOutput` 使用少量 local helpers，沒有建立通用框架。`resolveQuotePosition` 以 JS UTF-16 offset 定位：找不到 quote 以 SPAN_INVALID 拒絕；找到多個 occurrence（包括重疊匹配）以 SEMANTIC_UNCERTAIN / needs_review 處理，不選第一個、不做 fuzzy matching。RawSource 沒有可可靠識別每個 occurrence 的訊息 offset metadata，因此 MVP 要求模型提供足夠長、可唯一定位的連續 quote。

正規化後仍執行 UTF-16 boundary、Source Span、Identity/Alias、Reference、Parent 與 Anchor 檢查，並使用原有 `evidence()` 生成 sourceId、sourceVersion、quoteHash、attribution。Relation Abstractor 僅移除 ingest 的舊 timeExpression 分支，繼續使用既有時間解析器；未知時間不補 ingest timestamp。

## Step 2：Parser Semantic Prompt 與 Validation

直接更新 protected baseline，而非僅修改 editable prompt：

- Subject 以穩定身分、累積知識及獨立檢索價值判斷，說明粒度與來源支持的 parent grouping。
- Narrative 是可獨立理解的事件、決策、因果、狀態或技術知識；允許解析代名詞、整理上下文，保留版本、數值、否定、不確定性、衝突與 attribution。
- 區分計畫、建議、已完成動作及結果；無關事實拆開，同事件透過 eventRef 關聯。
- Stable Attribute 保存長期背景、責任、專長、興趣與設計；暫時事件、版本及可變狀態仍進 Narrative。
- Semantic text 可以改寫，但不得新增無來源支持的事實；每個 item 都需足以支持完整語義的單一連續原文 quote。
- 保留 untrusted source、禁止執行來源指令、禁止自行選 ACL/tool/path/credential、禁止捏造 identity/alias/actor 等保護。

移除 Narrative / Stable Attribute 的 `quote.includes(text)` 門檻，移除 Stable Attribute 的 incident、事故、昨天等關鍵字阻擋。Identity 缺失時不執行 identity 字串檢查，但 name、alias 仍需證據支持；既有 component subsequence 規則也可處理缺少 identity 的元件。

語義忠實度由 Prompt 約束，結構驗證無法證明改寫必然忠於來源；沒有新增 Reviewer/Judge 呼叫。既有 regression corpus 針對這項 contract 更新預期，不再宣稱 literal containment 能驗證語義；Reference、Evidence、Attribution、ACL 和 Persistence 檢查保留。

## Step 3：Subject Matcher

- 明確 identity 且 parent/type 一致的 exact key 維持 deterministic fast path；key 與 Subject ID 的既有生成方式不變。
- person/system 的 identity 若僅等於 name，不因名稱一致就自動重用；交給既有條件式 disambiguation。
- 候選觸發使用 NFKC、trim、大小寫正規化，名稱/alias 精確與簡單包含比對（短字串避免過寬相似性），並檢查來源 quote 是否提到既有名稱/alias。候選仍來自 caller 的 namespace-scoped existing subjects。
- 沒有 identity 時維持 unresolved；模型可以依完整證據選擇既有 candidate，但不能藉 create 產生共用 placeholder key。若無法識別，沿用 needs_review。
- 移除 matched 時 identity 描述必須字面相等的限制。採用明確 ref → canonical Subject mapping，直接保留 subjectId、identityKey、wikiPageId、sectionKey、parentSubjectId，合併來源支持的 name/alias，並保留原有 aliases。
- 保留 candidate ID 白名單、type 與 parent 一致性、duplicate/unknown ref 檢查；遺漏 unresolved decision 也無法發布。已有確定性結果不能被其他 ref 的 LLM decision 任意重新指向。
- Matcher Prompt 明確要求以證據識別同一實體，可接受不同名稱或 identity 描述；證據不足必須 unresolved。

本次不重新分配舊 Subject ID、不合併歷史 Subject、不搬移既有 Wiki，也不建立缺少可靠 identity 的新 Subject。完全不同名稱且 quote/alias 都沒有候選線索的已知 identity，仍可能走既有新建流程；MVP 不引入全庫語義搜尋。

## 修改檔案

以下路徑除另註外以 `examples/copilotkit/` 為基準。

| 類別 | 檔案 |
| --- | --- |
| Parser | `server/llm/schema/parser.ts`、`server/llm/schema/registry.ts`、`server/graph/parser.ts` |
| Prompt / validation | `server/llm/prompts/registry.ts`、`server/llm/validation/evidence.ts` |
| Matcher | `server/graph/subject-matcher.ts` |
| 最小時間相容性 | `server/graph/relation-abstractor.ts` |
| 管理介面與既有安全 gate | `server/llm/prompt-contract.ts`、`server/llm/prompt-regression.ts`、`server/llm/prompts/regression-v1.json` |
| 新增行為測試 | `tests/graph-ingest-parser.test.ts` |
| 原有測試 / fixtures | `tests/document-retrieval.test.ts`、`tests/graph-v2.test.ts`、`tests/graph-v3-net.test.ts`、`tests/graph-v3-runtime.test.ts`、`tests/llm-prompts.test.ts`、`tests/llm-validation.test.ts`、`tests/llm-validation-persistence.test.ts`、`tests/fixtures/graph-v2/model.ts`、`tests/fixtures/graph-v2/state-model.ts` |
| Repo 根目錄 contract / fixture | `hermes_agui/core/llm_task_contract.json`、`tests/fixtures/llm-control-golden.json` |
| 報告 | `docs/GRAPH_MEMORY_INGEST_QUALITY_REPORT.md` |

## Storage、Retrieve 與 LLM Management

Persisted Subject/Evidence/Event/Edge/Attribute/GraphData Schema、SQL tables、Embedding Template/Model/Fingerprint 設計均未變更，無 SQL Migration。Wiki 與 Retrieve 沿用既有格式，沒有修改其語義、Query Parser 或 Storyteller。Parent/Child Wiki grouping 仍由既有 compiler 使用正規化 grouping 與 matched Subject 決定。

Registry、Provider schema projection、Runtime validation、Parser schema description、管理 schema viewer/examples 已同步。沿用原有 task IDs、schemaVersion/validatorVersion 機制；更新 code task fingerprint 與 shared managed-release golden fixture。Baseline Prompt 的版本號仍為既有 `1`，Managed Prompt 沿用既有內容 hash 版本；未新增版本管理系統。

**部署須同步 Source 與 Python Host 的 code contract。** 舊 persisted managed release 會因新 baseline/schema fingerprint 不相容而被既有驗證拒絕，不能沿用舊 snapshot。依現有 fenced deployment 流程使用 `server/llm/control-cli.ts upgrade RUNTIME_CONFIG --apply` 升級 active release/draft。該流程保留 editable text；管理員須檢查並移除其中要求舊 position/grouping/timeExpression 或 literal semantic text 的自訂文字。Static mode 使用新 code baseline，不需額外選 Prompt。此 session 沒有執行任何部署或更新管理 DB。

## 驗證結果

- `npx tsc --noEmit`：通過；`npm run build`（含 Typecheck + Vite production build）：通過，保留既有大型 bundle warning。
- `HERMES_PYTHON=$(command -v python) npm test -- --reporter=dot`：52 個 test files，40 通過、1 失敗、11 skipped；281 個 tests，246 通過、1 失敗、34 skipped。
- 唯一失敗為 `tests/llm-vertex-flow.test.ts` 的 native Python session → Vertex mock integration：系統 Python 缺少 `ruamel.yaml`（ModuleNotFoundError: ruamel），發生於 Graph Parser 執行前。預設 `.venv/bin/python` 也不存在；指定可用系統 Python 後，其餘跨語言 snapshot/runtime verifier 測試通過。沒有更動該測試或放寬 assertion。
- 新增 6 個行為測試全數通過：optional/default 欄位、semantic text、UTF-16/ambiguous/overlapping quote、未知 identity 與同名衝突、semantic match ID/Wiki/alias 穩定性、foreign/duplicate/missing decisions、parent/type/anchor 完整性。
- 將新增測試放到 main 基準 `29fc046` 的獨立檔案副本執行：6 項皆失敗，確認測試可辨識舊行為；回到實作後 6 項皆通過。沒有修改主要工作目錄來做 red check。
- Parser / Prompt / Validation targeted run：30/30 通過；其餘既有 Graph、Wiki、ACL/revoke、temporal 與 persistence 測試包含在上述 full suite。
- 額外嘗試 `scripts/run_tests.sh tests/hermes_agui/test_managed_llm.py` 未完成：沒有已配置且包含 pytest 的 Python test environment，runner 自動 provisioning 在唯讀預設 home 失敗。未繞過 runner 使用 bare pytest，也未修改 Python 依賴或使用者環境。下一個 Session 應以專案正式測試環境重跑 Python native / managed integration。
- `git diff --check`：通過。PostgreSQL/Browser/live-provider 等需要外部配置的 skipped 測試未宣稱通過；本次未執行 Production 或 live LLM。

## 已知限制與下一個 Session

1. Step 4–6 尚未做：`server/llm/schema/relations.ts` 與 `v2-relations` baseline/grounding 保持舊 contract。下一步先實作簡化 Abstractor output（free relationLabel、event/state/association），再做 prompt 與 persisted legacy relation/fact-kind mapping。
2. Step 7 尚未做：`server/llm/validation/relation.ts` 仍有 description/relationLabel literal checks、動詞/方向 heuristic、certainty 限制等。Parser 已允許改寫，但整個 ingest 的關係抽取仍可能被舊 relation validation 擋下；本階段不代表端到端語義品質升級完成。
3. Step 7 必須續查 self edge、association、state slot、inferred/disputed/planned state 的 Temporal View，以及必要的 Wiki/Retrieve/Browser 相容性；不得擴大 Query Parser/Storyteller 設計。
4. Step 8 需依新 Abstractor contract 繼續更新原有 fixtures/mocks，重跑 Typecheck、相關測試與 Build，並重新產生跨語言 contract/golden snapshot；本次的 fingerprint 只涵蓋 Step 1–3。
5. Quote 必須唯一定位，重複 quote 會 review。沒有新增訊息定位架構或多段 evidence schema。完整連續 quote 上限仍為 1000 字元，未加入 chunking。
6. Missing identity 採保守 unresolved；名稱只有 alias 線索時仍依賴 LLM。Semantic identity 判斷與 semantic text 忠實度沒有 deterministic 字串證明，也沒有二次 LLM 驗證。
7. 本次沒有執行真人模型語義品質評分、Baseline、A/B 或 Production re-ingest，符合規劃 non-goals。

下一個 Session 應 checkout 交接分支，先閱讀本報告與原計畫第 12–18 節及 Step 4–8；保留已完成 Parser/Matcher contract，再從 Abstractor Schema 開始。不要把本階段判定為整份計畫已完成。
