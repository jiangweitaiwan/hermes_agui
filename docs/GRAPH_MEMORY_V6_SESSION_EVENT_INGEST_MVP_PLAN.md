# Graph Memory V6 — Session & Event-centric Ingest MVP 實作計畫

- Repository: [https://github.com/jiangweitaiwan/hermes_agui.git](https://github.com/jiangweitaiwan/hermes_agui.git)

- 設計基準 commit: 437f43a635fbb1f7afeb0880179cdc19eac6c490

- 交付對象：Codex / Coding Agent

- 目標：將 Graph Memory Ingest 收斂為一個 Parser LLM 階段、Event-centric Evidence、確定性 Graph Assembly，以及完整 Hermes Session Snapshot 攝取。

- 執行方式：兩次可獨立驗收的實作（Part 1 → Part 2）。本文件為實作規格，非已完成的實作報告。

## 1. 已定案的架構決策

| 項目 | 決策 |
| - | - |
| Session Quote | 支援 Exact / Conservative Normalized Matching，限制在單一原始 Message |
| Wiki Stage | wiki_merge 正式更名為 wiki_renderer（Wiki Renderer） |
| State | 解除 narrativeRef，直接引用 eventRef 及自身 Evidence |
| Ingest 單位 | 完整 Hermes Session History Snapshot，非每次 Turn |
| Relation Abstractor | 刪除；Parser 在 Event Fact 中直接抽取語意關係 |
| Narrative | 刪除 Ingest 頂層 narratives 中介結構；完整描述保留於 Event Summary / Facts |
| Fact Edge | 保留為 Event Fact 的可重建 Graph Projection，非獨立權威記憶 |
| Evidence | 每個來源 Span 只儲存一次；Event 管理 Evidence，Fact、State、Attribute 引用 |
| Event Membership | 簡化為 Event–Subject 索引，不重複保存 Narrative / Time / Quote |
| Canonical Wiki | 保留結構化 Knowledge、確定性 Renderer、Dreaming 合併 |
| Publication | 保留 Atomic Publication、來源撤銷、授權、Lease、Stage Artifact |
| Snapshot 更新 | 完整 Snapshot Replacement：新版本成功發布後才取代舊有效版本 |
| Embedding | 繼續對 Event Summary + Temporal Information 建立向量 |
| Retrieve | 保持現有 Event Activation 和 Fact Edge 多跳擴展，不改成任意共現連線 |

### 1.1 最終管線

```text
Hermes Session History (Host)
    → Session Admission / Snapshot
    → Source Admission (Runtime)
    → PARSER [唯一語意抽取 LLM]
    → Evidence + Events + Wiki Drafts
    → Parser Validation / Quote Resolution
    → Graph Assembler [deterministic]
       ├─ Evidence Store records
       ├─ Subjects / Attributes / States
       ├─ Events / Event Facts
       └─ Fact Edge / Event Membership projections
    → Canonical Wiki Knowledge
    → Wiki Renderer [deterministic]
    → Graph Integrity Validation
    → Atomic Publication
       ├─ Embedding (獨立重試)
       └─ Dreaming (獨立管線)
```

「一個 LLM 階段」不代表任何長度的 Session 永遠只有一次實際 API 呼叫；可有受限重試、provider fallback，超限時不得暗中截斷。MVP 優先讓單一完整 Snapshot 在模型上下文預算內完成。

### 1.2 權威資料與衍生資料

- Source / Evidence：原始 Message、Source Version、Quote Span、Role、來源授權。

- Subject Wiki：Subject identity、Attribute Claim、State Claim、Canonical Wiki Knowledge。

- Event：完整描述性記憶、參與 Subjects、Event Facts、時間及 Evidence References。

- 衍生：Fact Edges、Event Memberships、Event Embeddings、Wiki Markdown、必要的 lexical indexes。不得另設平行權威事實資料。

- Dreaming 仍負責跨來源 Subject identity 合併；Ingest 不做同步全域 Matcher，不生成初始 Rewriter LLM 呼叫。

## 2. 實作前的 repository baseline 檢查

1. 確認目前 HEAD 與基準 commit 差異，閱讀根目錄及子目錄 AGENTS.md、現有測試命令、LLM Management 發布契約、Graph Memory DB migrations。

2. 搜索 `relation_abstractor`、`ingest-abstractor`、`graph_relations`、`wiki_merge`、`narrativeRef`、`graph_edge_evidence`、`graph_event_edge_evidence`、`stateSlotKey`、`factKind`、`relationLabel`、`RunCompletionObserver` 的全部引用（含 UI、tests、配置、SQL、CLI、API、文件、scheduler）。

3. 盤點實際部署的 PostgreSQL、測試用 SQLite、現有 Job、Artifact、現存記憶資料及 LLM Release Pin。不得假設 production 為空。

4. 確認 Hermes 原生 History 的資料來源、穩定 Message ID、角色、時間、session resume chain、context compression 對歷史的影響，及已提交 Profile Revision 的讀取方式。

5. 記錄會受影響的 Reader、Writer、Revoke、Browser、Dreaming、Embedding、Context Assembler、Storyteller。所有改動以實際依賴為準，以下路徑為基準 commit 的起點。

### 2.1 Migration 原則

- 本次未授權刪除現有 Graph Memory 資料。預設採保留資料的 migration，保留原始 Source、Job、Evidence、必要 provenance。

- V5 已發布資料若能無損轉換，從既有 Event、Membership、Edge、State、Attribute Evidence 建立 V6；不能可靠回填的資料標記並走受控重新 Ingest，不捏造 Evidence、角色、時間或 Message ID。

- 舊 Turn Source 沒有完整 Session History，不可宣稱已轉成完整 Snapshot。

- 正式切換前完成資料校驗、備份及相容性檢查；若無法無損轉換或現存歷史資料必須清除，先報告並取得使用者確認，不自行執行破壞性 reset。

- 只保留一套 V6 實際編譯與讀取語意。必要的一次性 migration / 歷史 Inspector 顯示映射不應演變成永久雙管線。

- 在已有 LLM pin 的 V5 Job 未排空前，不可直接透過改寫 release 設定讓舊 job 執行不相容契約；選擇排空或受控重新排程，記錄過渡方案。

## 3. Part 1 — Event-centric 單一 Parser 及資料模型收斂

### 3.1 Scope

先維持現有完成 Turn 的 delivery 機制，將 Turn 包裝為含 Message Boundary 的 Source（單一暫時 adapter），使用完整 V6 Parser/Assembler/Publication/Retrieve。待 Part 1 全部通過再啟動 Part 2。Part 1 不新增一套與舊管線並行的 Compiler。

### 3.2 Message-aware Source 與 Normalized Quote Matching

Session Source 統一使用下列概念契約（欄位名稱可依 repository 慣例調整，語意不變）：

```ts
interface SessionMessage {
  messageId: string;
  role: "user" | "assistant";
  timestamp?: string; // 原始已知時間；不可用攝取時間冒充
  content: string;
  start: number; // UTF-16, inclusive, in rendered RawSource.content
  end: number;   // UTF-16, exclusive
}
```

- Source Renderer 在程式端生成 boundary；標頭、分隔符不是 Evidence。

- Parser receives Message IDs、role、必要 timestamp、content；LLM 不生成 position/ID hash。

- Session quote 必須引用 messageId。在指定 Message 內先 exact、再 conservative normalized matching。Document 沿用 document span matching，messageId 不適用。

- 規範化範圍沿用現有 quote-resolver 的安全規則（NFC、允許的非語意標點、空白、Markdown emphasis）。不得改寫數值、版本、程式碼、否定語意或跨 Message 拼接。

- 多個不同位置均合法且無法確認唯一性時，不任意選第一個；交由既有 rejection / review / exclusion 政策。重複文字出現在不同角色的 Message 不會混淆。

- 成功後保存 original quote、原文 UTF-16 position / length、messageId；以 role 直接決定 attribution，禁止靠 quote 是否包含於其他 user/assistant 文字來猜。

- 對 legacy Source 沒有可信 boundary 的情況，保留 exact-only 或受控重建 boundary；不得假造 messageId。

- 保留敏感資訊 gate、Source integrity、Namespace 授權。不要把完整敏感字串寫入診斷。

主要程式：`graph/session-ingestor.ts`、`graph/quote-resolver.ts`、`graph/ingest-parser.ts`、`llm/validation/evidence.ts`、Source Store 及對應 schema。

### 3.3 Event-first Parser Schema

移除 Ingest 頂層 narratives、Relation Abstractor prompt/schema/LLM task。新版頂層只有：

```ts
type EvidenceDraft = {
  ref: string; messageId?: string; quote: string;
};
type FactDraft = {
  ref: string;
  fromRef: string; toRef: string;
  relation: string; text: string;
  relationType?: "action" | "association";
  certainty: "reported" | "inferred" | "disputed";
  timeText?: string;
  evidenceRefs: string[];
};
type EventDraft = {
  ref: string; title: string; summary: string;
  subjectRefs: string[];
  timeText?: string;
  evidenceRefs: string[];
  facts: FactDraft[];
};
type AttributeDraft = {
  kind: AttributeKind; text: string; evidenceRefs: string[];
};
type StateDraft = {
  property: string; value: string; scope?: string;
  eventRef: string; timeText?: string;
  certainty: "reported" | "inferred" | "disputed";
  evidenceRefs: string[];
};
type WikiDraft = {
  ref: string; name: string; type: SubjectType;
  identity?: string; aliases?: string[]; parentRef?: string;
  evidenceRefs: string[];
  attributes: AttributeDraft[]; states: StateDraft[];
};
type V6ParserOutput = {
  evidence: EvidenceDraft[];
  events: EventDraft[];
  wikis: WikiDraft[];
};
```

以上為目標概念契約，Codex 實作具體 Zod schema 時應沿用必要的 enum、字數、陣列及 token/byte budget 限制。不得把簡化 schema 擴成多層 ontology。relationType 如現有 Retriever 仍依賴 action/association，MVP 保留；待確認不需要再刪除。Fact 的 timeText 有獨立語意時解析，不強制所有 Fact 共用同一個時間。必要的相對時間 anchor 可引用先前已確定的 Event 或同 Event 的先前 Fact，保持約束且避免循環，不重建 Narrative 層。

### 3.4 Prompt 原則

- Event 是一段完整的描述性記憶（具體事件、活動、觀察或連貫情境）；先辨識事件再抽取其 Facts、Participants 及 Wiki 知識。

- Event summary 保留所有重要資訊、chronology、scope、negation、certainty、來源性質；不只重述第一條 Fact。

- Subject 必須有持續 identity 及獨立 retrieval value；同一 Snapshot 內重用 ref；版本、日期、純量不是 Subject。

- Attribute 是持續性知識；State 是特定 Event 中被觀察到的可變狀態，直接指向 Event 和原文 Evidence。單一 Subject 的狀態觀察可生成最小 Observation Event。

- 不把討論、提案、假設、否定或尚未執行的改變當作已建立的現實 State。

- Fact 是有證據支持的跨 Subject 語意關係，明確指定方向；不能因 co-occurrence 生成所有 Subject pairs。

- Zero-edge Event 合法，static knowledge 可以只有 Wiki/Attribute。沒有知識時允許空輸出。

- Evidence quote 必須可回溯同一 Message；保留原始措辭，不推測 offset、DB ID、UTC 時間。

- 助理建議不是已完成行為，助理陳述也不自動成為使用者確認。

### 3.5 模擬 Parser 輸出

Source Message：

- m1 (user): Alice 是 FeatureHub 的主要維護者。

- m2 (user): 2026-12-22 Alice 將 FeatureHub 部署至 **v2.1**。

```json
{
  "evidence": [
    {"ref":"q1","messageId":"m1","quote":"Alice 是 FeatureHub 的主要維護者"},
    {"ref":"q2","messageId":"m2","quote":"2026-12-22 Alice 將 FeatureHub 部署至 v2.1"}
  ],
  "events": [
    {
      "ref":"e1",
      "title":"FeatureHub v2.1 部署",
      "summary":"2026-12-22，Alice 將 FeatureHub 部署至 v2.1。",
      "subjectRefs":["s1","s2"],
      "timeText":"2026-12-22",
      "evidenceRefs":["q2"],
      "facts":[
        {
          "ref":"f1","fromRef":"s1","toRef":"s2",
          "relation":"deployed","relationType":"action",
          "text":"Alice 將 FeatureHub 部署至 v2.1。",
          "certainty":"reported","evidenceRefs":["q2"]
        }
      ]
    }
  ],
  "wikis":[
    {
      "ref":"s1","name":"Alice","type":"person",
      "evidenceRefs":["q1"],
      "attributes":[{"kind":"role","text":"FeatureHub 的主要維護者","evidenceRefs":["q1"]}],
      "states":[]
    },
    {
      "ref":"s2","name":"FeatureHub","type":"system",
      "evidenceRefs":["q2"],
      "attributes":[],
      "states":[
        {"property":"deployed_version","value":"v2.1","eventRef":"e1",
         "timeText":"2026-12-22","certainty":"reported","evidenceRefs":["q2"]}
      ]
    }
  ]
}
```

q2 經 Normalized Matching 還原包含 Markdown 的原始 Span。最終建立 2 Subjects、2 Wiki Pages、1 Attribute、1 State、1 Event、1 Fact Edge、2 memberships、2 個去重 Evidence Records。範例為模擬契約，不是實際 LLM 執行結果。

### 3.6 Validator 與 Graph Assembler

依序執行：

1. strict schema / budget 驗證，保留 raw output 和 token diagnostics。

2. Ref graph validation：refs 唯一，events/subjects/evidence/parent 參照完整；parent 和 temporal anchor 不得循環；fact endpoints 不同且屬於同 Event participants；State owner 必須是所屬 Event 的參與者。

3. Quote Resolution 及 provenance validation；Evidence 不可跨 Message，即使同字串也須辨識正確 role。

4. Attribute/State-level quote failure：若 claim 無合法 Evidence，排除該 claim 並記錄 diagnostic。非法結構參照、時間矛盾仍不得被過濾掩蓋。Wiki 或 Event 無必要有效 Evidence、Fact 引用無效 Evidence 時拒絕發布或引導 review，不可靜默發布 unsupported fact。保留 source-level 失敗原因。

5. Temporal resolver 使用原文時間與指定 Message/Source reference time；不將 ingest time 當 occurrence time；解析不到保留 unknown/uncertain。State 不依賴 Narrative；可引用 Event Time 但僅在確定適用時，保留 State 自身 timeText。

6. Allocate deterministic Subject / Event / Fact / Evidence IDs（以 namespace、source id/version、local ref 或 span 為基礎）；同版本重試必須一致。避免不同 Session 同名 Subject 被直接合併。

7. 建立 Event / Fact / Subject / Claim、Edge Projection、Membership Projection；Edge Builder 非語意推斷，純 mapping / validation / hashing。

8. 建立 Canonical Wiki Knowledge，確定性 render Markdown；保留現有 provenance、CAS 及 publication canonical digest 驗證，不為小幅運算成本犧牲一致性。共用同一 Builder。

9. Graph integrity：所有活躍 claims/facts/refs 都有合法來源，Edge 可由 Fact 重建，Membership 與 Event participants 一致；同一 graph publication 全有或全無。

### 3.7 Persisted data model

Evidence 為唯一保存原文範圍的 record：

```ts
interface EvidenceRecord {
  evidenceId: string;
  sourceId: string; sourceVersion: number;
  messageId?: string;
  position: number; quote: string; quoteHash: string;
  attribution: "user_stated" | "assistant_unverified" | "document_reported";
}
interface EventRecord {
  eventId: string; title: string; summary: string;
  time: Time;
  subjectIds: string[];
  evidenceRefs: string[];
  facts: EventFact[];
}
interface EventFact {
  factRef: string;
  fromSubjectId: string; toSubjectId: string;
  relation: string; text: string;
  relationType?: "action" | "association";
  time: Time; certainty: Certainty; evidenceRefs: string[];
}
interface FactEdgeProjection {
  edgeId: string; eventId: string; factRef: string;
  fromSubjectId: string; toSubjectId: string;
  relation: string;
}
interface EventMembership {
  eventId: string; subjectId: string;
}
```

Source namespace 作為所有鍵的 scope；ID 構造不可跨 namespace 混淆。Evidence 去重鍵須含 source/version、messageId（如有）、position/span，不只 quoteHash。Fact evidenceRefs 必須屬於所在 Event 的有效 evidenceRefs；Event Evidence 可由所有 Event-level 引用的 union 建立，以避免不一致。State / Attribute 保存自身 evidenceRefs，不複製完整 Quote；State 可直接關聯 eventId。

Edge Projection 可依讀取效能物化必要的 fact time / certainty / relationType / description 欄位，但僅由 Event Fact 產生且可重建，禁止獨立更新。舊 relation enum、factKind state、stateSlotKey、legacy relationLabel 等用途重疊欄位應移除；active/retracted/disputed 等語意不可遺失，若現行有管理功能，歸 Event Fact 或來源有效性處理。

建議 SQL：

- 新 `graph_evidence`（完整 Evidence record）以及 `graph_event_evidence`（Event–Evidence references/liveness index）。

- `graph_events` 保存 Event Facts、Participants、Summary、Time。

- `graph_fact_edges` 保留 projection；對 eventId/factRef 建唯一性約束。

- `graph_event_memberships` 改為 ns/event_id/subject_id 的關聯索引。

- Attribute/State claim record 保存 evidenceRefs；Subject identity/alias 的 source linkage 延用可靠授權證據。

- 移除 `graph_edge_evidence`、`graph_event_edge_evidence`；移除舊版 reader / writer 及索引前須完成 migration 驗收。

- Wiki Markdown、Canonical Knowledge、Dreaming Jobs、Event Embeddings 保留。

- 具體 migration ID、欄位命名、FK/索引由 Codex 依現有 schema 排定。PostgreSQL 為正式環境；SQLite 測試契約同步，不維護獨立 V5 語意。

### 3.8 同步更新 Retrieve / Explorer / Revoke / Dreaming

- `relatedEvents` 以 membership 找候選 Event；仍可用必要 lexical index，不靠舊 Edge Evidence join。

- `readEvent` 讀 Event + authorized live Evidence + Edge projections + canonical participants。Fact evidenceRefs 必須指向該 Event 下可靠有效的來源。

- `read(edge)` 透過 eventId/factRef 取得 fact 與其 Evidence，維持 Context/Storyteller 的來源追溯能力。可以在 reader 暫時組裝舊的 read DTO，但 DB 不重複保存 Evidence。

- Event Expander 的 activation 仍使用 Event Summary embedding；只沿實際 Fact Edge 擴展，禁止 Event-wide clique。Zero-edge event 可被檢索但不跨 Subject 傳播。保留 Fact-level temporal filter、canonical redirect/self-loop suppression、net budgets。

- Retrieve revalidation 須確認 Event/Fact/Evidence/Source 活躍且授權，防止撤銷後的 cached net / embedding 返回過期資訊。

- Explorer 的 Event Timeline、Focus Graph、Edge detail、Source Provenance 改讀 Event-centric API。展示原始 Message 引用；不是僅顯示 Event Summary。

- Source Revoke 與 canonical knowledge repair 透過 Event/Claim Evidence 找所有受影響記憶，阻止已刪除或過期來源、跨 Bot 未授權資料被讀取。若 Event 內容中有失效證據，禁止暴露未修復的整段 Summary；採 fail-closed 或依據有效資料重建，不可只去除單一引用而保留不可靠結論。

- Dreaming 的 identity 合併不複製 Event Fact/State Evidence；需正確處理 canonical redirects、已合併端點及撤銷。

### 3.9 Inspector 與 LLM Management

新 Stage IDs：

```text
source_admission → parser → graph_assembly → wiki_renderer → publication → embedding
```

- source_admission：記錄 source id/version/hash、message count、reference time、admission decision；來源驗證仍在 publication 再確認。

- parser：raw/normalized output、quote diagnostics、token usage、schema/prompt/model/validator fingerprint。

- graph_assembly：可檢查的 graph checkpoint 和 counts、失敗位置。

- wiki_renderer：Markdown / expectedRevision，保留現有 revision check，避免重用 stale CAS。

- publication：Atomic accepted summary；embedding 獨立狀態。

- 移除 relation_abstractor stage 與活躍 graph_relations LLM task、provider schema、配置 UI、task registry、相關 fingerprint/tests；受控遷移已發布配置，保留歷史 release 必要記錄。

- wiki_merge 僅允許在歷史 Artifact 顯示 read mapping；新 job 不再寫入。Checkpoint identity 升版，禁止將舊 schema checkpoint 重用於 V6。

- 各 stage 失敗不遺失原始候選輸出；對無法接受的結果依現有 retry/review 規則處理，不增加 LLM verifier。

### 3.10 主要程式入口（基準 commit）

`examples/copilotkit/server/` 下：

- graph/compiler.ts、ingest-parser.ts、parser-refs.ts、quote-resolver.ts、relation-abstractor.ts（拆出 deterministic assembler 後移除 LLM 路徑或檔案）

- graph/graph-types.ts、graph-store.ts、graph-sqlite-schema.ts、postgres-ingest-queue.ts、postgres-wiki-store.ts、postgres-source-store.ts、source-store.ts

- graph/stage-runtime.ts、stage-artifact-store.ts、publication-artifact.ts、ingest-actions.ts、ingest-inspector-store.ts、ingest-api.ts

- graph/canonical-wiki-knowledge.ts、wiki-renderer.ts、graph-retrieval-store.ts、event-expander.ts、memory-net.ts、event-embedding.ts、revoke.ts、graph-browser.ts、browser-store.ts、provenance-browser.ts

- llm/schema/、llm/prompts/registry.ts、llm/validation/、LLM config/control/release code、storage/migrations/

- 相對應前端 Explorer / Inspector / LLM Management、單元與整合測試。

### 3.11 Part 1 驗收（完成後可停止）

- mock LLM 記錄正常 Ingest 僅有一次 ingest-parser 語意抽取，沒有 ingest-abstractor、matcher、rewriter。

- 模擬輸出得到 2 subjects / 2 wikis / 1 event / 1 edge / 1 state / 1 attribute / 2 memberships / 2 evidence records。

- Session normalized Markdown/whitespace quote 成功，跨 Message、不同 role、歧義、數值修改、程式碼改寫測試不錯配；Document 行為不退化。

- State 不帶 narrativeRef 即可建立；單 Subject observation、zero-edge events、static wiki、empty result 均正常。

- 多 Subject event 只產生 parser 指定的 directed facts，不能生成 co-occurrence edges。

- Ref、time、evidence、lease、CAS、ACL、revocation 錯誤不造成 partial publication；成功 retry 不重複發布。

- Verify retrieve 多跳、temporal filtering、Event Summary embedding、Explorer、Storyteller citations、Dreaming merge/revoke 端到端正常。

- 遷移驗收涵蓋既有資料或禁止不安全變更；PostgreSQL integration + SQLite unit tests 皆通過。

- UI stage label 正確，raw/normalized output 可檢閱，LLM Management 不顯示可用的 Abstractor task。

## 4. Part 2 — 完整 Hermes Session Snapshot Ingest

### 4.1 改動目標

停止每個 Run 完成後觸發 Graph Ingest。Run completion 仍更新 Host 的 session activity / durable metadata，但只在 Session Admission 條件滿足時建立完整的 Session Snapshot。Runtime 的 Part 1 V6 編譯管線不再因 Session 單位改動而重複設計。

### 4.2 權責與 Source contract

Host 是 Hermes 原生歷史權威來源；Runtime 不讀 Hermes DB、不使用 AG-UI frontend history 當唯一權威。

```ts
interface SessionSnapshot {
  namespace: Namespace;
  threadId: string;
  nativeSessionId: string; // tip，可變，不能單獨作為 logical session identity
  logicalSessionId: string;
  snapshotVersion: number;
  profileRevision?: string;
  capturedAt: string;
  messages: Array<{
    messageId: string;
    role: "user" | "assistant";
    timestamp?: string;
    content: string;
  }>;
  contentHash: string;
}
```

- Scope 包含 principal/project/bot/thread；以穩定 logical session identity 關聯 resume chain。不得將不同 logical conversations 因共用 bot 混為同一 Source。

- Host 從已提交、成功的 Hermes history 讀取完整 User/Assistant 對話，依原始順序、穩定 Message ID、原始 timestamp 保存。Native session tip 和壓縮/續接機制須實測；若現有接口無法恢復完整可見歷史，先補齊可驗證的 Host export（必要時維護 committed visible transcript），不可僅拿 LLM compressed context 或單次 final_response 冒充完整 History。

- 排除 system prompt、tool call/result、reasoning、未提交的 streaming/failed/interrupted turn。若 assistant 訊息有工具中間訊息，僅保留實際可見且已完成的 user/assistant 對話。

- Snapshot 不可在未完成的 turn 上生成不一致版本；對讀取後有新 Run 提交的競態，使用 Profile Revision / sequence fence，重新取樣或只依已明確提交的 revision 建立 immutable snapshot。

- 原始 Message ID、timestamp 無資料時明確 absent/unknown，不猜測或用 ingest timestamp 補。

- Content hash 根據 canonical ordered messages 計算；不含 capturedAt 等每次重試會變動的欄位。Server 驗證來源、大小、hash、role、順序、scope。Storage 中原文和 message map 同版本不可變。

### 4.3 Session Admission Policy（MVP 預設）

| 觸發 | 行為 |
| - | - |
| Session 正在 Run | 不抓取未提交狀態 |
| 明確結束/封存 | 立即評估並攝取完整 Snapshot |
| 已完成 Turn 且閒置 30 分鐘、歷史達到足夠門檻 | 建立 Snapshot |
| 歷史未變更 | 不生成新版本、不重複 LLM |
| Session 在 Ingest 中有新內容 | 既有 immutable snapshot 不變；下次 admission 處理新版本 |
| 預算超限 | 不靜默截斷；顯示可診斷的 too-large 狀態並可重試；必要才設計有界分段，須保留完整訊息/時間/證據及一致 ref，非本 MVP 硬性要求 |

30 分鐘為可設定的初始值，不是既定 production 參數。足夠門檻先用簡單可設定的 completed turns / bytes 條件，建議預設至少 1 個合法 completed turn 並有非空可見內容，避免短但重要的資訊永久不入庫；若設定更高門檻，明確結束/封存仍須 flush。不要新增額外 LLM 資訊價值 Planner。實測 context window、max output tokens 與 schema cap，限制完整 Snapshot 大小；超限時先讓管理者知道，不能標成成功無知識。

保留現有敏感資訊規則：MVP 整份 Snapshot 不符合敏感資訊 gate 時 quarantine/skip 並記錄 sanitized reason，不把秘密寫入 Graph artifacts。避免逐條靜默刪除重要歷史而改變含義；進階 redaction 不在本 MVP。

採 durable activity ledger / scheduler（優先重用既有 worker/outbox/dispatch 與 scheduler 能力）；不可依賴 process-local timer 作為 Cloud Run 多 instance 的唯一觸發。用 DB clock、idempotency、lease / fencing 防競態，不建立每 Session 的 Cloud Scheduler Job。顯式結束接口若不存在，提供 session admission/finalize 的最小管理接口並配合 idle fallback，先不擴張無關 UI。

### 4.4 Host delivery

基準路徑：

- hermes_agui/core/service.py（Hermes history, resume tip）

- hermes_agui/session_manager.py

- hermes_agui/storage/host_runs.py（已成功提交 profile/run）

- hermes_agui/storage/runs.py、profile.py、run_outbox.py

- hermes_agui/storage/completion_delivery.py、completion_http.py、completion_tasks.py

- Runtime graph/completion-api.ts、session-ingestor.ts、ingest-store.ts、postgres-source-store.ts、postgres-ingest-queue.ts

- 若 local RunCompletionObserver 仍使用，改為同一 Snapshot admission contract 或停用直接 per-turn Ingest。

保持 authenticated delivery、epoch fence、重試與 at-least-once outbox 保障。Completion payload 從 user/assistants turn 改為版本化 SessionSnapshot（現有 /internal/graph/completions 可受控更新或明確 versioned endpoint；只保留一條活躍 ingestion path）。Runtime 成功持久化 Snapshot/Job 後才 acknowledgement，重複投遞必須取得同一 Job，而非重複資料。

### 4.5 Snapshot version 與 Atomic Replacement

目前 Source store 對 session completion immutable，且舊 Source reader 可能以存在 newer version 即失效。V6 不可直接沿用該更新邏輯。新增 source logical identity + active snapshot pointer + immutable candidate version；同 namespace/logicalSessionId 維護單調版本、content hash、active revision。區分 candidate/pending、published active、superseded、revoked。

```text
V1 active
  → V2 snapshot candidate + pending job
  → Parser / Assembly / Renderer
  → Atomic Publication (CAS expected active V1)
       ├─ new graph & wiki revisions
       ├─ activate V2
       ├─ invalidate V1-derived live projections / canonical dependencies
       └─ completed job & accepted artifact
  → V2 active (V1 remains archival, not retrievable)
```

- V2 尚未完成時 V1 繼續可檢索，不得因發現 newer pending version 就排除舊有效資料。

- V2 failure/retry 不撤掉 V1；V2 success 後舊資料不與 V2 重複有效。

- 同一 Snapshot key 建議 hash(namespace + logicalSessionId + contentHash)，另有 version/sequence fence 防 stale delivery 覆蓋最新 active。重複通知、重新 claim 及發布結果一致。

- 新 Source Version 即使 records IDs 改變，也不得把舊版本造成的 Canonical Cluster、Wiki、State、Edges、Embedding、Dreaming 工作留為有效資料。處理跨 Session 已合併之 subject 時，只移除被 supersede 的來源支持，保留其他仍有效的來源 claims；canonical root/redirect repair 必須安全。若無法在同一交易安全重建所有受影響 canonical projections，交易內將其失效並設 repair/outbox，reader fail-closed 直到重建完成，不能呈現舊的錯誤知識。

- Source revoke 必須涵蓋 pending candidate、active snapshot、已分享的副本（依現有政策），防止正在執行的 job 重新啟用已撤銷來源。

- Source / Wiki objects 可先上傳再 commit，PostgreSQL active pointers 及 Graph visibility 為原子性權威；不要求 Object Storage 參與 DB transaction。未引用 staging objects 依現有維護策略回收。

- Event Embedding 在 commit 後執行；失敗不回滾出版結果。讀取僅允許 active snapshot 的有效 events。

### 4.6 端到端情境測試

A. 多輪 Session：

1. user: FeatureHub production 目前 v2.0。

2. assistant: 建議升級 v2.1。

3. user: 先在 staging 測試。

4. assistant: 已整理測試步驟。

5. user: 2026-12-22 Alice 已將 production 部署至 v2.1。

- 前 4 次 Run 完成時不建立 per-turn Ingest；admission 後一次性 Snapshot 含全部已提交可見訊息。

- Parser 不把建議當已完成部署，保留 v2.0 的歷史觀察、staging 和 production scope、v2.1 的事件狀態，不因後文抹掉仍具歷史價值的資訊。

- Source evidence 可 trace 到當時 Message，Event time 不是 capture time。

- 普通可容納的 Session：mock 單一 parser 呼叫；同 Snapshot 重送不再呼叫。

B. 閒置攝取後繼續對話：

- V1 active → 新訊息 → V2 pending → 模擬 parser fail → V1 still active。

- 重試成功 → V2 active → V1 不再被 Retrieve/Explorer/Embedding 使用。

- 同時送達 stale Snapshot、重複 outbox、Worker restart、lease lost、兩個並行 finalize，不能錯誤切換或重複發布。

C. 安全與邊界：

- 不同 bot/project/thread history 不可混入；敏感資訊 skip/quarantine；不存在/失效 source 拒絕。

- resume chain、多 Profile Revision、context compression、failed/interrupted turn、空 history、回覆含格式、超限、短 session finalize。

- session revoke 正在處理時不得 resurrection；canonical merge 跨 sources 後 supersede 保留仍有依據的其他來源。

- Event Expansion / Storyteller citations / Explorer / Dreaming / Embedding 回歸。

### 4.7 Part 2 完成條件

- 只有 session-level Snapshot 會自動建立新 Session Ingest Job，無 per-turn legacy writer/observer 偷跑。

- idle/finalize/duplicate/snapshot replacement 政策具持久化狀態，可在 Cloud Run restart 後繼續。

- Part 1 Pipeline 未引入第二個語意 LLM 或全域 Matcher。

- 所有 Source、Job、Event、Claim、Wiki、Evidence 的 Reader 遵守 active snapshot pointer。

- production migration / rollout 已有可執行步驟，保留現有有效記憶或經使用者確認的遷移政策，沒有隱含 reset。

- 對管理者提供 snapshot version、message count、admission reason、job state、publication state 及失敗診斷；不增加獨立複雜管理系統。

## 5. 共通測試、交付及部署規範

1. 每個 Part 先跑現有相關 tests，再新增針對契約及失敗模式的 tests。使用 repo 當前既有 test runner/package manager，依 AGENTS.md 與測試腳本執行；不捏造成功結果。

2. 最低測試範圍：TypeScript schema/typecheck/build、Python Host completion/admission tests、PostgreSQL migration/replay/integration、SQLite graph pipeline、LLM registry/release、frontend Explorer/Inspector、Retrieve、Dreaming、revoke。Mock LLM 可確定性記錄呼叫次數，再用少量代表性 fixtures 驗證 prompt 輸出；實際 provider 測試須使用授權設定。

3. 保留 Stage Artifact / checkpoint retry；Graph Assembly 和 Parser 設計變動時升 fingerprint，使舊 checkpoint 不被誤用。Publication transaction 為不可分割 commit；禁止為移除冗餘而撤掉授權、lease、revocation、CAS、有效來源驗證。

4. 每 Part 產出簡潔報告（建議 `docs/GRAPH_MEMORY_V6_PART_1_REPORT.md`、`docs/GRAPH_MEMORY_V6_PART_2_REPORT.md`）：完成範圍、實際 schema/migration、刪除的 legacy path、測試命令及結果、模擬 trace/count、已知限制、部署影響、下一階段 blockers。

5. 部署環境如有變更：先讀 `docs/deployments/` 最新部署報告與當前 `deploy/gcp/deployment.state.json`；依 stateful 部署原則更新 desired state，另寫版本專屬 migration/rollout 說明。通用入口 `docs/CODEX_DEPLOYMENT.md` 不應累加特定版本的說明，僅在通用步驟本身有變動時修改。

6. 若涉及 manager release、Cloud Run worker/scheduler、Host/Runtime 內部 API contract，說明部署順序、舊 Job 排空、schema migration 及版本切換條件。不可在不相容的 Host/Runtime/API/schema 版本間靜默遺失 Snapshot。確認部署後，再刪除過渡 routing。

## 6. 非目標與 MVP 控制

- 不重設現有 Graph 資料、不改寫長期 Event Retrieval 演算法、不重新設計 Dreaming identity merge。

- 不新增 ontology / relation classifier / second LLM verifier / Parser-to-Abstractor fallback；不以 regex 推斷語意關係。

- 不把 Event participants 自動建成 fully connected graph。

- 不在本次優化引入自訂向量模型或重新選 embedding provider。

- 不先以大型分散式排程平台解決 session idle，重用既有 durable outbox/worker/scheduler。

- 不為消除少量 deterministic CPU 開銷而放棄 canonical evidence consistency check。

- 超長 Session 自動跨 chunk identity/event 合併屬後續擴展；MVP 明確失敗/診斷，不隱性截斷。

## 7. 交付 Codex 的執行指令

先獨立完成 Part 1，通過 acceptance gate 並提交報告。若無 blocking issue，再開始 Part 2。每次提交均須是可測試的完整一致路徑，避免半套 schema 或缺失 Reader。若實際 repository HEAD 與基準有重大差異，先記錄差異及最小調整；不回退使用者其他改動。

最終檢查：

- [ ] Session Exact + Normalized Quote Matching 安全啟用。

- [ ] wiki_renderer 正式取代 wiki_merge。

- [ ] State 不依賴 Narrative。

- [ ] 唯一 Parser 語意抽取階段；沒有活躍 Abstractor。

- [ ] Event 為權威描述性記憶，Edge 與 Membership 為確定性可重建投影。

- [ ] Evidence 只保存一次，精確可由 Fact/Claim 追溯 Message。

- [ ] Retrieve/Explorer/Revoke/Dreaming 對新模型一致。

- [ ] 完整 Session Snapshot 在 idle/finalize 攝取；未變更不重複。

- [ ] Snapshot 替換與 Graph Publication 原子一致，失敗保留舊有效版。

- [ ] 保留必要安全、可觀測性、重試、回復與部署狀態文件。

- [ ] 任何未完成、測試未通過、預算超限或 migration 風險均明確報告，不以預期結果代替實測。
