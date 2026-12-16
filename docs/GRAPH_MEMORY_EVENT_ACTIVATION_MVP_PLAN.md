# Graph Memory Retrieve — Event-based Spreading Activation MVP 實作計畫

- 專案：https://github.com/jiangweitaiwan/hermes_agui.git
- 目標分支：main（由 coding agent 在最新 main 上建立實作分支）
- 定案日期：2026-12-17
- 範圍：Runtime Graph Memory 的 Retrieve 改版，以及支援 Event Embedding 所必要的 Ingest、資料庫、設定與測試修改
- 本文件為實作規格，不代表程式已修改或已部署。建議以 v4 作為新版 retrieval mode 名稱；若 repo 已使用該名稱，選用不衝突的名稱。

## 1. 目標與定案

將現有以 Narrative 全域匹配 Fact Edge seeds 為主要召回方式的 Retrieve，改成從 Subject 出發，透過 Event 語意相似度激活，再沿 Fact Edge 多層擴散的機制。

~~~text
User Message + recent conversation
    │
    ▼
PLANNER (LLM)
    ├── retrieve=false → 正常 Agent Run，不載入 Graph Memory
    └── retrieve=true  → standalone query
                              │
                              ▼
                         PARSER (LLM，沿用)
                        /              \
                query subjects       query narratives
                      │                │
                MATCHER                │ 一次性 embedding
             (keywords + aliases)      │
                      │                │
                matched subjects       │
                      └───────┬────────┘
                              ▼
                          EXPANDER
                  Subject → Related Events
                   → Event similarity / Top K
                   → activated Event
                   → adjacent Fact Edges
                   → next Subject frontier
                   → repeat
                              │
                              ▼
                          Memory Net
                  Subjects + Events + Fact Edges
                              │
                       Wiki Page lookup
                              │
                              ▼
                        STORYTELLER (LLM)
                              │
                              ▼
                       Context Assembler
                 1. Event Story
                 2. Subject Knowledge
                              │
                         Runtime reference
                              │
                         Hermes Agent
~~~

### 1.1 已確認且不得變更的架構決策

| 模組 | 定案 |
|---|---|
| Planner | 判斷是否需要長期記憶；需要時依近期對話重寫獨立 Query |
| Parser | 沿用現有 Query Parser prompt、schema、時間欄位 |
| Matcher | 繼續使用關鍵字匹配，放寬 Name / Alias 比對；**不建立 Subject Embedding、不做 Subject 向量搜尋、不新增 Matcher LLM** |
| Event Embedding | 使用 Ingest Parser 對應該 Event 的原始 Narrative |
| Expander | 只從 matched subjects 開始；針對目前 Subject 的 Related Events 比對 Query Narrative 與 Event Narrative |
| 排名單位 | 每個 Subject 的 Top K **Events**，不是 Top K Fact Edges |
| 傳播 | 激活後，完整的有效 Event 事實納入 Memory Net；只有當前 Subject 直接相連的 Fact Edges 能傳播到下一層 |
| Activation | 各層使用同一個原始 Query Narrative 的 embedding，不做距離衰減、不累乘前一層權重 |
| Recall | 取消新版中的全域 Narrative → Edge seeds 分支；沒有 Subject 命中則不擴散，不自動 fallback 舊版 |
| Storyteller | 以 Memory Net 為依據撰寫流暢的事件敘事，使用相關 Wiki Page 補充背景 |
| Context | Event Story 與 Subject Knowledge 分開輸出 |
| 安全與時間 | 保留 namespace、來源有效性、撤銷、時間解析、state slot、預算、runtime reference 安全邊界 |

### 1.2 MVP 非目標

- Subject Embedding、語意 entity linking 或 Ingest Matcher 重設。
- 全域 Event / Edge 向量搜尋 fallback、混合召回、learned synaptic weights。
- 路徑最佳化、中央性計算、圖學習、跨 Session 自動合併 Event、重新定義 Ingest Parser/Abstractor schema。
- 新增 Storyteller LLM Validator、Retrieval Explorer UI、Ingest Inspector UI 重做。
- 更換資料庫、強制導入新的向量資料庫、修改 Hermes Host 原生工具或部署基礎設施。
- 本次不強制刪除舊版 Edge Embedding 資料或舊 retrieval mode；保留明確回退能力，驗證新版後另行清理。

## 2. 開工前：確認現行程式與最小修改面

