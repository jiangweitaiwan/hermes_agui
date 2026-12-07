# Graph Memory Ingest Quality — Step 1–8 MVP 實作報告

日期：2026-12-07（Asia/Taipei）
規劃：`docs/GRAPH_MEMORY_INGEST_QUALITY_PLAN.md`
起始程式基準：`1d9f35bd3466905971f3219296f64fe9a7c47b81`
已同步 main：`29fc046042c686cbf822518ddbaa3f1b577d66eb`（僅新增規劃文件）
Step 1–3 交接：`codex/graph-memory-ingest-steps-1-3` / `fe58e39e075657ed87a800ae2528cdec7fae4c82`
本次續作分支：`codex/graph-memory-ingest-steps-4-8`

## 本次完成範圍

依 MVP 原則完成 Step 1–8。Step 1–3 延續交接 commit，本次完成 Step 4（Abstractor Schema）、Step 5（Abstractor Prompt）、Step 6（Edge Normalization）、Step 7（Validation / Compatibility）及 Step 8（Existing Test Maintenance）。以下保留前三步設計說明，並記錄此次續作與最終驗證。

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

## Step 4：Abstractor Schema

`RelationOutputSchema` 繼續由 Provider、Runtime Validation、Schema Registry 與管理介面共用；Abstractor 傳給模型的 schema 也由相同 Zod schema 透過 `outputSchema` 產生。

| 欄位 | 舊 LLM output | 新 LLM output |
| --- | --- | --- |
| relation | 必填 Legacy Enum | 移除，由程式映射 |
| relationType | 選填 action/state/association | 移除，由 factKind 映射 |
| relationLabel | 選填 | 必填自由文字，保留既有 80 字限制 |
| factKind | event/state | event/state/association |
| narrativeRef / fromRef / toRef | 保留 | 保留 |
| description / stateProperty / certainty | 保留 | 保留 |

保留 strict object、96 edges、1000 字 description、stateProperty 命名限制及 reported/inferred/disputed。舊 output 的 relation / relationType 會被 strict contract 拒絕，不能讓舊 fixture 或自訂 prompt 默默混用。

## Step 5：Abstractor Prompt

直接更新 protected baseline，要求每條 Edge 具有獨立可理解的完整語義，保留 actor/action/target、原因、結果、版本、數值、否定、不確定性及 attribution，支援一般技術知識、架構關聯及 self edge。自由 relationLabel 不再被固定詞彙綁定。

區分事件、可比較的實際可變狀態、長期 association，以及計畫與已完成操作。建議與計畫（包含計畫中的狀態變更）必須使用 event，不進入 state slot。這是模型的語義分類責任；現有八欄 contract 沒有額外的 planned flag，沒有新增字詞分類器或第二次 LLM 呼叫。

移除 Bob 專用規則，改為通用來源支持的 actor attribution 規則。Description / relationLabel 可改寫，但不得新增無來源支持的事實；仍透過 narrativeRef 引用原文證據，禁止模型產生 source/database IDs、timestamps 或 hashes。

## Step 6：Edge Normalization

在既有 `relation-abstractor.ts` 使用少量 local helpers：

- 明確且保守的 exact label 對照（既有英文 legacy labels 與少量中文標籤）；無明確映射使用 related_to，完整保留 relationLabel。沒有大型 ontology 或語義分類服務。
- event → persisted event/action；state → state/state；association → event/association。association 的 persisted event 是既有 SQL contract 相容格式，不表示它是時間性事件。
- stateProperty 的 current_version / deployment_version 映射 deployed_version；其他合法值保留。只有 state 能提供 property，程式產生 fromSubjectId:property slot。
- Evidence、Event ID、Time、Attribution 沿用 normalized Narrative；不使用 ingest time 代替未知 event time。EventRef / AnchorRef、既有時間解析繼續使用原流程。
- 沿用既有 digest 與 semantic hash 的欄位順序，將 normalized relation、factKind、relationType 與完整 relationLabel 帶入；不重新計算任何既有 Edge ID。

## Step 7：Validation / Compatibility

`validateRelation` 保留 narrativeRef / endpoint 存在性、Narrative subject membership，以及 state/property 一致性。移除 description/label literal containment、因果固定中文語序、動詞 regex、nearestActor、整句否定/不確定性攔截與 reported-only gate。certainty 原樣保存；disputed 保持 disputed status。

