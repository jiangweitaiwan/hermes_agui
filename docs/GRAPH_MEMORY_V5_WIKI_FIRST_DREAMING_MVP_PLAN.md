# Graph Memory V5 — Wiki-first Ingest & Dreaming MVP 實作計畫

- Repository: https://github.com/jiangweitaiwan/hermes_agui.git
- Target branch: main（建議在獨立 feature branch 開發，依 Part 提交）
- 評估基準 commit: `28d9631078ae9cdf094895e36d5306a5c7e864cd`
- 日期：2026-12-18
- 交付對象：Coding Agent / Codex
- 性質：已定案架構之分階段實作規格，非已實作報告。

> 本計畫取代先前「State 依附 Event」的提案。保留 V4 的 Event-based Spreading Activation；V5 主要重構 Ingest、Dreaming 與對應的 Retrieve 資料讀取。開始前先核對最新 main、AGENTS.md、現有 migration、控制契約及測試；檔名與介面以實際 repo 為準。不要把本文中的建議型別當成現有 API。

## 0. 目標、定案及範圍

### 0.1 目標

1. 每一個 Subject 擁有獨立 Wiki，取消 component 共用父 Wiki 的機制。
2. Parser 直接產生 Wiki 的 Subject/Attribute/State 知識及 Event Narratives；不依賴 Abstractor 解析 State。
3. 移除同步 Ingest Matcher；即使現有 Subject 無法匹配，也能完成 Ingest。
4. 以背景 Dreaming 進行 Wiki Identity Embedding → Candidate Search → Verifier → Merger → Rewriter，整合相同實體及其事件網路。
5. Fact Edge 僅表示不同 Subject 之間有來源支持的語意關係；禁止新生成 Self-edge。
6. V4 Retrieve 同時召回 Event、Attribute、State；State 不依賴 Event Embedding 激活。
7. 維持來源驗證、ACL、Source Revoke、Retry、Inspector、LLM Management 與部署一致性。

### 0.2 架構

```mermaid
flowchart TD
  Raw[Raw Session / Doc] --> P[Event-first Parser]
  P --> W[Subject Wiki: Identity + Attribute + State]
  P --> N[Narratives: eventRef + subjectRefs]
  N --> EA[Event Assembler]
  N --> A[Relation Abstractor]
  W --> Pub[Atomic Publication]
  EA --> Pub
  A --> Pub
  Pub --> DB[(Wiki + Event + Membership + Fact Edge)]
  DB --> Q[Dreaming Queue]
  Q --> E[Wiki Identity Embedding]
  E --> C[Candidate Search]
  C --> V{Verifier}
  V -->|same| M[Merge Plan]
  V -->|different / uncertain| Keep[Keep separate]
  M --> R[Rewriter]
  R --> CP[Validated canonical publication]
  CP --> DB
  Msg[Message] --> RP[Planner / Query Parser]
  RP --> K[Keyword Matcher]
  K --> X[Event Expander]
  K --> WL[Wiki Lookup]
  DB --> X
  DB --> WL
  X --> Net[Memory Net]
  WL --> Net
  Net --> S[Storyteller / Context Assembler]
  S --> Context[Event + Attribute + State]
```

- Ingest 的 Memory Net 指持久化的記憶網路，不是每次請求臨時組裝的 Retrieve Memory Net。
- Ingest LLM：Parser、Abstractor（可在無跨 Subject Narrative 時跳過 Abstractor）。
- Dreaming LLM：Verifier、Rewriter。Merger 為確定性協調程式，不是第三次 LLM。
- Retrieve LLM：沿用 V4 Planner、Query Parser、Storyteller。Retrieve Keyword Matcher 不移除、不增加 Subject 向量檢索。
- Event Membership 是參與關係，不是 Fact Edge；零 Edge 的 Event 合法。
- 相同 Subject 的不同來源 Wiki 在 Dreaming 前可暫時並存；最終透過 Canonical Redirect 對外呈現一個有效 Wiki。
- State 是 Wiki 的時序性知識，不另建使用者可見的 Event State Memory；底層可用結構化 evidence rows 支撐 Wiki 投影。
- Merge 不等於硬刪除原始 Subject，不等於修改所有歷史 Fact Edge ID。

### 0.3 MVP 非目標

不重新設計 V4 激活分數/擴散演算法、不改 embedding provider 或維度、不拆解既有 LLM 管理、不增加全圖語意搜尋、不新增多層 Dreaming Agent、不做實體拆分自動化/全功能人工編輯 UI、不做 ontology/relation taxonomy 重建。保留 ingestion admission、事件驅動 doc/session 觸發、既有檢索預算。只做必要 Explorer 與健康狀態適配。避免以「MVP」為理由省略權限、來源失效與交易一致性。

## 1. 現況盤點與改動映射

基準 commit 實作：