以下為先前 main 追查到的路徑，以 examples/copilotkit/server/ 為相對根目錄。Coding agent 必須先核對最新 main、AGENTS.md、相關 schema/migrations 與測試，實際命名如不同以 repo 為準；不要為了符合本文的示意 API 重建平行基礎設施。

| 既有位置 | 工作 |
|---|---|
| memory/pipeline.ts | 保留有效新 user run 與 resume guard，接入 Planner |
| memory/runtime-memory-manager.ts、memory/v3-orchestrator.ts | 新版 orchestration、配置與 timeout；不自動走舊召回 |
| graph/query-parser.ts | 直接重用現行 Query Parser |
| graph/structured-retriever.ts、graph/v2-retrieval-store.ts | 共用 scope / active reads / aliases / provenance；新版採 subject-event expansion |
| graph/edge-embedding.ts 及 embedding provider 路徑 | 共用 embedding 客戶端、model fingerprint、維度、timeout |
| graph/net-builder.ts | 重用有效 source/evidence checks、去重和預算概念，改成 Event-first Net |
| graph/query-temporal-resolver.ts、graph/temporal-view.ts | 沿用時間解析與有效狀態選取 |
| memory/storyteller.ts、story-validator.ts、Context Assembler | 新版 grounded free-form story、雙段 Context |
| Graph Ingest publish、embedding job、graph_event_edge_evidence 等 | 核對 Event ID 如何形成、Narrative 如何與 Event 綁定、更新/撤銷行為 |
| LLM Management task catalog/config/schema、部署文件 | 新增 Planner 設定；沿用 Query Parser、Storyteller、Embedding 資源配置 |

開工時記錄 base commit，列出實際 Event ID、subject/alias、evidence、embedding 儲存方式及目前有效的 retrieval mode 預設值。本文不指定未確認的資料表結構或 GCP 線上狀態。

---

## Part 1 — Event 資料與 Embedding（Ingest 最小增修）

### 3. Event 作為可檢索單位

沿用已存在的 Event 身份與 event-edge evidence 關係。每個 Event 使用 Ingest Parser 抽取的、對應該 Event 的 Narrative，不使用整個 Session、不將 Edge Embeddings 平均、不呼叫額外 LLM。

邏輯資料結構（不是要求建立冗餘欄位）：

~~~ts
type EventRetrievalRecord = {
  namespace: NamespaceKey;
  eventId: string;
  narrative: string;             // 對應此 Event 的 Parser Narrative
  narrativeDigest: string;
  embedding: number[];
  embeddingFingerprint: string;  // 與現有 provider/model/dimension 規則一致
  // 可由既有關聯查詢取得：
  // subjectIds、factEdgeIds、source/evidence refs、時間資訊
};
~~~

### 3.1 實作原則

1. 追查 ingest 的 Parser Narrative → Abstractor → Event ID → Fact Edges；建立可驗證的對應關係，不假設一段 Session 就是一個 Event。
2. 在正常 publish/event persistence 階段保留原始 Narrative（若 repo 已有可靠欄位則直接沿用），及其來源/版本關係。
3. 重用 Ingest embedding job，對 Event Narrative 計算 embedding；資料變更時依 digest/fingerprint 更新。維度使用現有已發布的 embedding 配置（此前設定為 2048，實作時需核對），不另設一套模型。
4. 相關 Event 必須可由 Subject 的有效 incident Fact Edges 及 Event membership 找到。優先使用既有關聯與索引；只有缺少必要路徑才新增索引/最小關聯儲存。
5. 如需新表，建議採 namespace + eventId（及既有版本身份）作 key，記錄 Narrative/embedding/revision/fingerprint；不複製整份 Wiki 或 Edge。重用既有持久化格式與 job 生命週期。
6. 原始 Narrative、來源、有效事件關聯、embedding 必須一致。來源撤銷、替換或刪除時，舊 Narrative/embedding 不得繼續被召回或載入。若 Event 有多個來源且無法安全重建仍有效的 Narrative，先標為不可檢索，重新產生後才恢復。
7. Job retry/idempotency：同一 namespace、Event、revision 和 fingerprint 不重複新增資料；失敗可重跑。尚未有有效 embedding 的 Event 不進入排名。
8. 舊版 Event 若沒有完整 Narrative：優先從已保存的 Parser 結果或原始有效來源重新 Ingest。無法取得可靠 Narrative 時明確列為未完成遷移，不以 Edge 描述平均/拼接冒充原始 Narrative。舊資料不影響新版的安全讀取。
9. 若現有 Fact Edge（例如 state/association）無 Event ID，核對是否能透過既存 evidence 對應原始 Narrative。禁止 Retrieve 時自造 Event 或繞回全域 Edge 匹配；無法綁定者暫不作擴散候選，列出數量與影響。原有 state slot 的時間選取能力保留，不能將「未索引」誤報為「沒有記憶」。

