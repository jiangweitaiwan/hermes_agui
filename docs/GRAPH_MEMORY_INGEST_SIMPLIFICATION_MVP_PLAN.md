# Graph Memory Ingest Simplification MVP --- 實作計畫書

-   Repository: https://github.com/jiangweitaiwan/hermes_agui.git
-   Branch: main
-   日期：2026-12-12
-   執行者：Codex
-   建議存放：docs/GRAPH_MEMORY_INGEST_SIMPLIFICATION_MVP_PLAN.md

## 1. 目標與範圍

優先讓 Ingest 跑通，降低不必要的文字驗證及身分消歧阻力。接受暫時的 Subject 重複及同名誤合併風險，待累積真實資料後重新設計 Matcher。保留來源證據、結構完整性、namespace 隔離、持久化一致性及既有可恢復機制。

新版流程：Raw Source → Parser LLM → Minimal Validator → Identity Key Matcher（純程式）→ Relation Abstractor LLM → Wiki Merge → Publish → Embedding。

依序完成 Part 1、Part 2、Part 3；每部分完成必要回歸測試後再繼續。不新增 LLM Validator、不重構 Retrieve、不修改資料庫 schema、embedding 維度、token budget、retry policy 或部署基礎設施。

## 2. Part 1 --- Minimal Parser Validator

### 2.1 Quote 定位

修改 `examples/copilotkit/server/graph/parser.ts` 的 `parserCandidate()`、`resolveQuotePosition()` 及相關測試。統一定位規則：

  情況           新政策
  -------------- ----------------------------------------
  無有效匹配     SPAN_INVALID / rejected
  一個有效匹配   accepted
  多個有效匹配   accepted，選第一個有效位置
  人工指定位置   保留 correction，必須通過 validateSpan

保留 UTF-16 boundary、非空 quote、精確 substring 比對、sourceId、sourceVersion、quoteHash、position、attribution。第一個有效位置不代表 LLM 原本參考的位置；不再因重複 quote 產生 SEMANTIC_UNCERTAIN，不新增警告或人工流程。搜尋匹配時須避免無效 UTF-16 邊界，不可只因 indexOf 非負就跳過 validateSpan。

### 2.2 移除文字身分驗證

修改 `llm/validation/evidence.ts`（以下 server 路徑皆相對 examples/copilotkit/server/）。移除 `validateParsed()` 中 `identityIssues()` 呼叫及無用的 `identityIssues()`、`subsequence()`。不再要求 name、identity、alias 是 quote 的連續字串或符合固定括號格式；不再要求 component name 符合 subsequence。

修改 `graph/parser.ts`，移除 `s.quote.includes(parent.name)` 的阻斷條件。保留 parentRef 存在性、不可自指、不可循環及 grouping 一致性；若目前循環只在 Matcher 檢查，保留該檢查即可，不必重複實作。

保留 JSON Schema、quote 存在性、subject/narrative ref 唯一性、引用完整性、timeText 與 anchorRef 驗證、持久化完整性。不可將真正的結構錯誤改為 accepted。

### 2.3 Parser Prompt

修改 `llm/prompts/registry.ts` 的 v2-parser 規則：quote 仍須是精確原文連續字串並支持抽取內容，但不要求唯一位置。允許 name、identity、alias 語意正規化與根據上下文判斷 parent；禁止無來源支持的推測。Identity 優先使用穩定身分，不混入短暫事件、日期或版本。保留現有 schema、抽取上限及其他 narrative/attribute 規則。

例：原文「Alice 是 FeatureHub 的主要維護人。」允許 identity = `FeatureHub maintainer Alice`。Validator 不再以字串比對判斷語意正確性。

### 2.4 Part 1 完成條件

重複 quote、非逐字 identity/name、非括號 alias、parent name 不在 quote 均可通過；不存在的 quote、無效 correction、非法 schema/ref/time/parent 仍拒絕。測試 UTF-16 及重複位置選擇。Parser 不再因上述文字限制進入 needs_review。

## 3. Part 2 --- Identity Key Matcher

### 3.1 匹配規則

修改 `graph/subject-matcher.ts`：移除 alias candidate discovery、substring matching、person/system 同名特殊判斷、LLM disambiguation、selected candidate、allowCreate 及 semantic unresolved 分支。保留 parent-first 處理及 namespace 範圍。

``` typescript
const normalize = (s: string) => s.normalize("NFKC").trim().toLowerCase();
const identity = normalize(s.identity ?? s.name);
const identityKey = `${s.type}:${identity}` +
  (parent ? `:${parent.subjectId}` : "");
```

