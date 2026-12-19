# Graph Memory — Canonical Wiki Knowledge Unification MVP 實作計畫

- Repository: https://github.com/jiangweitaiwan/hermes_agui
- Target branch: `main`（coding agent 開工時先記錄實際 HEAD）
- 參考基準：`96aaefc2162a92956b83aba1c35d5b265a3aea0b`，Single Pipeline Cleanup 後的 Wiki-first Ingest / Event-based Retrieve / Dreaming
- 交付對象：Coding Agent
- 狀態：已定案架構方向，待實作
- 原則：MVP、單一管線、可分階段驗證；不新增額外 LLM Task

## 1. 背景與問題

目前三條管線已分工：

- Ingest：Raw → Parser → Wikis + Narratives → Abstractor → Atomic Publication → Event Embedding
- Dreaming：Wiki Identity Embedding → Candidate Search → Verifier → Rewriter → Atomic Canonical Merge
- Retrieve：Planner → Query Parser → Keyword Matcher → Event Expander → Storyteller → Context

Dreaming 的 Rewriter 已能整合 Attributes、Aliases 與 Summary，並生成新的 Canonical Wiki Markdown。然而 Retrieve 的 EventExpander 在 BFS 完成後分別執行：

1. `attachWikiSections()`：讀取 Active Wiki Revision 的 Markdown Sections，置入 `net.wikiSections`，供 Storyteller 的 wikiBackground 使用。
2. `attachV5WikiKnowledge()`：以 Canonical Cluster 的 member IDs 直接查詢原始 Attribute Evidence 和 State Evidence，置入 `net.wikiAttributes`、`net.wikiStates`。Context Assembler 直接使用這兩組結構化資料。

所以問題不是 Expander 使用 Merge 前的 Wiki Page，而是它同時維護兩條知識讀取路徑：Rewriter 整合後的 Markdown 與原始結構化 Claims。Rewriter 的語意去重通常不會完整反映在 Subject Attributes Context；沒有 Event 時 Storyteller 跳過，Merged Wiki Markdown 更沒有直接進入 Context 的途徑。

## 2. 目標與架構決策（必須遵守）

### 2.1 設立唯一的 Canonical Wiki Knowledge

三層資料責任：

| 層級 | 責任 |
|---|---|
| Original Evidence | 保留原始來源、quote/span、source version、原始 Attribute/State IDs、撤銷與稽核依據；不是最終整合 Attribute Context |
| Canonical Wiki Knowledge | 每個有效 Canonical Subject 唯一的結構化知識視圖；Identity、Aliases、Summary、整合 Attributes、State History 的有效引用 |
| Wiki Markdown | 由同一份 Canonical Wiki Knowledge 渲染的人類閱讀視圖，不再作為 Retrieve 的第二套資料來源 |

決策：

1. Ingest 初始化 Canonical Wiki Knowledge；Dreaming 尚未啟動也能正常 Retrieve。
2. Dreaming Rewriter 的驗證後輸出持久化為 Canonical Wiki Knowledge，而非僅 Markdown。
3. Dreaming Merger 在現有原子交易內更新 Redirect、Knowledge、Wiki Revision、Merge Decision、失效向量。
4. Expander 僅經統一的 Canonical Knowledge reader 補充 Subject 知識，且只在 Graph Expansion 後執行。
5. Storyteller、Context Assembler 消費同一個 Memory Net 的 Knowledge；不另查 DB、不直接重新讀取 Wiki Markdown。
6. States 由程式整合原始、有效 State Claims，沿用現有時間、scope、certainty 與 conflict resolver；不讓 Rewriter 重寫 States。
7. Original Evidence 保持不可變；合併不是物理刪除 Subject 或重寫 Edge。
8. 維持現有 ACL、namespace、source/version 驗證、Revoke、Undo、最後 Context revalidation、bytes/record budgets。
9. 不維護新舊 runtime 模式、舊 Markdown Retrieve fallback 或可切換的 legacy pipeline。遷移與修復可重建同一份 projection，但不得在正常讀取時偷回原始 Claims 拼 Context。

### 2.2 目標資料流

```mermaid
flowchart TD
  R[Raw Source] --> P[Ingest Parser]
  P --> E[Original Attribute and State Evidence]
  P --> N[Narratives]
  N --> A[Abstractor]
  A --> G[Events and Fact Edges]
  E --> I[Initial Canonical Knowledge]
  I --> K[(Canonical Wiki Knowledge)]
  E --> D[Dreaming Verifier and Rewriter]
  D --> M[Atomic Merger]
  M --> K
  K --> W[Wiki Renderer and Explorer]
  Q[Message] --> PL[Planner and Query Parser]
  PL --> KM[Keyword Matcher]
  KM --> EX[Event Expander]
  G --> EX
  EX --> L[Canonical Knowledge Lookup]
  K --> L
  L --> NET[Memory Net]
  NET --> ST[Storyteller]
  NET --> C[Context Assembler]
  ST --> C
  C --> AG[Agent Context]
```