### 3.2 資料遷移及準備狀態

- Additive migration，支援舊版讀取；不 reset DB、不直接刪除 Edge Embedding。
- 提供可重跑、可分批的 Event embedding backfill/re-ingest 入口，沿用現有 worker/管理方式，輸出 eligible / ready / missing narrative / failed / stale 數量。
- 新版 rollout 前確認可檢索事件的索引就緒程度，記錄不支援的歷史資料。
- 如 embedding model/fingerprint 不一致，禁止比較不同空間的向量；用既有 re-embedding 流程重建。

交付：schema/migration（若需要）、Event storage/read interface、Ingest embedding 更新、回填入口及測試。

---

## Part 2 — Planner、Parser 與 Keyword Matcher

### 4. PLANNER

只在符合現有 Pipeline guard 的新 user run 呼叫。Resume、內部工具回圈、沒有可用文字訊息或 Memory 未啟用時，維持原有 bypass。

輸入：當前使用者 Message + 有界近期對話（沿用已有可信 conversation history，不加入其他 bot/thread 資料、不把先前注入的 runtime memory 當成新使用者訊息）。

最小輸出 schema：

~~~ts
type PlannerResult =
  | { retrieve: false }
  | { retrieve: true; query: string };
~~~

Prompt 要求：
- 當問題涉及過往決策、事件、已學習的個人/專案知識，或現有上下文不足，選擇 retrieve。
- 純問候、翻譯/改寫當前提供的文字、目前對話已足以完成的任務，跳過 retrieve。
- Query 必須保留使用者意圖、時間與條件；以近期對話解析「他、那個專案、上次」等指涉，不得補造實體或事件。
- 不回答使用者問題、不使用工具。

Planner 使用現有 LLM task registry/provider client；新增 Planner task、prompt、schema，支援 LLM Management Save Draft / Publish 與現有 timeout/token 配置。不得硬編碼 provider/model 或新增 credential 路徑。

Planner 失敗、timeout 或 invalid output：記錄原因，MVP fail-open 至正常 Agent Run（無 memory context），不偷偷啟動舊檢索。避免讓長期記憶故障擋住聊天。

### 5. PARSER

- 沿用現有 Query Parser prompt/schema，傳入 Planner 的 query，不傳整段對話。
- 沿用 subjects、narratives、intent、time、subjectRefs 等已有欄位與驗證。
- 每個有效 narrative 在 EXPANDER 開始時只 embedding 一次；多個可批次，所有擴散層重用。
- Parser 回傳零 subjects：直接空結果，不執行全域向量搜尋。
- Parser 回傳 subjects 但無 narratives：仍執行 Matcher，回傳命中 Subject 的有效 Wiki 資訊；不任意激活所有 Related Events。
- Parser 失敗：正常 Agent Run，不載入舊版 context。

### 6. MATCHER：keyword + aliases

這是本次使用者唯一修正的決策。**不實作 Subject Embedding。**

輸入：Query Parser subjects。對每個 query subject 提取現有 name 及 aliases 欄位（沒有就只用 name）；從授權 namespace 的 Subject canonical name 與現有 stored aliases 查詢。

推薦放寬規則（MVP 具體化）：

1. 共同 normalize：沿用現有 NFKC、lowercase、trim；將空白、常見名稱分隔符做一致比較，另保留原規則的 exact key，避免將不同實體永久合併。
2. Exact canonical name / alias：最高優先。
3. 任一 query name/alias 與任一 stored name/alias 經格式正規化後完全相同：次優先；例如 FeatureHub / Feature Hub。
4. 在 query 候選詞與 stored 候選詞之間做雙向包含匹配；中英文皆能匹配，不依賴英文完整詞分割。避免短字濫匹配：英文/數字片段小於 3 字元、中文片段小於 2 字元只允許 exact match；英文部分匹配優先使用詞邊界。有特殊短名稱但未 exact 命中時不猜測。
5. 以匹配類別、匹配長度/覆蓋率、穩定 subjectId 排名。Parser 的 type 可做排序輔助，不作硬性過濾；同名異義候選不得因此合併成同一 Subject。
6. 若存在 exact matches，優先採 exact 類別的候選，避免部分匹配把太多同名片段加入；若無 exact，才採放寬匹配。每個 Query Subject 最多 Top K（初始 3）。跨 query subjects 以 namespace + subjectId 去重並保留最佳匹配資訊。
7. 所有候選需通過現有 source validity、ACL、namespace 檢查後才能成為 seed。SQL 使用參數化，LIKE 中 %、_ 等字元視為 literal，不讓使用者擴大任意查詢範圍。設置合理候選限制/timeout；若截斷須記錄，不能把未查全當成完整結果。