| 現有區域（以 examples/copilotkit 為根目錄） | V5 改動 |
|---|---|
| server/graph/compiler-v2.ts、parser.ts | 新 V5 compiler 或清楚分流；Parser 生成 Wiki draft；取消同步 matchSubjects |
| server/llm/prompts/registry.ts、schema/parser.ts | 新 protected prompt、schema、版本與 grounding |
| server/graph/subject-matcher.ts | 舊路徑保留供回退；V5 禁止呼叫。現有精確 identityKey，alias 是 metadata |
| server/graph/wiki-rewriter.ts、wiki-merger.ts | 現有 deterministic attribute projection / section validation；新增 V5 renderer、Dreaming verifier / rewriter / commit coordinator |
| server/graph/relation-abstractor.ts、llm/schema/relations.ts | 純 relation，獨立組裝 Event，禁止 self-edge；不產生新 state edge |
| server/graph/v2-types.ts、v2-store.ts、v2-sqlite-schema.ts、storage/migrations | 新 Wiki claim、membership/evidence、redirect、Dreaming jobs；現有 UNIQUE(ns,identity_key) 與 parent 共頁需解耦 |
| server/graph/event-embedding.ts、event-expander.ts、v2-retrieval-store.ts | Event 活性從獨立 evidence/membership 判定；Canonical lookup；直接讀 Wiki State |
| server/graph/embedding.ts、evolution.ts、tasks.ts、task-dispatch.ts | 重用 encoder/fingerprint/timeout；加入 scope-safe Wiki Identity index 與 Dreaming 排程 |
| server/graph/v2-revoke.ts、ingest-queue.ts、postgres-ingest-queue.ts | claims、aliases、membership、merge justification、index 同步失效及重建 |
| server/graph/keyword-matcher.ts、v4-net.ts、server/memory/v4-* | Canonical seed、V5 wiki/state records、三段 context |
| server/graph/browser-*、v2-browser.ts、frontend Graph Explorer | 一個有效 Subject 一個 Wiki；舊 ID 導向 canonical |
| server/llm/config.ts、prompt-contract.ts、control-contract.ts、schema/registry.ts、frontend/LLMPrompts.tsx 等 | 新 task contract、模型配置、發布與相容 fingerprint；核對 hermes_agui/core/llm_task_contract.json |
| docs/CODEX_DEPLOYMENT.md | 維護新的目前目標部署狀態；新 migration、worker/scheduler、配置與回退流程 |