### 2.3 Non-goals

- 不改 Event Embedding、Activation Score、BFS、Matcher 的匹配策略與預設參數。
- 不新增 Subject embedding retrieval、不新增 RAG 路徑。
- 不重新設計 Parser／Abstractor Prompt、Schema，不增加生成式 LLM 次數。
- 不修改 Dreaming candidate search threshold/type policy、winner selection、一般 job retry 機制，除保障新 projection 一致性所需的最小修正。
- 不新增通用知識圖資料庫、向量索引、全域 cache 或大型 migration framework。
- 不重新設計 Explorer UI；維持既有 API/呈現，必要時修正資料來源。
- 不改 MemoryContext v2 外部契約及三段式 Context 標題。
- 不擅自清除現有 Graph、Raw Sources、Sessions、LLM Settings 或 GCP 資源。

## 3. Current code inventory

以下路徑以 `examples/copilotkit/server/` 為基準。開工前重新確認實際 HEAD、AGENTS.md、DB adapter、schema 與測試命令；不可只按文件假定目前程式未改變。

| 模組 | 目前行為 / 修改點 |
|---|---|
| graph/compiler.ts | compileV5、wiki_merge 階段、renderV5Wiki、publishWithArtifact |
| graph/graph-store.ts | v5GraphStatements，原子持久化 Evidence、Subjects、Event Membership 與 Dreaming outbox |
| graph/wiki-renderer.ts | renderV5Wiki 目前可接受 Rewriter 的 summary/rewrittenAttributes；改由 Knowledge view 組裝 |
| graph/dreaming-rewriter.ts | validated output、allowedNames、claimRefs、exact-dedup groups |
| graph/dreaming-merger.ts | commitMerge 的 SQLite/PG 寫入路徑、undoMerge；兩端同交易 |
| graph/dreaming-worker.ts | pair 對比後呼叫 Rewriter、commitHandler；維持既有 LLM Task |
| graph/canonical-store.ts | resolveCanonicalSubject、membersOf |
| graph/graph-retrieval-store.ts | subjectAttributes、subjectStates、readEvent；前兩者可供 Evidence 驗證與 Projection builder，避免在 Retrieve 直接組裝原始 Attributes |
| graph/event-expander.ts | build()、expandBfs()、attachWikiSections()、attachV5WikiKnowledge()、revalidateInPlace() |
| graph/memory-net.ts | V4MemoryNet、V4WikiSection、V4WikiAttribute、V4WikiState |
| memory/storyteller.ts | buildStorytellerPayload()、wikiBackground、wikiRefs |
| memory/context-builder.ts | assembleV4Context()，三段式內容、排序與預算 |
| memory/retrieval-orchestrator.ts | Storyteller → validateV4Net → Context；保留重新驗證策略 |
| graph/revoke.ts | revokeGraph、redirect 與 vector invalidation；新增 projection invalidation/rebuild |
| graph/ingest-queue.ts / postgres-ingest-queue.ts | source update/revoke/withdraw、publication 交易 |
| graph/graph-browser.ts / browser.ts / api.ts | 確認 Explorer 讀取 Active Canonical Wiki 的路徑及溯源 |
| graph/graph-sqlite-schema.ts / storage/migrations/ | SQLite/PG schema 同步；使用下一個可用 migration number |
| storage/graph-reset.ts | projection 表納入既有 Graph-only reset/count/清理順序 |
| docs/GRAPH_MEMORY_ARCHITECTURE.md | 更新唯一現行架構規格 |
| docs/CODEX_DEPLOYMENT.md | 更新 stateful 部署契約、schema/backfill/驗證步驟 |

## 4. Canonical Knowledge 資料契約

### 4.1 建議最小持久化格式

新增一張 projection 表（建議 `graph_canonical_wiki_knowledge`），一個 namespace + canonical subject ID 一筆 active projection；不新增多張分表，也不建立另一套 Wiki revision 系統。沿用現有 graph_pages／graph_page_revisions 的 Wiki 歷史，merge decisions 已記載 rewriter artifact。

以下 TypeScript 是示意欄位，coding agent 應結合現有 Zod schema / graph-types 定義實際契約。本期不要求原封不動使用介面名稱。