沿用既有 key 格式。identity 缺少時使用 name；正規化後不得為空。以 identityKey、type、parentSubjectId 精確比對現有 Subject：唯一匹配沿用 Subject ID；無匹配建立 Subject；若同一 key 對應多個不同 Subject ID，視為資料完整性異常，不任意合併、不呼叫 LLM。保留既有 deterministic subjectId、wikiPageId、sectionKey 生成方式及 component 共用 parent wiki。

同批次新增 Subject 必須立即加入匹配集合；多個 ref 指向同一 Subject 時累積 aliases，確保最終 publication 不遺失先前 alias。Alias 只作 metadata，不參與匹配。保留 canonicalName，不自動覆寫。缺失 parent、循環、ID 衝突仍須拒絕。

``` typescript
interface Match {
  ref: string;
  status: "matched" | "create";
  subject: Subject;
}
```

正常結果只有 matched/create。歷史 Artifact 不回寫。檢查所有 Match 消費端及測試，移除不再需要的 optional subject / unresolved 處理。

### 3.2 Compiler 整合

修改 `graph/compiler-v2.ts`：將 `resolveSubjects(parsed, existing, llm, signal)` 改為純 `matchSubjects(parsed, existing)`，保留 `subject_matcher` ingestStage、abort 檢查及錯誤正規化。移除 unresolved 阻斷。若 wiki revision 查詢僅用於 Matcher fingerprint，可移除；不可移除 Wiki Merge / Publish 所需的 revision 或併發保護。保留 graphSubjects(ns) 的 namespace 隔離及現有 transaction/lease/idempotency 機制。

### 3.3 Part 2 完成條件

相同 key 匹配、不同 key 建立、缺少 identity fallback、同名 person/system 直接精確匹配、不同 parent 不合併、同批次去重及 alias 累積均有測試。Matcher LLM 呼叫數必須為 0；非法 parent/重複 key 異常不得靜默合併。

## 4. Part 3 --- Integration & Compatibility

### 4.1 Attribution 放寬

修改 `graph/relation-abstractor.ts`，移除單純因 evidence attribution 為 `assistant_unverified` 而觸發 `ATTRIBUTION_UNCERTAIN / needs_review` 的阻斷。保留原 attribution 於 Edge 與 Evidence，不升級成 user_stated，不更改 attribution 判斷規則。保留 relation ref、state/event、temporal、integrity 驗證。清理無用 imports。此政策允許未經使用者確認的 Assistant 知識進入 Graph Memory，屬已接受的 MVP 取捨。

### 4.2 LLM Management

Ingest 活躍生成 Task 僅保留 v2-parser、v2-relations（不含 embedding）。v2-subject-disambiguation 不再呼叫，但暫留 registry、schema、prompt、已發布設定及歷史資料以保持相容。前端標示 Inactive / Deprecated，不新增複雜管理機制。確認舊 Published Config 正常載入，新的 ingest 不依賴 Matcher provider 呼叫。原 Matcher 為條件式呼叫，並非每筆都節省一次 LLM。

### 4.3 Inspector / Checkpoint

保留 source_admission、parser、subject_matcher、relation_abstractor、wiki_merge、publish、embedding 的現有 stage 邊界、Artifact、Raw JSON、Token Usage、錯誤資訊、Resume 與 retry 政策。Matcher 顯示 deterministic 結果，matched/create 數量可由 checkpoint 推導；無 LLM token usage，不偽造 provider attempt。

更新 Parser Validator Version、Matcher Algorithm Version，並使 Relation Abstractor 放寬政策也參與 checkpoint identity。檢查 `llm/validation/pipeline.ts`、`graph/stage-runtime.ts` 實際 hash 計算，不能只更新顯示 metadata。若目前只有全域 validator version，直接 bump 即可。新版本不得錯誤重用舊政策 checkpoint；依賴失效上游 artifact 的下游 checkpoint 同步失效。保留既有 source hash/version、namespace、task config、prompt hash 及 upstream artifact 驗證。對已 publish 的 job 不可因版本變更重複發布；沿用既有 embedding-only resume 與持久化冪等性。

### 4.4 舊 Job 恢復

優先沿用既有 Inspector Revalidate/Resume：舊 parser needs_review 若有完整 Raw Output，確認 source hash/version、artifact 歸屬及 schema 後，用新版 Validator 重新驗證，建立新版 identity 的 accepted artifact，再進 Matcher；不直接改舊 verdict、不強制接受、不任意修改 JSON。Raw Output 不存在或無效時重新執行 Parser。若現有 Revalidate API 有版本限制，只做必要相容調整；不可繞過 lease 或 job 狀態機。已完成 job 不批次重跑，不自動修改歷史 Graph。

## 5. 模擬案例

Raw Source：