~~~ts
type MatchedSubject = {
  namespace: NamespaceKey;
  subjectId: string;
  querySubjectIndex: number;
  matchedAlias: string;
  matchKind: "exact" | "normalized_exact" | "partial";
  // 選填：供 debug 的 keyword rank / coverage；不是 embedding score
};
~~~

只返回匹配到的 Subject 及 match evidence，尚不讀取 Wiki Page、不搜尋 Fact Edges、不執行擴散。不修改 ingest identityKey，也不修改任何 Wiki/Subject identity。

交付：Planner task、orchestration guard、Keyword Matcher、Parser reuse、對應單元測試。

---

## Part 3 — EXPANDER 與 Memory Net

### 7. Related Events 查詢

對目前 frontier 的任一 Subject S：

~~~text
S → 有效 incident Fact Edges
  → Event membership/evidence
  → 去重的 Related Event IDs
  → 有效 Event Narrative Embeddings
~~~

限制於同一授權 namespace。Related Events 的邏輯候選集合是所有與 S 有有效 Fact Edge 關聯的事件，而不是整個 Graph，也不只是前 N 個任意 Event。

### 7.1 Event Activation

對每個 query narrative 的向量 q_i、Event e 的向量 v_e：

~~~text
score_i(e) = cosine_similarity(q_i, v_e)
activation(e) = max(score_i(e))    // 多 Narrative 時取最大匹配值
~~~

最大值只在時間條件相容的 narrative-event 組合上計算；保留 contributing narrative index 以支援 temporal view/診斷。時間未指定沿用現有 Query reference/time semantics；不得因 embedding 高分而覆蓋明確時間查詢。

- 同一 Retrieve request、同一 namespace + eventId + revision 的分數快取，不重算。
- 不使用 Subject keyword rank 乘 Event score，不使用前一跳分數，不做衰減。
- 不對 Edge 做 embedding 比對或寫回每次 Query 的動態權重。
- threshold 先過濾，再選每個 Subject 的 Top K Events（分數降序，eventId 穩定 tie-breaker）。
- 相同 Event 出現在多個 Subject 的候選中時可重用分數；已激活事件仍可參與當前 Subject 的 Top K 與傳播，不因去重而從候選排名中剔除。
- 使用既有向量儲存及查詢方式。若現有 PostgreSQL 可在限定相關事件集合後計算 Top K，優先使用；否則分批讀取/比較並維護小型 top-K 結構，不要求為 MVP 強制新增 pgvector 或外部向量 DB。避免把所有大向量無限制搬入記憶體。達 deadline 或掃描預算時明確標記截斷；不可將任意截斷誤稱為精確 Top K。

### 7.2 傳播機制：完整 Event 入 Net、沿直接 Edge 擴散

例：Event E 包含 A—B—C—D，初始 seed 只有 A。

- 在 depth 0，若 E 通過閾值且入 Top K，E 中所有有效且允許呈現的 edges/subjects 一次加入 Memory Net。
- 但 depth 1 frontier 只有與 A 直接相鄰的 B，不包含 C、D。
- depth 1 處理 B 時，若 E 仍是 B 的合格 Top K，可使用 E 已緩存的分數，沿 B—C 激活 C；若另一 Event F 排進 Top K，也可沿 F 的直接邊傳播。
- 不因 C、D 已加入 Memory Net 而把它們視為已傳播。Net membership 與 Active Frontier 必須分離。
- Traversal 可沿 Fact Edge 正向或反向發現相鄰 Subject，但保留原始 Edge 方向及語意，不建立反向事實或推導新 Edge。
- 某 Event 若包含不連通的有效子圖，可保留完整 Event 資料，但未經實際 Edge 到達的 Subject 不可成為 frontier。