```ts
interface CanonicalAttribute {
  attributeRef: string;        // deterministic, namespace/subject-safe
  kind: Attribute["kind"];
  text: string;
  claimRefs: string[];         // 原始 Attribute IDs，非 LLM 自造 IDs
}

interface CanonicalWikiKnowledge {
  subjectId: string;           // canonical root ID
  wikiPageId: string;          // winner 的穩定 page ID
  revision: string;            // projection content/revision digest
  memberIds: string[];         // root + current active redirects
  evidenceFingerprint: string; // 原始 live inputs、source versions、redirect membership
  canonicalName: string;
  type: Subject["type"];
  identity?: string;
  aliases: string[];
  summary?: string;            // initial/rebuild 可不生成
  summaryEvidenceRefs: string[]; // 足以驗證 summary 的全部輸入引用
  attributes: CanonicalAttribute[];
  stateRefs: string[];         // 原始 stateId，完整 State 從有效 evidence materialize
}
```

- DB 欄位：`ns`, `canonical_subject_id`, `revision`, `evidence_fingerprint`, `data` (JSON / JSONB), `updated_at`；PK(ns, canonical_subject_id)，遵循現有 FK、schema 風格。
- 可用狀態：有效 projection row 或無有效 row；無效時刪除/標記，reader fail closed。若需 repair 標誌採最小機制，不引入另一資料管線。
- `stateRefs` 是權威 Evidence 的索引；不再複製整份原始 State Claim 到第二張權威資料表。Canonical Knowledge reader 將 stateRefs materialize 成 live States。Explorer 渲染完整歷史，Retrieve 使用既有 resolver 選擇必要 temporal view。
- name/identity/alias 必須可由當前 root/cluster 有效 source-backed identity/alias 證據支持；不依賴已撤銷來源的舊 subject metadata。
- 主鍵、stable IDs 不交由 LLM 設定。保留原始 root ID、parent metadata、source-backed aliases、既有 keyword matcher。
- 若 Rewriter 選擇的顯示名稱與 root 原始名稱不同：Projection 是 Wiki/Context 的顯示名稱來源，Matcher 仍透過原始有效 names/aliases 解析 root ID；不可將 LLM 自造 Alias 寫成匹配依據。
- `revision` 為排序穩定的 canonical data digest；fingerprint 至少包含 member IDs、每個有效 identity/alias / attribute / state 的 ID、內容或 source hash、source ID/version。state-only change 必須使 projection fingerprint 變化。
- 重試應冪等：同一輸入及相同 projection 不新增重複有效 row/Markdown revision。

### 4.2 引用與 Rewriter 保真

- 初始 projection：由 Parser 驗證後的原始 claims deterministic 初始化，保留原始 attribute IDs；可做 kind + normalized text 的 exact dedup，保留全部對應 claimRefs。
- merged projection：使用現有 Rewriter `canonicalName`、`aliases`、`summary`、`attributeSections`；不改 LLM output schema 為優先。
- 驗證 Name/Alias 在允許名單；每個 section claimRef 必須存在於候選集合，而且每個 exact-dedup group 都被引用。
- 展開 exact-dedup group 的所有原始 IDs 到持久化的 claimRefs，避免 LLM 只引用代表 ID 就遺失同組證據。
- 當次 Rewriter input 必須覆蓋整個 cluster 的有效 attributes，避免讀取上限截斷導致遺漏；若超過既有安全預算，拒絕本次 merge 並記錄可診斷錯誤，不宣稱完成全知識整合。
- Summary 目前無逐句 claimRefs。MVP 不加新 LLM schema：保守記錄完整授權過的 Rewriter identity/alias/attribute 輸入依賴；任一依賴失效即整段 Summary 失效。不得宣稱完成逐句語意驗證。
- 不讓 Summary/AttributeSection 成為新的無來源事實。語意正確性仍依賴原 Prompt/Verifier；機械驗證只能確保引用及完整性。

## 5. Part 1 — Establish Canonical Knowledge contract & Ingest

### 5.1 任務