Evidence 原文、UTF-16、source/version/hash、source revocation、namespace/ACL、publication integrity 與 assistant_unverified gate 保留。語義忠實度不能單靠字串證明，交由 protected prompt 約束；未新增 Reviewer/Judge。

必要相容性修正：

- Temporal current/history/as-of：只有 reported 且非 assistant_unverified、非 disputed，並具有可靠時間的資料才參與已確認時間比較。inferred/disputed 保留為 uncertain，不覆蓋確認狀態；有不確定候選時，既有 conservative view 仍可能將已確認候選一起標成 uncertain。
- association 不進 state slot、不作 event time anchor、不進 Net events 分組，也不透過 eventId 展開其他知識。V2 與 V3 retrieval 均保留舊資料缺少 relationType 的相容性。
- Self edge、free label、semantic description、certainty 透過既有欄位直接傳到 Retrieve/Browser。Wiki compiler、Parent/Child grouping、Query Parser 與 Storyteller prompt/schema 無需修改。
- Embedding Template/Model/Dimension/Fingerprint、Persisted Domain Schema 與 SQL Schema 均不變，無 SQL Migration。

## Step 8：既有測試維護

更新 relations fixtures/mocks 的新欄位，保留既有 evidence、ACL/revoke、namespace、persistence、retry/failed lifecycle 檢查。原本依賴移除的字串語義門檻的測試，改為檢查合法的 semantic rewrite 或仍有效的 identity evidence / foreign reference / narrative membership 失敗；不再宣稱字串 heuristic 能證明 actor、方向或語義忠實度。

在原有 ingest 測試檔補上兩個行為回歸案例，驗證新 mapping、self edge、unknown time、state aliases、certainty/status、assistant evidence 阻擋，以及 temporal/anchor 行為。既有 Net 測試另涵蓋 association self edge 發布與檢索，取消 event expansion 後只回傳三個 seed，而非原本包含 event siblings 的五筆。

沒有建立 Semantic Evaluation Dataset、Baseline 或 A/B。

## Step 1–3 修改檔案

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

## Step 4–8 修改檔案

以下除另註外以 `examples/copilotkit/` 為基準：

| 類別 | 檔案 |
| --- | --- |
| Schema / Prompt / Validation | `server/llm/schema/relations.ts`、`server/llm/prompts/registry.ts`、`server/llm/validation/relation.ts` |
| Normalization | `server/graph/relation-abstractor.ts` |
| Temporal | `server/graph/temporal-view.ts`、`server/graph/query-temporal-resolver.ts` |
| Retrieve / Net | `server/graph/v2-retrieval-store.ts`、`server/graph/structured-retriever.ts`、`server/graph/net-builder.ts` |
| 管理介面既有 safety corpus | `server/llm/prompt-regression.ts`、`server/llm/prompts/regression-v1.json` |
| 原有測試 / fixtures | `tests/graph-ingest-parser.test.ts`、`tests/document-retrieval.test.ts`、`tests/graph-v2.test.ts`、`tests/graph-v3-net.test.ts`、`tests/llm-validation.test.ts`、`tests/llm-validation-persistence.test.ts`、`tests/llm-validation-cloud.test.ts`、`tests/llm-review-contract.test.ts`、`tests/fixtures/graph-v2/model.ts`、`tests/fixtures/graph-v2/state-model.ts` |
| Repo 根目錄 contract / fixture | `hermes_agui/core/llm_task_contract.json`、`tests/fixtures/llm-control-golden.json` |
| 報告 | `docs/GRAPH_MEMORY_INGEST_QUALITY_REPORT.md` |

## Storage、Retrieve 與 LLM Management

Persisted Subject/Evidence/Event/Edge/Attribute/GraphData Schema、SQL tables、Embedding Template/Model/Fingerprint 設計均未變更，無 SQL Migration。Wiki 與 Retrieve 沿用既有格式，沒有修改其語義、Query Parser 或 Storyteller。Parent/Child Wiki grouping 仍由既有 compiler 使用正規化 grouping 與 matched Subject 決定。