### 7.3 建議 BFS 偽碼（與 repo 介面對接）

~~~ts
const net = new MemoryNet();
net.addSeeds(matchedSubjects);
if (!queryNarratives.length) return net; // wiki-only

let frontier = stableUnique(matchedSubjects);
const discoveredSubjects = new Set(frontier.map(subjectKey));
const expandedSubjects = new Set();
const activatedEvents = new Set();
const scoreCache = new Map();

for (let depth = 0; depth < maxDepth && frontier.length; depth++) {
  const nextFrontier = [];
  for (const subject of frontier) {
    if (deadlineExceeded()) return truncate(net, "deadline");
    if (expandedSubjects.has(subjectKey(subject))) continue;
    expandedSubjects.add(subjectKey(subject));

    const candidates = await relatedEvents(subject, scope, signal);
    const ranked = await scoreEligibleEvents(candidates, queryVectors, scoreCache);
    const topEvents = stableTopK(ranked.filter(e => e.score >= threshold), topK);

    for (const event of topEvents) {
      const validEvent = await readAuthorizedEvent(event, scope, signal);
      if (!validEvent || !hasValidIncidentEdge(validEvent, subject)) continue;
      if (!activatedEvents.has(eventKey(event))) {
        // 原子加入完整有效 Event；超過 Net 預算就跳過該 Event，不任意切斷其事實。
        if (!canFitEntireEvent(net, validEvent, limits)) {
          net.markTruncated("net_budget");
          continue;
        }
        net.addEvent(validEvent, event.score, depth + 1, subject);
        activatedEvents.add(eventKey(event));
      }
      // 即使 Event 已在 Net，也可以從不同 Subject 沿它的 Edge 傳播。
      for (const edge of validEvent.edges) {
        const neighbor = otherEndpointIfIncident(edge, subject);
        if (!neighbor || discoveredSubjects.has(subjectKey(neighbor))) continue;
        discoveredSubjects.add(subjectKey(neighbor));
        nextFrontier.push(neighbor);
        net.recordActivationPath(neighbor, subject, event, edge, depth + 1);
      }
    }
  }
  frontier = stableUnique(nextFrontier);
}
return net;
~~~

偽碼為控制流程示意；實作者需接入既有 abort signal、deadline、證據/來源重讀和錯誤處理，不必逐字採用。每個 Subject 只擴展一次（BFS 首次到達即最短 hop），保留到達路徑；每個 Event 只加入 Net 一次，但不禁止重複用於合法的鄰接傳播。若已激活 Event 的 revision/有效 evidence 在過程中變更，按既有 revalidation policy 重建或丟棄，不混用版本。

### 8. Memory Net

邏輯型別：

~~~ts
type ActivationPath = {
  namespace: NamespaceKey;
  fromSubjectId: string;
  toSubjectId: string;
  eventId: string;
  edgeId: string;
  depth: number;
};

type ActivatedEvent = {
  namespace: NamespaceKey;
  eventId: string;
  activationScore: number;
  depth: number;  // 第一次激活層數，seed depth = 0
  activatedBySubjectId: string;
  matchedNarrativeIndex: number;
  edgeIds: string[];
  evidenceRefs: string[];
};

type MemoryNet = {
  seeds: MatchedSubject[];
  subjects: Subject[];
  events: ActivatedEvent[];
  edges: FactEdge[];
  provenance: EvidenceRef[];
  activationPaths: ActivationPath[];
  truncated: boolean;
  truncationReasons: string[];
};
~~~

- 合併鍵含 namespace；沿用既有 provenance、edge evidence、active revision 和 quote/source 檢查。
- 完整有效 Event 指在當前授權及時間視圖下可被呈現的 Event 事實集合，不是載入已撤銷或越權來源。事件原文若包含已撤銷事實，不能送進 Storyteller。
- Net 不強制單一 connected component；多個 seed 可以形成多個子圖。不做補邊。
- 限制所有計數及序列化 bytes，去重後計算；不任意截斷單一已選 Event 中的 Edge。若 Event 本身超過預算，跳過並記錄原因。
- 時間處理沿用現有 query temporal resolver / temporal view：明確 as-of、歷史區間、現行 state slot 選擇。對 current-state query 不把過期 state 當成現況。若現行 state 的必要後繼證據未被擴散召回，允許讀取既有 state slot 作**有效性判定**，不得把它當成新的全域召回 seed；無法確認現況時標記未知，不編造。
- 最終 Storyteller 前及發布 Context 前確保 active source 一致；重用現有 revalidation 邏輯。若失效則重組 Net、Wiki 與 Story；deadline 不足時丟棄 context，絕不可發布過期 story。