1. 增加嚴格 schema、projection store/reader、deterministic builder、fingerprint helper；建議集中 `graph/canonical-wiki-knowledge.ts`，按既有模組習慣拆分必要 storage adapter。
2. SQLite schema 和 PostgreSQL migration 新增表、索引/約束、graph-only reset/count。
3. 在 compileV5 產生 initial projection（不增加 LLM call）；使用同一份 projection 渲染 Wiki Markdown。
4. 將 projection 寫入既有 publication transaction（與 Subject/Evidence/Event/Job outbox 同提交）；更新 Publication payload types、checkpoint/serialization、驗證與 import adapter。
5. reader 先解析 Canonical Cluster，驗證 member IDs、fingerprint、source/version/ACL、quote/span、必要 identity/alias 依賴；materialize State Claims。無有效 projection 不回傳舊 raw attributes 或 Markdown。
6. 應用到 Wiki renderer：從 canonical attributes 及有效 State Claims 生成現有 Identity / Attributes / States 區塊，保留 provenance、expectedRevision CAS；不要從 Markdown 反解析知識。

### 5.2 測試關卡

- Dreaming disabled，Ingest 一個 Node、有 Attribute/State/Identity-only 各類案例，保存有效 projection。
- 全域 source version invalidation、不同 bot/project/visibility 隔離。
- 同一 publication retry 不重建重複 projection；模擬 transaction failure 不出現 Wiki/Projection/Evidence 半完成。
- SQLite 和 PG migration fresh/upgrade、reset 行為。
- Ingest Inspector 原有 stage artifacts、原始 Parser/Abstractor 驗證、Event Embedding 不受影響。

Part 1 完成後應具備新寫入能力，但暫不切換 production Retrieve。所有 Part 完成前不得將不一致的中間態部署給使用者。

## 6. Part 2 — Dreaming merge, Revoke & Undo consistency

### 6.1 合併的正常路徑

```text
Candidate pair
  → Verifier same
  → stable winner/loser
  → current cluster evidence snapshot
  → Rewriter
  → validated CanonicalKnowledge
  → transaction:
       re-check pair membership / input fingerprint
       write decision + redirects
       write winner projection
       remove/invalidate loser projection
       publish winner Wiki Markdown from same projection
       invalidate loser embedding
  → refresh winner identity embedding (existing behavior)
```

- current implementation 先準備頁面後鎖 root；需要以 expected revision/fingerprint、當前 live Sources、member IDs 做真正 CAS/一致性檢查，避免 LLM 呼叫期間 ingest/revoke/undo 導致 stale rewrite 被發布。
- 兩個 root 依既有固定次序鎖定；PG 和 SQLite 交易語意相同。對 source update/revoke 與 merge 保持現有 fencing/lock ordering，避免改動後的競態或死鎖。
- 並行 merge 失敗不得寫出部分 projection/redirect/page；沿用現有 fail/retry 路徑，下一次須重讀新 snapshot，禁止重用過期 artifact。
- `apply:false` 僅審計，不更新 projection/page/redirect。不得將 dry-run artifact 當成 committed。
- Winner merge 後 stateRefs 為目前兩個 cluster 所有有效 State IDs 的聯集，保留 scope/time/certainty。
- Loser root projection 不再 active；讀取 loser ID 一律 resolve 到 winner。Flat redirects 後續多次 merge 保留原始證據與完整 member coverage。
- 不變更 Event/Edge IDs、原 Event Embedding 或來源歷史；由既有 canonical read mapping 處理網路合併。

### 6.2 Source Revoke / Update / Undo

此部分是 MVP 必須完成的正確性保障，不可留到後續。

當 source 被 revoke、更新版本、namespace access 改變、redirect split/undo，或者 subject member set 改變：

1. 找出受影響的舊 root，以及變更後的新 root(s)，包括 winner 和 loser、flattened members、其來源依賴。
2. 在既有 mutation transaction 中先失效所有受影響的 projection，並使過期 Wiki revision 不可被有效 reader/Explorer 使用。不要等下一輪 Dreaming 才阻止讀取。
3. 使用**目前有效且可驗證的原始 Evidence**、最新 canonical member set deterministic 重建 projection，重新生成 Wiki Markdown。這是 projection 寫入/修復流程，不是第二條 Retrieve fallback。
4. 不重用依賴過期來源的 summary/merged text；對失去部分 claimRefs 的合成句，不得只刪引用就保留整句。安全做法是以剩餘 live claims 重建受影響 root；保留未受影響 root 的 projection。
5. 如果無法在同交易內完成渲染/重建（例如現有 backend 限制），允許先原子失效，再由受控修復流程重建；期間該 Subject Knowledge 應 fail closed，不返回過期 projection。需提供可觀測狀態和明確可重試入口。優先同步 deterministic rebuild，不引入新 background job 系統。
6. 如果所有 live 證據都消失，root 不應被視為可使用知識。Undo 後兩側仍有效的 subject 必須各自有獨立 projection，不能殘留對方的 summary、attributes 或 states。
7. ACL 驗證是讀取時的責任。若某個合成 attribute 的任一必要 dependency 對請求者不可讀，保守省略整個 attribute/summary（或整個不可拆的 projection）；State 每筆獨立驗證。不得用無權限原始 claim 補全結果。保留現有 namespace / retained / source version / exact quote 驗證。
8. 在 revalidation 時對比整份 projection revision/fingerprint 與目前 canonical subject，而不僅檢查 attributeId 是否存在。