``` text
Alice 是 FeatureHub 的主要維護人。
FeatureHub 使用 Redis。
FeatureHub 使用 Redis。
Alice 負責處理快取故障。
```

Parser subjects（示意）：

``` json
[
  {"ref":"s1","name":"Alice","type":"person","identity":"FeatureHub maintainer Alice","aliases":[],"quote":"Alice 是 FeatureHub 的主要維護人。"},
  {"ref":"s2","name":"FeatureHub","type":"system","identity":"FeatureHub","aliases":[],"quote":"FeatureHub 使用 Redis。"},
  {"ref":"s3","name":"Redis","type":"system","aliases":[],"quote":"FeatureHub 使用 Redis。"}
]
```

完整 Parser Output 仍須包含 narratives、stableAttributes 陣列。假設 namespace 已存在 system:featurehub：

  Subject      Identity Key                         Matcher 結果
  ------------ ------------------------------------ --------------
  Alice        person:featurehub maintainer alice   create
  FeatureHub   system:featurehub                    matched
  Redis        system:redis                         create

重複 quote 選第一個有效位置；Alice identity 不需逐字出現；Redis 使用 name fallback。Validator accepted，Matcher 無 LLM，繼續 Abstractor、Wiki Merge、Publish、Embedding。

## 6. 修改清單

  ----------------------------------------------------------------------------------------
  路徑（server 相對路徑）                              工作
  ---------------------------------------------------- -----------------------------------
  graph/parser.ts                                      Quote 定位、parent 文字驗證

  llm/validation/evidence.ts                           移除 identity/name/alias 文字驗證

  llm/prompts/registry.ts                              Parser prompt 對齊

  graph/subject-matcher.ts                             純 identityKey matcher

  graph/compiler-v2.ts                                 呼叫端、checkpoint input、型別

  graph/relation-abstractor.ts                         Attribution 不阻斷

  llm/validation/pipeline.ts、graph/stage-runtime.ts   版本與 checkpoint identity

  LLM Management / Inspector 前端                      最小相容調整

  相關測試                                             更新舊預期及回歸測試
  ----------------------------------------------------------------------------------------

實際前端路徑與其他呼叫端由 Codex 依最新 main 搜尋確認；不為符合清單而建立不必要檔案。

## 7. 驗收清單

-   [ ] Part 1：重複 quote、非逐字 identity/name、非括號 alias、parent name 缺失不阻斷。
-   [ ] Part 1：不存在 quote、無效 UTF-16/correction、非法 schema/ref/time/parent 仍拒絕。
-   [ ] Part 2：exact key match/create、name fallback、parent scope、同批去重、alias 累積。
-   [ ] Part 2：Matcher LLM calls = 0；資料完整性異常不任意合併。
-   [ ] Part 3：assistant_unverified relation 可發布且原標記保留。
-   [ ] Part 3：舊 config 正常載入；Inspector 正常顯示 deterministic stage。
-   [ ] Part 3：舊 parser raw 可重新驗證；舊 checkpoint 不被錯誤重用；resume 不重複 publish。
-   [ ] Document 與 Session ingest 端到端完成 Publish、Embedding（可用既有測試 fixture/provider mock；另記錄實際環境 smoke test 是否執行）。
-   [ ] 既有相關單元、整合、typecheck/build 測試通過。

不建立大型語意品質 benchmark，不以 Subject 去重精確度作為本次驗收門檻。

## 8. 已接受風險與限制

-   identity 字串變化可能建立重複 Subject；同名且缺 identity 可能錯誤合併。未來 Matcher 重構處理，不在本次新增 fuzzy matching 或 merge/split。
-   放寬文字驗證不代表語意已驗證；quote 存在不保證支持全部抽取內容。
-   重複 quote 的第一個位置可能不是原本語境；保留可追溯證據，但不保證定位唯一。
-   assistant_unverified 可進入記憶，保留來源標記但不保證真實性。
-   本計畫依已檢查的 main 原始碼制定，尚未修改或測試；前端、registry、checkpoint API 及持久化相依性需由 Codex 實作前核對。

## 9. 交付要求

按 Part 1 → Part 2 → Part 3 執行，維持小範圍變更。新增 `docs/GRAPH_MEMORY_INGEST_SIMPLIFICATION_MVP_REPORT.md`，列出實際修改檔案、測試命令與結果、LLM 呼叫變化、checkpoint 相容策略、舊 job 恢復方式、未完成事項及風險。更新 `CODEX_DEPLOYMENT.md`，記錄需要重新部署的服務及 smoke test 步驟；不新增 migration 或 CI/CD 架構。未經另行授權不執行 production deploy 或清除既有資料。

完成標準：一條簡單、穩定、可觀察、可恢復的 Ingest 管線，而非新的語意消歧系統。