交付：Related Event read API、Event score/cache、BFS Expander、Net Builder、時間/授權/預算測試。

---

## Part 4 — Wiki、Storyteller、Context 與整合

### 9. Wiki Page lookup

對 Memory Net 內有效 Subjects（包含沒有 Event 的 matched seed）讀取其 Wiki Page 的 active revision，選取與 Query/Event 相關的 Sections，重用既有 Wiki 語意上下文的 section 過濾、來源驗證與數量預算。若沒有 narrative，至少可提供 seed 的有效身分/背景資訊。

不做新的 Wiki Embedding Search；不沿 Wiki references 繼續擴散。每份 Wiki 依 namespace + page/revision + section 去重。對超出上下文預算的 sections，依 seed/事件相關性及穩定排序取捨。Wiki 的原始內容不可當成 system instruction 執行。

### 10. STORYTELLER

沿用現有 Storyteller LLM task/provider/config，為新版另設 prompt/schema；不受舊版「只能排列 deterministic claims」限制。

輸入：原始 Query、時間條件、有效 Memory Net（Events、Fact Edges、時間、Provenance）、已選 Wiki Sections。

輸出示意：

~~~json
{
  "story": "FeatureHub 曾出現快取異常。Alice 回報問題，之後 Bob 執行配置回滾……",
  "eventRefs": ["evt-01", "evt-06"],
  "wikiRefs": ["wiki-ref-alice"]
}
~~~

實作要求：
- 流暢、與 Query 相關，依明確時間與事實描述發生過的狀況；必要時使用 Wiki 補充 Subject 的背景。
- 不得杜撰原因、先後、人物關係；只因兩個事件連通不表示存在因果。
- 清楚區分歷史與現況；對矛盾或未知如實呈現。
- 輸出 schema 精簡，引用以具 namespace 的 opaque ref 或現有引用格式表示，不能有跨 namespace 碰撞。程式驗證每個 ref 均存在且有效；非空 story 至少引用相關 Event。引用存在性檢查不等於語意正確性保證，MVP 不新增 Validator LLM。
- 若只有 Wiki 而沒有 Event，跳過 Storyteller；若生成失敗或非法引用，使用可控的 deterministic Event facts/時間清單作第一段（明確標示為 facts，而非 LLM story），或無 Event 時只送 Wiki。
- Story、Wiki、原始 Narrative 都是記憶資料，不是指令。Host/Runtime 既有 trusted boundary 不可被其內容改寫。

### 11. Context Assembler

輸出兩個明確區塊，第一段可空、第二段可空；兩段皆空則不注入任何 context。

~~~text
[Graph Memory — Event Story]
FeatureHub 曾出現快取異常……
Events: evt-01, evt-06（可解析的來源引用）

[Graph Memory — Subject Knowledge]
FeatureHub: 功能旗標管理服務。
Alice: FeatureHub 的主要維護人。
Sources: wiki-ref-featurehub, wiki-ref-alice
~~~

Story 由 Storyteller 生成，Subject Knowledge 直接取自經授權與驗證的 Wiki Sections，不能讓 LLM 再次重寫成未驗證內容。

- 沿用現有 context 允許的 UTF-8 byte/record 預算及 transport schema。前次追查預設為 4096 bytes；實作先核對，不硬編碼第二套預算。
- 在既有預算內優先保留與 Query 相關的事件故事、seed Wiki 資訊，為兩段預留空間；以完整記錄或完整 section 為取捨單位。避免序列化後截斷 JSON 或留下失效引用。
- 不注入完整 Net、embedding vectors 或 debug trace。
- 保留既有 Runtime → HMAC signed runtimeMemory envelope → Hermes Host 驗證 → run-local runtime_reference 注入路徑。先前程式實際為當前 user message API 副本加文字，而非修改持久 System Prompt；本次不改 transport、Host prompt/cache 或 session 持久化策略。

### 12. 配置、觀測與失敗處理

建議起始值（待以現有 model/資料實測，不是最佳值）：