Registry、Provider schema projection、Runtime validation、Parser schema description、管理 schema viewer/examples 已同步。沿用原有 task IDs、schemaVersion/validatorVersion 機制；更新 code task fingerprint 與 shared managed-release golden fixture。Baseline Prompt 的版本號仍為既有 `1`，Managed Prompt 沿用既有內容 hash 版本；未新增版本管理系統。

**部署須同步 Source 與 Python Host 的 code contract。** 舊 persisted managed release 會因新 baseline/schema fingerprint 不相容而被既有驗證拒絕，不能沿用舊 snapshot。依現有 fenced deployment 流程使用 `server/llm/control-cli.ts upgrade RUNTIME_CONFIG --apply` 升級 active release/draft。該流程保留 editable text；管理員須檢查並移除其中要求舊 position/grouping/timeExpression 或 literal semantic text 的自訂文字。Static mode 使用新 code baseline，不需額外選 Prompt。此 session 沒有執行任何部署或更新管理 DB。

## 最終驗證結果

- `npm run build`：通過，包含 `tsc --noEmit` 與 Vite production build；保留既有大型 bundle warning。
- `HERMES_PYTHON=$(command -v python) npm test -- --reporter=dot`：52 files，40 passed / 1 failed / 11 skipped；283 tests，248 passed / 1 failed / 34 skipped。
- 唯一失敗仍為交接報告記載的 `tests/llm-vertex-flow.test.ts`：native Python session 在 Graph Parser 執行前因缺少 `ruamel.yaml` 失敗（`ModuleNotFoundError: ruamel`）。預設 `.venv/bin/python` 不存在，改用系統 Python；沒有修改該測試或降低 assertion。
- 最後一次 Parser/Abstractor/Validation targeted run：2 files / 28 tests 全數通過。完整 suite 也包含既有 Wiki、Browser、V2/V3 retrieval、temporal、namespace/ACL/revoke、persistence 與 TypeScript/Python managed snapshot verifier。
- 兩個新增行為案例在 `fe58e39` 獨立 worktree 執行：2/2 失敗（舊 relation schema 拒絕新 contract；舊 temporal view 將 inferred 視為可比較），實作後 2/2 通過。
- `scripts/run_tests.sh tests/hermes_agui/test_managed_llm.py`：未完成；正式 test environment 未配置，runner provisioning 嘗試建立唯讀預設 home 的 `.hermes` 時失敗。未使用 bare pytest，未修改 Python dependencies 或使用者環境。
- `git diff --check`：通過。需要外部 PostgreSQL/GCS、Browser、live-provider 配置的 skipped tests 不宣稱通過；本次未做 live LLM、Production ingest、Baseline 或 A/B。

## 已知限制與部署後手動步驟

1. Semantic text、relation direction、actor attribution 與 planned/event/state 分類依靠模型遵循 protected prompt；確定性 validation 只證明結構與來源完整性，無法證明每個語義判斷都正確。沒有新增 LLM Reviewer 或品質評估。
2. 不會把既有 production memory 中已錯誤分類的 planned state 自動改寫。新資料由 prompt 將計畫分類為 event，保留原文證據。
3. 自由描述或 label 的不同表述仍可能產生不同 semantic hash；未新增 semantic dedup。Legacy mapping 僅涵蓋少量明確標籤，其他使用 related_to，完整 label 保留。
4. Quote 仍須唯一定位；重複/重疊 quote 會 review。Missing identity 仍採保守 unresolved，沒有向量 Subject Matcher 或多段 evidence 架構。
5. 不新增 SQL Migration、不重建既有 embeddings、不重新抽取 Production Source；舊資料與新資料可共存。未知時間不補 ingest timestamp。
6. 部署時同步 TypeScript Source、Python Host 的 code contract 與新 managed release。依既有 fenced 流程執行 `server/llm/control-cli.ts upgrade RUNTIME_CONFIG --apply`；此 session 未執行部署或管理 DB 更新。
7. Upgrade 保留 editable text，管理員須移除要求舊 relation/relationType、literal description/label，以及先前 parser position/grouping/timeExpression 的自訂指令。舊 snapshot 會被既有 fingerprint 檢查拒絕。Static mode 直接使用新版 baseline；維持原 Task IDs、provider/model assignment 與既有版本管理機制。