### 6.3 測試關卡

- FeatureHub + FH 合併後只有一個 canonical projection，三筆原始 Attribute Evidence 仍存在，合併後知識可只有兩條 attribute sections。
- Winner Wiki Markdown、projection、decision artifact、redirect 符合一致資料；兩筆 State History 完整保留。
- 三次連續 merge/flat redirect，不能掉歷史證據。
- different / uncertain / invalid cite / rewrite failure / dry-run 均不修改 projection。
- 模擬 Rewriter 期間 source revoke、同時 merge、state-only update；舊 fingerprint commit 失敗。
- 撤銷 loser 或 winner source、source update、Undo（含仍有其他成員）後，不洩漏已撤銷/已分離 claim。
- SQLite/PG 原子交易 rollback 測試和 retry/idempotency。

## 7. Part 3 — Retrieve single knowledge path & Explorer consistency

### 7.1 Memory Net 契約

在 `graph/memory-net.ts` 定義 `NetSubjectKnowledge` 或等效 schema：

```ts
interface NetSubjectKnowledge {
  ref: string;                 // stable opaque wiki ref
  subjectId: string;
  subjectName: string;
  namespace: Namespace;
  revision: string;
  isSeed: boolean;
  identity?: string;
  aliases: string[];
  summary?: string;
  attributes: Array<{
    ref: string;
    kind: string;
    text: string;
    claimRefs: string[];
    evidenceRefs: string[];
  }>;
  states: V4WikiState[];        // existing temporal views
  evidenceRefs: string[];
}
```

- `V4MemoryNet.subjectKnowledge` 為唯一 Subject 知識集合；現有 net.subjects 仍保留 topology/ID，其他 events、edges、activationPaths、provenance 仍保留。
- 保留目前 V4StorySchema 的 wikiRefs，改驗證為 subjectKnowledge 中由 reader 產生的合法 opaque ref；不需要新增 Storyteller output schema/task。
- 證據依賴與 source provenance 沿用既有 opaque refs / net.provenance，不把 DB 內部 ID 當公開來源 ID。
- 移除 `wikiSections` / `wikiAttributes` / `wikiStates` 作為平行邏輯知識來源。如果暫時為了型別/測試轉換需要 adapter，必須同一 release 完成移除；不得保留 runtime fallback。可保留 `V4WikiState` 等共用 value type。

### 7.2 Expander

在 build() 保留：

```text
Parser → KeywordMatcher → matched seeds
  → expandBfs (only when query narratives and event vectors available)
  → attachCanonicalWikiKnowledge (one pass)
  → revalidateInPlace
```

- 移除 attachWikiSections / attachV5WikiKnowledge 雙路徑，以及 Retrieve 中 Markdown section search 依賴；替換成單次 Canonical Knowledge Lookup。
- 每個有效 net Subject 只 lookup 一次（namespace + canonical ID 去重）。優先 seeds，其次 expanded subjects，包含沒有事件的 seeds。
- reader materialize projection 後，以既有 temporal intent/resolveWikiStateView 計算 States（latest/history/uncertain），不從 Markdown 擷取版本。
- 保持現有 query/no-query narrative 行為、budget/deadline。合理重用已有 MAX_WIKI_PAGES / section/attribute budgets 的精神，限制 net bytes / knowledge item counts；超限採可診斷、確定性截斷，不靜默截斷 provenance 引用。不能為達預算把合成 Attribute 的部分引用刪除。
- Event Expansion 仍基於 query narrative 與 event narrative 的 cosine score、time filter、topK、threshold、BFS、有效 incident edges。Knowledge 不參與 Event activation，也不引入 Subject embedding 查詢。
- 0-edge Event 不需為了具備 Knowledge 而合成 Edge；沒有 Event 時仍可拿到 seed knowledge。

### 7.3 Storyteller

- buildStorytellerPayload 的 wikiBackground 改由 net.subjectKnowledge 生成的精簡、已授權背景，非直接 Wiki Markdown。
- 保持 events/facts/time/certainty 為故事主體；Subject Knowledge 只當背景，不得作為事件發生的唯一證據。
- 避免將所有 State History 無限制塞給 LLM，遵從既有 64KiB input budget；保持無事件時 skip、失敗 deterministic event facts fallback。
- 保留/更新 schema citation validator、revalidation 差異時的 deterministic fallback。
- 不新增 LLM call；Context Assembler 即使 Storyteller skip/fail 仍可組裝合法 Subject Knowledge。