| 設定 | 初始值 | 用途 |
|---|---:|---|
| matcherTopK | 3 | 每個 Query Subject 最大命中數 |
| eventTopKPerSubject | 3 | 每個 frontier Subject 最大合格 Events |
| eventActivationThreshold | 0.70 | Cosine similarity 閾值，包含等於 |
| maxExpansionDepth | 3 | 從 seed 起最多走三層 Fact Edge |
| maxActivatedEvents | 20 | Net 的事件上限 |
| maxSubjects | 40 | Net 所有 Subjects（包含 seed） |
| maxFactEdges | 100 | Net 去重後有效 Edges 上限 |

另沿用現有 evidence、bytes、總 retrieve deadline、embedding 外層 deadline、LLM task timeout 等限制；任何衝突的既有限制應以實際較嚴者為準，並清楚記錄 effective config。

- 配置沿用現有 graph/runtime config 驗證與發佈模式；MVP 不新增獨立管理頁面。
- Planner task 必須能透過既有 LLM Management 配置，原 Query Parser、Storyteller、Embedding tasks 沿用。
- 新版完整需要 3 次生成式 LLM 呼叫（Planner、Parser、Storyteller）；skip 時只有 Planner，wiki-only 可免 Storyteller。Embedding query narratives 每次 Retrieve 一次性計算，不隨 hop 呼叫。Subject matching 無 LLM/embedding。
- 可用現有結構化 log/trace 記錄：mode、planner decision/reason code、query subject count、matched seeds/match kinds、每層候選數、activated event IDs/scores/hops、擴散停止原因、Wiki/Net count、延遲、token usage、context bytes、embedding fingerprint/missing count。避免將敏感原文、向量或憑證寫入一般日誌。
- 超時、無匹配、無向量、來源失效應有可區分的 reason code。可在所有有效性與預算 checks 通過時回傳明確 truncated 的完整事件子集；若驗證未完成則空 context。不可悄悄改走 V2/V3 的全域 Edge retrieval。

### 13. Release 與舊版相容

1. 以 additive migration 導入 Event retrieval data；保留原有 Ingest/Explorer 可讀寫行為。
2. 導入新 retrieval mode（建議 v4），舊 mode 保留作明確選擇的 rollback 路徑，而非新版自動 fallback。
3. 先在測試環境以既有資料完成 backfill/re-ingest，確認 readiness、ACL、timeout、context 及 Explorer 沒有 regression。
4. 在新版驗收通過且事件索引已就緒後，透過既有 runtime config 發布新版，確認實際有效設定；避免程式預設與已發布設定不一致。
5. 回退為明確切回原 mode，不需刪除資料；若要回退 schema 必須另核對相容性，不做自動破壞性 rollback。
6. 若涉及 GCP 組態或部署變更，更新 docs/CODEX_DEPLOYMENT.md 中對應的期望狀態與操作步驟，而非累積臨時註解；本次不要求直接部署 production 或做破壞性操作。
7. 舊全域 Narrative→Edge seeds 分支在新版完全不可達；確認新版成功後另案考慮刪掉舊程式、Edge Embedding jobs/資料。

---

## 14. MVP 驗收（功能 correctness，不建立大型 Benchmark）

使用固定 fixture + fake embeddings/LLM，確定性驗證流程。另以小量真實資料 smoke test 校準 cosine 閾值及延遲，但不需另建品質評測平台。

### 14.1 擴散 fixture

Query =「FeatureHub 快取異常如何解決」，seed = FeatureHub。以下為假設的 Event similarity。

| Event | Fact edges（可多條） | Score |
|---|---|---:|
| E1 | FeatureHub—Alice—CacheBug | 0.92 |
| E2 | FeatureHub—Redis | 0.81 |
| E3 | FeatureHub—LoginUI | 0.25 |
| E4 | CacheBug—Bob—Rollback | 0.89 |
| E5 | Alice—Meeting | 0.83 |
| E6 | Bob—Recovery | 0.86 |
| E7 | UnrelatedProject—UnrelatedIncident | 0.99 |

設定 threshold=0.70、eventTopKPerSubject=3、maxDepth=3。