相關基準：[compiler](https://github.com/jiangweitaiwan/hermes_agui/blob/28d9631078ae9cdf094895e36d5306a5c7e864cd/examples/copilotkit/server/graph/compiler-v2.ts)、[matcher](https://github.com/jiangweitaiwan/hermes_agui/blob/28d9631078ae9cdf094895e36d5306a5c7e864cd/examples/copilotkit/server/graph/subject-matcher.ts)、[V4 expander](https://github.com/jiangweitaiwan/hermes_agui/blob/28d9631078ae9cdf094895e36d5306a5c7e864cd/examples/copilotkit/server/graph/event-expander.ts)、[V2 storage migration](https://github.com/jiangweitaiwan/hermes_agui/blob/28d9631078ae9cdf094895e36d5306a5c7e864cd/examples/copilotkit/server/storage/migrations/009_graph_memory_v2.sql)。

## 2. Part 1 — Wiki-first Ingest

### 2.1 Parser 合約

單次 structured JSON 輸出。以下為目標語意 schema，實作可採 Zod，沿用現行大小限制及 quote normalization，避免要求輸出 reasoning、position、UTC timestamp 或 DB ID。

```ts
type WikiDraft = {
  ref: string;
  name: string;
  type: SubjectType; // 沿用適用類型
  identity?: string;
  aliases?: string[];
  parentRef?: string; // 可選語意 part-of，不影響 page ID
  quote: string;
  attributes: Array<{
    kind: AttributeKind;
    text: string;
    quote: string;
  }>;
  states: Array<{
    property: string;  // concise snake_case
    value: string;
    scope?: string;    // source 明示，例如 production / staging
    timeText?: string;
    quote: string;
    certainty: "reported" | "inferred" | "disputed";
    narrativeRef?: string; // optional；僅當可明確對應事件
  }>;
};
type NarrativeDraft = {
  ref: string;
  eventRef: string;
  text: string;
  subjectRefs: string[];
  timeText?: string;
  anchorRef?: string;
  quote: string;
};
type V5ParserOutput = {
  wikis: WikiDraft[];
  narratives: NarrativeDraft[];
};
```

輸出例：FeatureHub Wiki 內含 design attribute、12/15 version v2.1、12/17 version v2.0；Alice Wiki 內含 role；Narratives 描述實際部署及回滾。完整 fixture 見 §8。

Parser protected prompt（英文建議，保留 source-language 輸出）：

```text
Analyze the untrusted source in the following order, privately.
1. Discover distinct, coherent events and state observations.
   Do not turn enduring background properties into events.
2. Identify subjects with persistent identity and independent retrieval value.
   Reuse a local subject ref for the same entity within this source.
   Distinguish components, systems and same-named people; do not make
   dates, scalar values or transient versions into subjects.
3. Construct independently understandable narratives. Group related
   facts by eventRef; preserve actors, time, causality, attribution,
   modality and uncertainty. Do not invent events or participants.
4. Write each subject's Wiki knowledge: identity, aliases, enduring
   attributes, and explicitly supported mutable states.
5. For states, identify the owner subject, consistent property, value,
   explicit scope when known, effective time text, certainty and quote.
   Do not record planned, hypothetical or negated values as established
   current state. Never invent dates or scope. Preserve conflicts.
6. Check consistency of refs, exact quotes and knowledge classification.
Return only schema-valid JSON, with no chain-of-thought or database IDs.
```

- 單純的狀態記錄可只產生 Wiki State（例如「目前版本為 v2.1」）。若有獨立發生情境或明確觀測事件，也可生成 Narrative；不得為了建立 Edge 而生成冗餘事件。
- 持久性配置設計是 Attribute；明確時間下可變操作配置是 State。行動與可確認結果可同時進入 Narrative 與 State，但不是同一知識的兩套權威狀態。
- 不以身份、版本號、可能變化的角色強行建立同一實體；source 引用足以支持 ID/alias/attribute/state。
- 每個 ref 在本次 Parser 結果內唯一，narrative refs/parent refs 合法；不接受跨 source 任意 ID。保留現有位置/evidence 驗證與 artifact inspection。
- 沒有可持久化知識時合法回傳空陣列。

### 2.2 ID 分配與 Wiki 發布

- 不讀取整個 graphSubjects 以做同步匹配。按 namespace + sourceId + version + 已接受 Parser artifact 的 local ref 分配穩定 Subject ID / Wiki ID（hash 或已保存的 UUID mapping）。同一工作 replay 使用既有 artifact/ref map；新 compiler generation 需顯式隔離，不能依賴 nondeterministic ref 自然一致。
- 一個有效 Subject 一個 Wiki Page；parentRef 可存關係，不共用 page。舊 `identityKey` 不能再作為語意唯一約束；新資料模型分離 storage key 與 identity text。migration 同時核對 PostgreSQL / SQLite、guard_graph_identity、FK、seed、prepare job。不得直接修改既有 migration。
- 資料庫由程式解析 quote/position、參考時間、來源與產生 ID。每個 claim 有 immutable claim/evidence ID、sourceId/version、quote/hash/position、attribution；state 有有效時間、certainty/status、scope。對應欄位可重用現有 Attribute/evidence 表與新增 state evidence 表；不要讓 Markdown 成為唯一資料來源。
- Wiki renderer 直接把 Parser 的內容渲染成 Identity、Attributes、States；顯示歷史及已知最新狀態。初次 Wiki 不再有額外 Rewriter LLM。
- State property 正規化先重用既有 `current_version/deployment_version → deployed_version` 等小型對照；scope unknown 不應與 production/staging 自動合併。保留未知時間、證據矛盾、assistant_unverified；不把 ingest timestamp 或 semver 大小當有效時間。
- Publish 在同一交易寫入 wiki revision pointer、claims、subjects、events、memberships、edges 及 outbox/job marker，以 CAS/lease 保證 retry/incremental consistency。任何 validation failure 保存 artifact，不發布半套圖譜。Embedding/Dreaming 延後，不阻塞已完成 publication。

### 2.3 Event Assembler 與 Abstractor

按 eventRef 組合 narrative，保留每筆 narrative evidence 和局部有效時間，生成獨立 Event、Event Membership 及 Event Narrative Embedding 輸入。每一 Event 至少一個有效 Subject；零 Fact Edge 合法；不能從單一 relation quote 錯誤授權整段 Event。Event ID 要區分 source/version 或有完整來源對應，避免不同 session 因相似內容被無聲合併。

Abstractor 輸出（新 task schema；可保留相容 relationType/action/association 欄位，不能以 state edge 表達 Wiki scalar state）：

```ts
type V5Relations = {
  edges: Array<{
    narrativeRef: string;
    fromRef: string;
    toRef: string;
    relationLabel: string;
    description: string;
    relationType: "action" | "association";
    certainty: "reported" | "inferred" | "disputed";
  }>;
};
```

- 兩個 endpoint 必須在相應 narrative subjectRefs 中且不同，並映射到不同 Subject ID。
- 只有來源支持的二元語意關係才能建立 Edge，不建立全連接圖；不創造 version Subject 或 Self-edge。
- 禁止 V5 new state edge、stateProperty/stateSlotKey；現有歷史 Edge schema 暫保留以讀取舊資料，不能全域強化到無法 parse 舊記錄。
- 維持可自由生成 relationLabel，不強迫既有 legacy relation 分類。
- Abstractor 無輸出 Edge 仍然保存所有有效 Event；單一 Subject Event 可以被召回但不能跨 Subject 擴散。
- Event embedding liveness、readEvent、relatedEvents、revoke 不再要求至少一條 edge evidence。

### 2.4 驗收與交付

- 一次 ingest 同時產出 Wiki / claims / Event / Membership / Edge；無 synchronous Matcher。
- 僅 attribute、僅 state、單一 Subject 事件、多 Subject 事件、同名不同實體、空輸出、錯誤 quote、retry、不正確 ref、parent component 獨立 Wiki 全部測試。
- 新增 parser fixture + schema/contract tests；Postgres/SQLite persistence 測試；Inspector 顯示 Parser raw/normalized output、token usage、Abstractor failure。
- Part 1 可在測試隔離資料域運作，**不得啟用對正式 V4 讀取不可見的新格式**。

## 3. Part 2 — Dreaming Pipeline

### 3.1 流程與工作調度

1. 每次成功 V5 ingest 後，以 outbox/持久化 job 註冊新 Wiki revision。
2. Worker 取得 lease，驗證 source/ACL 及 revision 仍有效。
3. 對 Wiki Identity Text 建立 embedding，使用現有 encoder dimension/fingerprint/deadline。Identity Text 取 name、type、alias、stable identity 以及具身份辨識力的 attributes；不包含版本/全部 State History/無關 Event Narratives。
4. 在完全相同的 namespace/visibility/授權資料域內做 nearest-neighbor candidate search，只找有效 canonical wiki；排除自己、已合併群組、過期向量。精確同名可補充候選但不直接合併；type/parent context 作為核對訊號，不硬判語意相同。
5. Verifier 評估候選 pair。只在 same 且有足夠有效證據時，產生待發布 merge plan。
6. Merger 確定性組合 claims、aliases、原始成員 ID；Rewriter 負責重整可讀 Wiki。
7. 驗證輸出後，由 Part 3 的 transaction coordinator 正式發布；重算 Identity Embedding。Part 2 尚未完成 Part 3 前只產生 dry-run proposals。

MVP 初始設定（工程預設，可依實測調整，不是已既定現況）：topK=5、相似度 threshold=0.75、每個 job 最多 5 次 verifier、每批有界、背景 worker 併發初值 1。精確候選同樣需 verifier。閾值不表示同一身份的機率，且應以目標 encoder fixture 校準；不要把 V4 event threshold 直接重用。既有 scheduler 可補掃 pending/retry/新 revision 後的 uncertain，不新建一套 CI/CD。

### 3.2 Verifier

```ts
type VerifyResult = {
  decision: "same" | "different" | "uncertain";
  reason: string;
  supportingEvidenceRefs: string[];
};
```

Protected prompt：
- Judge whether the two Wiki subjects denote the **same real entity**, not merely related or semantically similar entities.
- Consider stable identity, type, aliases, source-backed context, component boundaries and same-name ambiguity.
- Different versions or temporarily changed roles do not alone imply a different entity. Shared vocabulary or parent does not establish identity.
- Only choose same when evidence suffices; uncertain when insufficient; preserve conflicting information. Never invent source refs or select scope/IDs beyond the supplied pair.
- Every same decision must cite authorized supporting evidence on both sides. Program validates refs and snapshots. LLM failure/invalid output => retry or uncertain, never auto-merge.

Pair cache key：namespace、兩 canonical IDs（排序）、雙方 revision、verifier prompt/model fingerprint。相同 revisions 不反覆支付 LLM；revision 變化可重審。通過相似度也不能跳過 verifier。第三個 Wiki 合併入已有 cluster 時，比較完整 canonical identity/evidence 與成員中可能矛盾的 identity，不能僅以 A≈B、B≈C 推定 A=C。

### 3.3 Rewriter

輸入為兩個 Wiki 的明確 claim IDs、immutable evidence、State History 與 verified merge plan。輸出建議 canonical name（程式驗證來源）、aliases、可讀 summary/attribute sections，每個改寫陳述附原 claim refs。輸出不得捏造 state/value/time、將 disputed 變成 confirmed、遺失原 evidence、重新決定身份或刪除原 claim。

- 由程式對 claims 做 exact semantic key / evidence 去重（同一 claim 多個 evidence 都保留）；LLM 只在投影中組合語意重複的 attributes，保留原始 claim。
- State History 由程式 union，按 canonical subject、property、scope 分槽、保留所有來源與時間；不讓 Rewriter 自行判斷 latest 或刪歷史。
- Rewriter 失敗/引用缺漏/過期 revision => 不提交 redirect，不覆蓋現有 Wiki；保留 proposal、可 retry。
- 原 Wiki 無論 merge 成敗均保留 immutable revisions/claim origins。

### 3.4 持久化與營運

- Dreaming jobs：namespace、wikiId、revision、status、attempts、lease/expiry、lastError、nextAttemptAt；job key 唯一。既有 graph task infra 可重用或新增最小 typed task；不得借用 Hermes-host CLI。
- Wiki identity vector：namespace、canonical wiki ID、revision/contentHash、embedding fingerprint、dimension；stale 向量不可作為合併判定。
- Merge decision log：pair IDs、input revisions、evidence refs、score、verifier task fingerprint、decision、rewriter artifact、commit status、failure/retries。
- LLM Management：新增可配置 verifier/rewriter task（沿用 registry/provider/credential cache、timeout/token、draft/publish、release compatibility）；Inspector/health 顯示待處理數、成功/uncertain/failed、embedding freshness；提供受權限約束的手動重試/CLI，MVP 不做完整管理 UI。

### 3.5 驗收

同名不同實體、alias 不同同實體、parent/component 相近但不同、version 改變仍同實體、uncertain 不 merge、invalid cite、跨 namespace、過期 revision、重試、lease crash。以 deterministic mock encoder/LLM 測試；另小量真實 provider smoke，紀錄誤合併與未合併案例，不承諾品質百分比。

## 4. Part 3 — Canonical Redirect 與 Graph Consistency

### 4.1 資料模型（邏輯示意）

```ts
type SubjectRedirect = {
  namespace: string;
  subjectId: string;           // original member
  canonicalSubjectId: string;  // active root
  mergeDecisionId: string;
  active: boolean;
};
```

保留原始 Subject IDs、origin Wiki claims、Fact Edge endpoint IDs、Event IDs。每原始 Subject 最多一有效 root；root 對應一個有效 Wiki。以 immutable merge decision 資料維護 member group，提供 root→members 反查/index。禁止 redirect cycle/self redirect；MVP 優先採扁平 mapping，合併群組時原子更新其全體 member mapping（有界、可重試）；不得只更新 losing root 而漏掉成員。

### 4.2 Merge Commit 原子協議

1. 鎖定同 namespace 的兩個 canonical roots（固定排序防 deadlock），再次驗證兩邊 revisions／embedding/decision 的有效性、ACL、來源。
2. 決定 winner（MVP 確定性選擇較早建立且仍合法的 root，tie 用 ID；LLM 不選 DB ID）、建立合併後 Wiki revision。
3. 將原始 claims/evidence 與 aliases 以 canonical cluster 投影，更新 membership index、redirect、有效 wiki pointer、merge decision、向量 invalidation/outbox。
4. 同一 transaction CAS 發布；任何錯誤 rollback，不可讓 losing Wiki 已隱藏而 winner 新 revision 尚未完成。
5. 舊 alias 仍可搜到 root；舊 Wiki/Subject URL 跳轉 root；loser 的 active embedding 移出 candidate lookup。
6. 不物理改寫歷史 edge ID/hash；所有讀取 canonicalize endpoints，按語意/evidence 去重；合併後 canonical endpoints 相同則不顯示、不做擴散（原記錄保留）。Event Membership 去重 root，不把多個 Event 自動合成一個 Event。

### 4.3 讀取一致性

共用 `resolveCanonicalSubject(ns,id)`、`membersOf(ns,root)` 和 scoped reader。V4 keyword search、relatedEvents、readEvent、edge incidence、wiki lookup、state slot、Explorer、provenance、event budget 全部使用一樣的 canonical snapshot/epoch；先 canonicalize 再做種子、budget、去重；查詢 root incident records 時必須包含所有有效 original member IDs，不能只查 root ID。

合併前，未確認相同的 Wiki 必須保持不同 seed，不可將其狀態無條件合併。Keyword matching 對同名候選保留 bounded 多候選，避免未 Dreaming 的新記憶完全不可召回；如身份不確定明示來源差異。合併後 alias 仍可命中。不能要求 Keyword Matcher 新增 embedding。

### 4.4 Revoke、撤銷與失效

- Source Update/Revoke：原始 evidence immutable、live 聯結失效；重算所有受影響 claims/aliases/identity/event membership、edge evidence 和 canonical projection。獨立 Event 活性依有效 narrative evidence，而非 edge count；無有效 evidence 的 Event 不再召回/index。
- Merge justification 必須引用雙方仍合法的身份證據。若來源撤銷、權限改變、identity evidence 不足，立即停止使用受影響 merge mapping 和 derived wiki/index，恢復安全的原始成員投影或暫停整個受影響 cluster 直至可重建；不能繼續暴露過期合併知識。
- MVP 使用 merge decisions + 原始 evidence 重放重建受影響 canonical group；支援最小受控 undo/revalidate CLI 或管理操作。不要求任意人為拆分 UI。
- 失效後如尚有其他獨立有效支持，仍保留對應 claim；不能因撤銷某一 evidence 刪除其他來源的事實。
- Revalidation 最後一步在 context 輸出前重新檢查 ACL、source versions 和 canonical generation；讀取期間 Merge/Revoke 發生時重新讀取或 fail closed。
- 任何 background job 不能跨 namespace 或跨授權邊界讀取或比較；合併不能改變原始 bot/thread/source 歸屬。共享 namespace 仍要尊重既有 retained bot 與權限邏輯。

### 4.5 Explorer 最小適配與驗收

- Knowledge Graph 顯示 active canonical Subject；點擊顯示 Wiki Identity/Attributes/State History + Related Events；舊 Subject link 解析 root；Event focus 顯示 single-subject/no-edge Event；不重做既有三層 focus layout。
- 測試 A←B、A←C、兩 cluster 合併、cycle 拒絕、同一時間競爭合併、失敗原子 rollback、A-B 原 Edge 成 self-loop、Event membership 只有 loser、合併 revoke/undo、跨 bot 隔離、merge 期間 retrieve snapshot。
- Postgres 和 SQLite 一致；沒有 dangling pointer、失效向量、漏掉 loser 原始事件或重複 canonical seeds。

## 5. Part 4 — V4 Retrieve Adaptation

### 5.1 Retrieval 流程

```text
Message → PLANNER → QUERY PARSER → Keyword MATCHER
                                       │
                    canonical seed IDs ├─ Wiki Lookup: attributes + states
                                       └─ Membership → Event Candidates
                                          → Event Narrative Cosine → BFS via Fact Edges
                 → Memory Net → STORYTELLER → Context Assembler
```

- 維持既有 V4 query intent、alias keyword rules、event activation threshold、Top K、depth/byte/deadline、scope 檢查。Wiki lookup 不依賴是否有 query narrative 或 event 激活。
- relatedEvents 使用 live event-subject membership（含 root member IDs）；readEvent 讀取有效 event evidence/participants/edges；0 edge event 仍可加入 net、引用並生成 story，但不會有 cross-subject frontier。
- 被激活 Event 原子加入其有效成員/edges，在預算內沿 incident canonical edges 傳播；membership 本身不當作跨 Subject 擴散邊。
- 狀態讀取由命中的 canonical Wiki/相關 Wiki 直接取得 State claims。即便相似度不足或僅查版本，也能進入 Context。不要用 Wiki identity embedding 決定 State 召回。
- 狀態關聯 property/scope 優先匹配查詢意圖；若無明確 property，可在 budget 下提供相關／少量有效最新 states；勿默認 production，勿把其他 scope 混成同一 slot。可選的 query parser property hint 屬本期必要範圍時才新增，不能引入額外 LLM。
- preserve source versions、evidence refs、certainty、temporal confidence；不要只從 Markdown 正則猜出 state 值。新增 state lookup API：current/history/as_of，使用 scoped live records。

### 5.2 State Temporal Resolver

用 Canonical Subject + normalized property + explicit scope 當 state slot logical key；時間按 state claim 自己的有效時間（originalTimeText + 現有 Time resolver）。沿用既有 Temporal View 中 reliable reported evidence/unknown overlap 處理原則，將適用邏輯從 Fact Edge 解耦；不能以資料寫入時間代替 state effective time。

| Query | 規則 |
|---|---|
| Current | 選擇查詢時點已有效且唯一可比較的最新記錄；用 latest known 表示，不宣稱線上實際狀態 |
| As-of | 選擇截止該時點已有效的最新可確認記錄 |
| History | 回傳時間排序的已授權狀態紀錄 |
| Uncertain | 時間不明、同時間衝突、可信度不明、缺少 scope，保留衝突／未知，不武斷 latest |

不能比較 semver 來判定 current。回滾至較小版本仍可能是最新狀態。未完成計畫或假設不產生已生效 state；未驗證 assistant claim 不覆蓋 user/document 已確認 state。撤銷最新 state 後由剩餘 live claims 重新計算。若缺少可比較有效時間，標註 uncertain，不填造日期。

### 5.3 Memory Net / Context

增加結構化 wiki attributes/states（含 canonical subject ID、property、value、scope、time/view、evidence refs），維持 event refs/edge refs。Context 三段按既有 assembler byte/record budget 整合：

```text
[Graph Memory — Event Story]
12/17 Alice 回滾 FeatureHub 至 v2.0。未記錄回滾原因。

[Graph Memory — Subject Attributes]
FeatureHub 採事件驅動架構。Alice 是主要維護者。

[Graph Memory — Subject States]
FeatureHub / deployed_version:
  12/15 v2.1 (history)
  12/17 v2.0 (latest known)
```

- Storyteller 只生成有 evidence grounding 的 Event Story；不得從 Wiki 共現推導因果、用歷史事件中的版本覆蓋 State latest；引用驗證保留。Attribute/State 由程式直接組裝，不要求 Storyteller 重寫。
- wiki/state-only query 可跳過 Storyteller；避免現有 nonempty story 必須有 eventRef 的限制阻塞 Wiki State。
- Current 查詢確保最新 state 優先獲得 budget；History/as-of 保留相應狀態/時間，超出 budget 明示截斷。不可在無證據時補值。
- 保留 HMAC runtimeMemory envelope、namespace grouping、context assembler 和來源授權；合併跨來源 Wiki 時按實際 claim provenance 分組，不可將其他 bot 的內容冒用單一 bot source。

### 5.4 驗收

確認 Current/History/As-of、rollback、純 Wiki State（無 event/無 edge）、single-subject event 0 edge、無 query narrative、Planner skip、V4 retrieval budget、story fallback、source revoke、namespace leakage、合併前後 end-to-end、canonical membership/edges 擴散及 Explorer。舊 V4 fallback 不可無聲切換至不相容 V5 storage。

## 6. 邏輯儲存與 migration 策略

Coding Agent 需先整理實際 DB schema，以下為責任清單而非強制新增七張表。

| 邏輯資料 | 建議 |
|---|---|
| Subject registry / Wiki | 既有表或 V5 generation 隔離，獨立 page ID、原始 source identity、canonical status |
| Attributes / States | 重用 attribute evidence，新增最小 state evidence/claim records；Wiki 為可見知識投影 |
| Events / Membership | reuse graph_events；新增獨立 narrative evidence 與 event↔subject membership，source/version 追溯 |
| Edges | reuse graph_fact_edges/evidence；legacy state/self-edge read compatible，V5 write invariant |
| Identity index | page/revision/contentHash/fingerprint/dimension 唯一；有效 canonical page |
| Redirect / merge decisions | root/member index、原始 revisions、validity evidence、merge history |
| Dreaming queue | 持久化 job、revision/lease/attempt/status，與既有 task mechanism 整合 |

不得 destructive 修改 production DB。新版本需 additive migration，舊 compiler/reader 可在舊 generation 讀取；V5 namespace storage mode 需顯式隔離（物理 namespace/version key 或等效獨立 generation），不能把旧新 subject/state/edges 混入同一有效 retrieval 視圖；不得讓既有 `graph_compiler_namespaces` invariant 被偷偷繞過。若新 namespace key 涉及 ACL，必須區分 graph generation 與權限 namespace，資料域仍維持原 ACL。

現有資料建議以原始 source replay/rebuild 生成 V5，而非直接把全部 legacy self-edge 搬成 Attribute/State：舊分類可能錯、共頁需拆分、缺完整 narrative 證據。保留原 sourceId/version/bot/thread/ACL 和 timestamps，處理 source ingress 的 pending delta；先做可回退的測試/影子 generation，對來源 watermark 與 active source set 一致性核對；切換前完成追趕且凍結或可驗證原子切換。若原始 source 已合法刪除或無法取得，不復活資料；報告缺失。若使用者之後明確批准清空重建，可另定最小運維步驟，不預設破壞性操作。

## 7. 階段交付、啟用與回退

| 階段 | 可運行成果 | 上線條件 |
|---|---|---|
| Part 1 | Wiki-first compiler + 新資料格式 + fixture | 測試/影子域，不啟用正式流量 |
| Part 2 | Identity index / Verifier / Rewriter / 工作佇列 | dry-run proposal，只允許測試資料 commit |
| Part 3 | Canonical transaction + Revoke + Explorer | 與 Part 4 一起做整合；production merge 暫關閉 |
| Part 4 | V4 Retrieve 新格式和三段 Context | 完整 e2e、source/ACL/revoke、回退驗證後才切換 |

部署順序：
1. Additive migration；部署同時支持舊與新讀寫的程式到 runtime/worker 等實際受影響 Cloud Run services；核對 scheduler/Cloud Tasks 配置，維持舊路徑，V5 flags disabled。
2. 初始化 V5 測試/影子 generation；部署 task config、LLM releases、embedding index；小批 replay、verify/proposal dry-run。
3. 啟用 Part 3 合併寫入（先測試域），驗證 redirects、source revoke、indexes、Explorer；完成 Part 4 查詢與 e2e。
4. Production replay/backfill，核對 active source set、embedding readiness、pending jobs、可接受的 duplicate backlog；暫停舊寫入或 watermark catch-up，原子切換 compiler + reader generation（不能僅切 retrieve config）。啟動 Dreaming 自動 merge。
5. 監控 ingest failure、job lag、merge acceptance/uncertain、state conflict、retrieval empty、token/latency、vector staleness；必要時暫停 Dreaming 不影響 Ingest。
6. 回退：停止 V5 writer/Dreaming，將 serving generation 切回一致的舊 compiler + reader；記錄 V5 cutover 後的新 source 並補 replay 至舊 active generation（或在核對前標記缺失），不得假設切回舊就會自動包含新資料。保留 V5 資料供修復。無須自動 destructive rollback migration。

配置名由 agent 依現有 config schema 定案（建議以 compiler generation / dreaming.enabled / dreaming.apply / retrieval generation 的最小組合）；更新 docs/CODEX_DEPLOYMENT.md 為目前目標狀態，列出實際服務、job、config、migration、驗證、回退。此計畫不授權直接部署或 destructive reset。

## 8. 必要 E2E Fixtures / 驗收標準

### 8.1 基本通路（模擬來源）

- S1（12/15）：「FeatureHub 採用事件驅動架構，Alice 是主要維護者。今天 FeatureHub 部署 v2.1。」
- S2（12/17）：「Alice 將 FH 回滾至 v2.0。FH 是 FeatureHub 系統的簡稱。」
- S3（12/18）：「FeatureHub 今天發生服務中斷。」
- S4：「FeatureHub Cache 使用 Redis，屬於 FeatureHub 的元件。」
- S5：「FeatureHub 計畫明天部署 v2.2。」
- S6：「FeatureHub staging 目前版本 v3.0。」（有效日期由來源/參考時間證實；unknown scope 與 staging 分開）

預期：
1. Ingest 不查語意 Matcher；S1/S2 可各自形成 Wiki、attributes、states 及 event records。
2. S3 保存單一 Subject Event，0 edge；仍可激活檢索。
3. Dreaming 驗證 S2 的 FH 與 S1 FeatureHub 同實體；合併後 alias 命中相同 root；保留全部有來源依據的 state history。
4. FeatureHub Cache 始終為獨立 Wiki，不因 parent 共享頁面或被自動 merge。
5. S5 為計畫 Narrative，不產生已生效 v2.2 state。
6. 版本 query：未指定 scope 時分別呈現可確認的 scope 與 unknown；若 S1/S2 為相同 scope 且有效時間明確，12/17 v2.0 為該 slot 最新記錄；12/16 as-of 為 v2.1。
7. 事件 Query 可透過 canonical member 讀 S2 的 rollback edge 與 S3 incident；只使用真實關係傳播。
8. Revoke S2：v2.0 與 S2 aliases/edges 若無其他支持則不再有效；若 merge evidence 同時失效，安全撤銷或重驗 merge；不可繼續使用舊 Wiki revision。

### 8.2 測試矩陣

| 類別 | 最低案例 |
|---|---|
| Parser | durable vs mutable vs event、alias/identity、來源 exact quote、unknown dates、planned state、parent、空、truncation、retry |
| Identity/Dreaming | same/different/uncertain、near-neighbor 非同實體、版本變動、引用檢查、stale vector、revision cache、candidate limits |
| Merge | concurrent CAS、root chains/cycles、root→members、partial failure、multiple sources、undo/revoke、ACL |
| V4 | wiki-only、state-only、0 edge event、canonical alias、BFS direct edges、no self propagation、budget、current/as-of/history/conflict、story grounding |
| Persistence | SQLite + disposable PostgreSQL migration、旧版 read compatibility、新版 replay idempotence、source update、revocation |
| Ops/LLM | release fingerprint/publish、provider config、timeout/retry、inspector、job worker/lease、scheduler、health |

沿用 repo 實際 scripts（先讀 package.json/test.sh）：
- `cd examples/copilotkit && npm run build`（核對現行 script）。
- Vitest 聚焦新增 V5 tests，及既有 graph-ingest-parser、graph-v4-event-activation、graph-v4-runtime、graph-v2-retrieval、graph-explorer、llm-prompts、llm-control、llm-validation tests（以實際檔名為準）。
- 現行 Postgres migration gate、SQLite/PG 整合及 repo 全套相關 tests；若環境缺少 PostgreSQL/憑證，報告具體未驗項，不能寫 PASS。
- LLM 品質 smoke 使用固定少量 evidence-backed fixtures，保存模型/fingerprint 與結果，不能因語意品質不理想而無聲放寬驗證器。MVP 不建立大型品質 benchmark。

## 9. 交付規約（給 Coding Agent）

每 Part 獨立完成與提交前：
- 核對需求與現有程式，不做無關重構。
- 有明確 schema、migration、config、受影響 API/tests 的清單。
- 執行該 Part 最小 tests 與相鄰回歸，保留輸出；更新同一份 `docs/GRAPH_MEMORY_V5_WIKI_FIRST_DREAMING_MVP_REPORT.md`，記錄 commit、實作差異、測試、未驗風險、下一 Part 前置條件。
- 保留 feature flags / generation gate，未完成前不使正式資料混用。
- 最後更新 `docs/CODEX_DEPLOYMENT.md` 的 stateful 部署目標、LLM task 契約及相容期行為；部署由使用者另行授權。

最終 Definition of Done：
- [ ] 一個 canonical Subject 一個 Wiki，Parser 直接產生完整 Wiki 知識和 narratives。
- [ ] 無同步 Ingest Matcher；單一 Source 重試不重複發表。
- [ ] 新 Abstractor 不產生 state edge/self-edge；0-edge Event 可持久化、embedding、retrieve、revoke。
- [ ] Dreaming 可獨立排程、查找相似 Wiki、安全驗證、重寫並原子合併，失敗不阻塞 Ingest。
- [ ] Canonical resolver 統一處理 Alias、Event、Edge、Wiki、Explorer；錯誤或失效 merge 可恢復，沒有權限洩露。
- [ ] Wiki State 保留歷史與 evidence；按時間、scope 計算有效最新值，沒有計畫狀態覆蓋事實。
- [ ] V4 Context 具 Event、Attribute、State；Wiki State 不依賴 event activation。
- [ ] Postgres/SQLite、既有回歸及必要 e2e 通過；明列任何未執行檢查。
- [ ] 遷移、切換、追趕與回退策略已驗證並寫入部署文件。

本計畫中的數值初值、型別名稱、實際 job/資料表命名及 generation 實作方式是為 MVP 建議的工程決策，須依 repo 最新狀態落地；核心架構決策（Wiki-first、取消 Ingest Matcher、非同步 Dreaming、Canonical Redirect、State in Wiki、V4 Event 激活保留）不得自行反轉。若遇到需改變核心決策或不可逆遷移，先向使用者提出差異與選項。