### 7.4 Context Assembler

維持 MemoryContext v2，保留既有三段標題：

```text
[Graph Memory — Event Story]
... Storyteller 或 deterministic facts

[Graph Memory — Subject Attributes]
FeatureHub (FH): Feature Flag 管理系統
FeatureHub: 採用事件驅動架構

[Graph Memory — Subject States]
FeatureHub / deployed_version:
  2026-12-17 v2.0 (latest known)
  2026-12-15 v2.1 (history)
```

- Subject Attributes 從 canonical projected attributes 組裝，不再遍歷 original attribute IDs 各輸出一行。Identity/Alias/summary 可在此節加一行精簡背景（有 evidence 且在 budget 內）；避免 summary 與 attributes 重複。
- 保持 state prioritization、seed 優先、latest priority、source grouping / max sources per record、UTF-8 byte/record limits，與 ContextAssembler contract。
- 避免因合成一行帶多個來源而錯誤放棄 ACL；每行完整依賴必須都可授權。跨 bot source grouping 維持既有安全限制；不為了新格式放鬆 access checks。
- Context Assembler 只讀 Memory Net，不再讀 DB。net 重新驗證後才 emit。

### 7.5 Explorer / preview / observability

- Wiki Page 由同一 projection renderer 呈現；對應 canonical subject 的 active page 必須與 projection revision 一致。不增加 UI entry。
- Explorer 查詢 redirected Wiki 時使用既有 root resolve；不要把過期 loser page 當 active canonical knowledge。
- 檢查 graph API、Explorer、playground（如有引用 V4MemoryNet / wikiSections）、trace/debug/test fixtures 的舊欄位；統一改用新契約。
- trace 保留 activatedEvents、activation score 等既有資訊；可將 wikiSectionCount 改成 subjectKnowledgeCount 或同版更新使用方，新增 missing/stale projection count/reason 以及 merge CAS conflict 的最小 metrics；不要記錄原文或敏感 JSON。

### 7.6 測試關卡

- 同一 Query 在改版前後 Event IDs、edge IDs、activation scores/depth 不因 Knowledge lookup 改變。
- Dreaming merge 之後 Context 中只有整合過的 canonical AttributeSection；兩個原始 claim refs 仍能回溯。
- Storyteller payload 與 ContextAssembler 來自同一 Knowledge revision；無事件時只輸出 Attributes/States。
- 事件為零/Storyteller timeout/invalid ref 依現有 skip/fallback；來源中途撤銷或 projection revision 變化時禁用 stale story。
- Query 目前版本、as-of、history、不同 scope、uncertain/disputed state 等現有測試不退化。
- 不經 Dreaming 的 initial projection 亦可完整 Retrieve；Identity-only、0-edge event、no event、alias match 都測試。
- 直接讀原始 Evidence 拼 Attributes Context 或 Markdown 作 Storyteller 另一條 runtime path 的實作已移除。

## 8. Part 4 — Upgrade, cleanup, regression and deployment contract

### 8.1 Migration / backfill policy

本次使用者未授權刪除目前 Graph 資料。預設採非破壞性 schema migration 和受控一次性 backfill，不沿用上次 cleanup 的清空假設。

1. 確認當前 DB migration ledger、Subject/Redirect/Knowledge row count、active Wiki revisions。依現有 migration framework 新增表。
2. 有舊 graph data 時先停止相關 ingress / graph writers，使用既有部署維護手段取得一致 snapshot；不要在未完成 backfill 時啟動只支援新 projection 的 Runtime。
3. 對各 namespace、當前 live canonical roots，遍歷 active member sets，驗證原始證據。以 deterministic builder 初始化同一套 projection；同步從 projection 生成有效 Wiki revision。
4. 已 committed 的 Rewriter artifact 若可完整證明當前 cluster/evidence coverage、alias/identity、state fingerprint 與依賴仍有效，可重用其整合結果且保留原始 refs。不可直接複製舊 Markdown，也不可將 dry-run/failed/reverted artifact 當有效合併。
5. 遇到無法證明或 coverage 不足的歷史 artifact，先以 live Evidence deterministic 建立有效 projection（可能暫時沒有語意去重與 summary），在報告中列出數量；不做無驗證 LLM rewrite。單 root 的歷史語意再整理可另案設計，本 MVP 不建新 LLM pipeline。
6. Backfill/repair 可用同一個 CLI/maintenance command，明確 namespace、dry-run count、apply，bounded batches、可重跑、失敗可定位。若資料量為零則只驗證 migration，不增加無用流程。
7. 開啟 reader 前檢查每個 eligible live root 都有有效 projection、redirected roots 無有效獨立 projection、Wiki rendering 一致。若不滿足停止切換，不靠 legacy fallback 讓服務看似正常。
8. 保留 Raw Sources / Sessions / Event Embeddings / Original Evidence / audit / 現有 GCP deployment state。任何 Graph-only reset 必須另獲使用者授權。