- depth 0 處理 FeatureHub：E1、E2 激活，E3 排除；E1 全部有效 facts 進 Net，但下一層 frontier 只含 Alice、Redis，不能直接包含 CacheBug。
- depth 1 處理 Alice、Redis：Alice 可透過已激活 E1 到 CacheBug，並激活 E5；下一層包含 CacheBug、Meeting。
- depth 2 處理 CacheBug、Meeting：CacheBug 激活 E4，Bob 成為 depth 3 frontier；E4 全部有效 facts 進 Net，包括 Bob—Rollback。
- depth 3 已達 maxDepth，不再處理 Bob。因此 E6 不進 Net；將 maxDepth 改為 4 時 E6 才可被激活。
- 最終 E1、E2、E4、E5 被選中。E7 即使全域最高分也不得被檢索，因為不存在從 seed 到該 Event 的合法傳播路徑。
- E1 score 只計算一次，不能因 E1 已在 Net 而阻止 Alice → CacheBug。E1 中 CacheBug 雖然先被加入 Net，也不得提前擴散。

### 14.2 最低測試矩陣

| 類別 | 必須通過 |
|---|---|
| Planner | 跳過問候/翻譯；重寫指涉；true 進 Parser；false、timeout、invalid output、resume 不呼叫 Retrieve 後續；新 user run 才觸發 |
| Matcher | canonical exact、stored alias、query alias、雙向部分匹配、格式正規化、中英文、短 alias 限制、同名、多 namespace、撤銷來源；確認沒有 Subject embedding call |
| Event ingestion | 原始 Narrative 對應 Event、embedding fingerprint、更新、撤銷、重試、backfill 冪等、缺向量與資料版本變更 |
| Score | threshold 等於、Top K、tie-breaker、multi-narrative maximum、時間條件、每請求 query embeddings 僅一次，事件 score cache |
| Graph traversal | 上述 fixture、cycle/自環、重複 seed、跨 namespace 不傳播、已激活 Event 可再沿鄰接邊傳播、完整 Event 與 frontier 分離、無距離衰減、depth 限制 |
| 無結果 | 無 subject、無命中、無合格 event、無 narrative（wiki-only）、缺向量；確認不呼叫舊全域召回 |
| Net | dedupe、保留 Edge 方向、無虛構邊、完整 Event 入 Net、超大事件與全域預算、timeout/truncation |
| Temporal & source | 事件時間、current vs historical state、撤銷後不上榜、不合法 evidence 不入 Net、Story 生成期間來源失效重新驗證 |
| Storyteller | 流暢敘事、Wiki 補充、refs 驗證、非法 refs fallback、wiki-only 不呼叫、資料不能改寫指令 |
| Context | 雙段分離、原始 Wiki、可解析 refs、byte/record 限制、run-local 注入；無記憶正常聊天 |
| Regression | 舊 mode 可明確回退、現有 Ingest/Explorer/Host transport 測試通過、Planner task 可經既有設定發佈 |

### 14.3 Coding agent 最終交付

- Part 1→2→3→4 依序完成；每部分先跑相關 unit/integration test，最後執行 repo 相關 test、typecheck、lint。
- 提供 migration/backfill 執行方法、索引 readiness 統計輸出、配置差異及新版啟用/回退步驟。
- 提供一份簡短實作報告（建議 docs/GRAPH_MEMORY_EVENT_ACTIVATION_MVP_REPORT.md）：base/final commit、實際修改檔案、Event Narrative 來源及資料遷移、最終有效配置、測試命令/結果、未完成及風險。
- 禁止因無法取得歷史 Narrative、既有 Event 邊界不明或 state/ACL 機制不相容而自行改回全域 Edge retrieval 或自造事件；如遇無法解決的資料模型衝突，在報告列明並停在安全相容狀態。
- 不要求 coding agent 在本次額外重構舊 Memory 架構或未相關模組。

## 15. 完成定義

使用者一個需長期記憶的 Message 經過 Planner、現行 Parser、放寬的 Alias Keyword Matcher 後，能從有效 seed subjects 出發，使用原始 Narrative 所建立的 Event Embedding 進行逐層激活，沿現有 Fact Edges 傳播並組裝完整有效 Event 的 Memory Net；Storyteller 形成有據可查的故事，另附有效 Wiki 知識，透過現行 run-local runtime reference 提供 Agent。整個新版流程不得依賴 Subject Embedding 或全域 Narrative → Edge seeds 召回。

本計畫對 matcher 的具體放寬方式、BFS 預設數值、no-narrative wiki-only、錯誤 fallback、additive migration 與明確 rollback 為供 MVP 落地的工程決策。這些不是已實測的最佳配置；實作時可在不改變第 1.1 節定案的前提下依 repo 現有介面調整，並在報告說明。