### 8.2 Cleanup and regression

- 搜尋 runtime 對舊 `wikiSections`、`attachWikiSections`、`attachV5WikiKnowledge`、`wikiAttributes`、`wikiStates` 的讀寫；逐一遷移，刪掉失效 helper/comment/fixture，避免別名雙讀。
- Evidence reader 仍可由 build/validation/revocation 使用，不能將原始 evidence tables、State resolver 或 canonical redirect store 刪除。
- 保留舊報告為 archive；只更新現行 docs/GRAPH_MEMORY_ARCHITECTURE.md、相關 API/README 與 docs/CODEX_DEPLOYMENT.md 的 stateful state / migration / backfill / verification 指引。
- 視 repo 既有 test scripts 執行 TypeScript build/typecheck、lint、Graph unit tests、E2E、SQLite/PG migration/transaction integration、frontend tests（若 API 或 types 改動）。不得只測 SQLite 就宣告 PG 已驗證；記錄實際執行的命令與結果，未能執行者寫明原因。
- 更新 graph reset manifests/counts。確認 2048 維向量契約、LLM task contract、OpenRouter/Vertex provider 行為不受影響。

### 8.3 Deployment handoff

- 本計畫是 code implementation / deployment readiness，非直接執行 GCP deploy 的授權。
- 按現有 CODEX_DEPLOYMENT.md 的獨立最小部署路徑；先測試與 migration/backfill，再切換 Runtime/Worker，必要時 frontend；不恢復舊 GitHub Actions recovery machinery。
- 記錄實際 schema version、所需 writer downtime/maintenance、projection readiness、deployment artifact/version；不得提前宣告 GCP 已完成。
- 遷移失敗時維持 maintenance，先修復/重跑同一 idempotent backfill；必要回退按現行部署契約及備份做受控方案，不將新舊 writer/reader 相互混跑。

## 9. End-to-end 驗收案例（coding agent 必須加入）

同一個 namespace，兩來源（示例 IDs 非 schema UUID）：

```text
S1 (12/15): FeatureHub 是 Feature Flag 管理系統，
採用事件驅動架構；Alice 部署 v2.1。
S2 (12/17): FH 是 FeatureHub 簡稱，負責管理 Feature Flag；
Bob 回滾至 v2.0。
```

Ingest：

| Subject | Attr | State | Event |
|---|---|---|---|
| W01 FeatureHub | A01 design / A02 background | ST01 v2.1 | E01 Alice deploy |
| W04 FH | A03 background (與 A02 語意相同) | ST02 v2.0 | E02 Bob rollback |

- 兩個 initial projections 都可查詢，Dreaming disabled 不影響 Ingest/Retrieve。
- Verifier same（mock evidence-backed refs）；Rewriter output: background claimRefs[A02,A03]、design claimRefs[A01]；canonicalName FeatureHub, alias FH。
- apply=true 之後 W04→W01；projection 只有這個 root active，原始 A01/A02/A03、ST01/ST02 仍在；Event IDs/Edge records 不變。
- canonical Wiki & Context 都只出現一次 Feature Flag 管理知識；Summary/alias 同一資料來源。
- 查詢「FH 目前版本」：以 FH 匹配 W01；無 event narrative 時不跑 BFS/Storyteller；State 最新已知 v2.0。
- 查詢「截至 12/16 FeatureHub 版本」：不會把 12/17 v2.0 當當時版本。
- 查詢「部署與回滾經過」：mock vectors 達門檻時兩 Events 都進 Memory Net；Storyteller 使用同一 projection 背景，Context 保持原始 source provenance。
- Revoke S2：ST02、A03 不得再注入；舊合成背景/summary 不可保留被撤銷依賴，重建安全 projection；最新版重新計算為 v2.1（若只剩這筆有效 state）；redirect 與 page 按既有 revoke 合約修復。
- Undo merge（兩來源仍有效）：W01/W04 各自 projection 恢復，只含各自有效 claims；不再透過 W01 取得 W04 的 state/event。
- Revoke between Storyteller and final context：舊 summary、attribute、state、story 不可 emit；重新驗證或空 context。

建議擴充既有 `tests/graph-v5-dreaming-merge.test.ts`、`tests/graph-v5-e2e-retrieval.test.ts`、`tests/graph-v5-ingest.test.ts`、`tests/graph-single-pipeline-cleanup.test.ts`。增加 canonical projection contract / revoke / transaction 專門測試，而非另寫一套假的 Graph 實作。

## 10. Definition of Done

- [ ] 每個可讀 canonical root 使用同一個 Canonical Wiki Knowledge 資料契約，Ingest 初始化，Dreaming 更新。
- [ ] Rewriter 整合後 Attributes 持久化且保留全部原始 claimRefs；States 使用權威原始 Evidence + temporal view。
- [ ] Initial publication / merge / revoke / undo 的 projection、Wiki、redirect 一致；無半完成或未授權資料。
- [ ] Expander 的 Event score、BFS、Matcher、LLM tasks 不變；單一 knowledge lookup。
- [ ] Storyteller、Context Assembler、Wiki renderer 使用相同有效 Knowledge，無雙路徑 runtime fallback。
- [ ] Context v2 三段式、source/ACL/revalidation、無事件路徑、budget、Event zero-edge 行為通過回歸。
- [ ] 正確處理現有資料 backfill、SQLite/PG migration 與 Graph-only reset。
- [ ] 沒有默認啟用 Dreaming 或刪除現有原始資料；沒有未經授權的 GCP 部署。
- [ ] 現行 architecture、deployment docs 和測試更新。
- [ ] Code agent 提供實作報告與已執行驗證的證據。

## 11. Coding Agent 交付要求

建議按照 Part 1 → Part 2 → Part 3 → Part 4 完成，每 Part 出具簡短變更/測試結果，最終可合併成完整單一 release。不要部署只完成一半的 schema/runtime。

在 repo 產出：

- `docs/GRAPH_MEMORY_CANONICAL_WIKI_KNOWLEDGE_MVP_REPORT.md`
- 具體 commit/base SHA、變更模組清單與 migration 編號。
- Before/After Memory Net 與 Context 範例（含同一 attribute 的兩個 sources）。
- 既有資料 backfill 結果或未執行的原因、promotion gate。
- 測試命令與通過/失敗/未執行統計。對任何與本規格不同的決策，說明原因及影響。
- 新舊路徑刪除清單、已知限制與後續建議。
- 更新 `docs/GRAPH_MEMORY_ARCHITECTURE.md`、`docs/CODEX_DEPLOYMENT.md`。

## 12. 參考原始碼

- [Current architecture](https://github.com/jiangweitaiwan/hermes_agui/blob/main/docs/GRAPH_MEMORY_ARCHITECTURE.md)
- [Event Expander](https://github.com/jiangweitaiwan/hermes_agui/blob/main/examples/copilotkit/server/graph/event-expander.ts)
- [Graph Retrieval Store](https://github.com/jiangweitaiwan/hermes_agui/blob/main/examples/copilotkit/server/graph/graph-retrieval-store.ts)
- [Memory Net](https://github.com/jiangweitaiwan/hermes_agui/blob/main/examples/copilotkit/server/graph/memory-net.ts)
- [Storyteller](https://github.com/jiangweitaiwan/hermes_agui/blob/main/examples/copilotkit/server/memory/storyteller.ts)
- [Context Builder](https://github.com/jiangweitaiwan/hermes_agui/blob/main/examples/copilotkit/server/memory/context-builder.ts)
- [Dreaming Rewriter](https://github.com/jiangweitaiwan/hermes_agui/blob/main/examples/copilotkit/server/graph/dreaming-rewriter.ts)
- [Dreaming Merger](https://github.com/jiangweitaiwan/hermes_agui/blob/main/examples/copilotkit/server/graph/dreaming-merger.ts)
- [Revoke](https://github.com/jiangweitaiwan/hermes_agui/blob/main/examples/copilotkit/server/graph/revoke.ts)
- [Wiki Renderer](https://github.com/jiangweitaiwan/hermes_agui/blob/main/examples/copilotkit/server/graph/wiki-renderer.ts)

本文件為實作規格，未修改 repo、未執行測試或 GCP 部署。表名、型別名稱與 migration 編號屬 MVP 建議，應由 coding agent 依開工時 HEAD 的既有慣例確認；不可藉此改變已同意的架構原則。
