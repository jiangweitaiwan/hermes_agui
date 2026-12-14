# Graph Memory Explorer — MVP 實作計畫

## 1. 任務與範圍

- Repository: https://github.com/jiangweitaiwan/hermes_agui.git
- Branch: main（實作前確認最新 HEAD，記錄 base commit）
- 建議交付路徑：`docs/GRAPH_MEMORY_EXPLORER_MVP_PLAN.md`
- 目標：將 Explorer 改為以 Knowledge graph 為主要導航、以 Wiki / Subject / Fact Edge / Event 為詳情的互動工具。
- 原則：沿用既有 API、權限與資料模型；先完成可用的探索閉環，再考慮效能與抽取品質優化。

非目標：不修改 Parser、Matcher、Abstractor、embedding、retrieve、ingest job；不新增資料表、migration、LLM 呼叫、Event Matcher 或跨來源 Event Merge；不更換圖譜框架、不重構 Documents / Ingest Jobs / Dashboard。不得因本任務重建部署基礎設施。

## 2. 現況與設計約束

以下路徑以 `examples/copilotkit/` 為根目錄。實作前以最新 main 確認符號與 API 契約。

| 檔案 | 現況 |
|---|---|
| `frontend/memory/MemoryExplorer.tsx` | 管理 Bot、scope、query、network、page；全局與 Wiki 詳情各掛載 FactTimeline |
| `frontend/memory/GraphView.tsx` | Wiki Page 節點可點擊；Fact Edge 僅 SVG line + title；無 event focus |
| `frontend/memory/FactTimeline.tsx` | Subjects、Facts、時間檢視、證據、Related Events；篩選狀態局部管理 |
| `frontend/memory/SourcePanel.tsx` | RelatedEvents、EventDetail、EventMembers、Sources；無事件選取 callback |
| `frontend/memory/WikiPageViewer.tsx` | Markdown、Related pages、Provenance |
| `frontend/api/graph.ts` | 既有 API client 與型別 |
| `server/graph/api.ts`, `browser.ts`, `v2-browser.ts` | 有界 network / facts 查詢、授權與重新驗證 |
| `server/graph/provenance-browser.ts` | 依 Subject / Edge 查詢 Event 與來源 |
| `server/graph/relation-abstractor.ts`, `v2-store.ts` | 建立 Event、Edge、evidence membership |

### 2.1 Event 定義（維持現有語意）

Event 是一組具共同敘事脈絡的 Fact Edges；參與 Subjects 由各 Edge 的 fromSubject / toSubject 推導。Parser 透過 `narratives[].eventRef` 分組，Abstractor 以 `source.hash`、`eventRef`、`reference?.instant ?? source.id` 的雜湊建立 eventId。Event title / summary / time 取第一個產生 Edge 的 Narrative，並非完整故事摘要。只有產生 Edge 的分組才會建立 Event。Event 可包含計畫、提議、狀態及關聯，不必然是已發生的真實事件。

成員關係以 `graph_event_edge_evidence` 為準，不能只依 `graph_fact_edges.event_id` 判斷；同一 Edge 可能屬於多個 Events。不同來源不保證合併。保留既有來源撤銷、ACL、時間語意。UI 不得把 Event title/summary 宣稱為完整敘事。

### 2.2 視圖粒度

- Global / Wiki View：節點為 Wiki Page，保留既有 Wiki links 與 Fact Edge overlay。
- Event Focus View：節點為 Subject，邊為 Event 的 Fact Edge；同一 Wiki 下不同 Subjects 必須可分辨。
- Event Focus 在同一 Knowledge graph 區域呈現獨立子圖，避免強行混合 Wiki 與 Subject 兩種節點；提供返回全局圖。這是 MVP 對「高亮整個事件網絡」的具體實作：全局圖可標示已載入的事件成員 Wiki / Edge，切入 Focus 後呈現精確 Subject 子圖，不要求一次載入全部全局圖。

## 3. 共用選取狀態與 API

在 MemorySession 集中管理 selection，使用 discriminated union（名稱可依現有慣例調整）：

```ts
type Selection =
  | { kind: 'none' }
  | { kind: 'wiki'; visibility: Visibility; pageId: string }
  | { kind: 'subject'; visibility: Visibility; subjectId: string; pageId: string }
  | { kind: 'edge'; visibility: Visibility; edgeId: string }
  | { kind: 'event'; visibility: Visibility; eventId: string };
```

另保留 event focus context 與返回前的 selection / global network 狀態，讓 Focus 中點擊 Subject / Edge 不會退出 Focus。所有識別鍵包含 visibility，並受當前 Bot / scope 約束；不可把 ID 當授權。Bot、scope 改變或 access invalidation 時清除 selection、focus、舊結果並取消請求。搜尋或 refresh 時明確退出 focus、重置 cursor；返回全局圖保留原本搜尋與視窗（若需重驗證則重新讀取）。忽略過期 response，沿用 AbortController 與既有 fail-closed 行為。

沿用 `graph(bot, endpoint, params, signal)`：

| 操作 | Endpoint / 參數 |
|---|---|
| Wiki 搜尋 | `search` / `pages`，q、scope、type、verification、cursor |
| Wiki 詳情 | `pages/{visibility}/{pageId}` |
| Fact 搜尋 | `facts`，q、scope、view、cursor |
| Wiki Subjects / Facts | `facts`，pageId、scope=visibility |
| Edge 詳情 | `facts`，edgeId、scope=visibility、view=history |
| Subject 關係 | `facts`，subjectId、scope=visibility |
| Related Events | `events`，subjectId 或 edgeId、scope=visibility、cursor |
| Event 成員 | `facts`，eventId、scope=visibility、view=history、limit=100、cursor |
| 來源 | `sources`，subjectId / edgeId / eventId |

所有 endpoint 使用既有 Bot 路由前綴。不得直接從前端讀 DB。優先零後端修改；若現有 API 的投影、查詢分頁或 membership 過濾不足，僅做必要的相容性修補並加測試，不新增通用 Graph API。尤其驗證 eventId 查詢是否排除非成員 state siblings，及 cursor 是否確實推進；不可僅靠前端 `edge.eventId` 過濾。現有 publicSubject 不含 identityKey、aliases、structured attributes；MVP 先顯示已公開欄位與 Wiki 內容、來源，不假裝已有完整結構化屬性。若需要顯示 aliases / attributes，僅在現有授權查詢可安全提供時擴充投影，否則記錄為後續項目。

## 4. Part 1 — Wiki / Fact Edge 搜尋與點選

### 實作

1. 保留 Memory Search，將結果清楚區分 Wiki Pages 與 Fact Edges；使用既有文字搜尋，不引入 semantic search。Wiki filters 只套用 Wiki 查詢，Fact view 使用 current/history；標明各自搜尋範圍及 partial 狀態。
2. Wiki 清單與圖節點共用 `onSelectWiki`；選取後開啟統一詳情區並標示已選節點。搜尋結果不在當前圖時仍可開啟詳情，提供既有 Load neighbors，不得假裝已載入全圖。
3. GraphView 新增 `onSelectEdge`、selected key；Fact Edge 增加透明寬 hit area、hover/selected 樣式與方向提示。Wiki link 與 Fact Edge 保持不同視覺語意。平行邊採簡單曲線偏移或可點選的邊清單；同 Wiki 的 self-loop 亦可選。不可丟失 edgeId。
4. 區分 drag/pan 與 click，避免拖曳誤開詳情；保留 zoom、fit、degree size。鍵盤及小螢幕至少可透過清單完成同等探索。
5. Edge 詳情顯示 endpoints、relationLabel（fallback relation）、description、factKind / relationType、時間、certainty、evidence、provenance、Related Events；沿用既有證據分頁及來源導航。
6. 避免全局 FactTimeline 與 Wiki Detail 重複顯示同一份清單；保留一個明確的詳情區與搜尋結果區。搜尋輸入可採簡單 debounce（約 250ms），不引入新套件。

### 完成條件

搜尋 Wiki 或 Edge 可點開正確詳情；點圖與點清單結果一致；平行邊、self-loop 不遺失；拖曳不觸發選取；空結果、loading、error、partial 有清楚狀態。

## 5. Part 2 — Wiki Detail / Subject Detail / Related Events

### 實作

1. 整合 WikiPageViewer 與 page-scoped FactTimeline，顯示 Wiki Markdown、Subjects、Related Facts、Related Events、Provenance。
2. 每個 Subject 可點選；顯示 canonicalName、type、subjectId、wikiPageId、sectionKey、parentSubjectId（若存在），並顯示相關 Wiki section、Fact Edges、Sources。Subject 篩選只影響詳情，不意外改寫全局搜尋。
3. Subject / Edge 的 Related Events 沿用 SourcePanel 查詢。Wiki 層級的 Related Events 可依該 Wiki 的 Subjects 查詢後以 `(visibility,eventId)` 去重；採按需展開、有限並行及分頁，不對全局圖每個節點預抓。若現有查詢不足以提供完整 Wiki 事件清單，顯示 partial 或提供逐 Subject 查詢入口，不能宣稱完整。
4. Event item 顯示 title、summary、time（未知則明示）；新增 `onSelectEvent` / Show in graph。點擊 Event 標題進入 Focus；展開詳情與來源可保留獨立控制。
5. Related Events、SourcePanel 的 cursor 在 subjectId / edgeId / eventId / scope 改變時重置；opened state 使用 visibility + ID 避免碰撞。

### 完成條件

從任一 Wiki 可探索其 Subjects、相關 Edges 和 Events；從 Edge 亦可進入 Related Events；同一 Event 在 Wiki 層級不重複顯示；來源導航仍受既有授權保護。

## 6. Part 3 — Event Focus Mode

### 實作

1. 選擇 Event 時使用 `facts?eventId=...&scope=...&view=history&limit=100` 查詢；使用 history 避免 current view 隱藏事件內歷史狀態。後端 membership / evidence 驗證仍為唯一依據。
2. 依 nextCursor 逐頁讀取並去重 Edge、Subject；偵測重複 cursor、請求失敗及後端 partial / budget。設置有限頁數保護（建議最多 10 頁，依現有 server 限制調整），未完整時明示「部分事件網絡」，不可靜默截斷。不要以首批結果冒充完整事件。
3. 建立純函式 `buildEventGraph(facts)`：以 edge endpoints 推導 Subject nodes，以 `(visibility,edgeId)` 建立 directed edges；保留同 Wiki 的不同 Subject、平行邊、自環、方向及 relationLabel。不要用 Wiki Page ID 合併 Subject。
4. 建議新增 `EventGraphView.tsx` 或抽出最小共用 SVG renderer；沿用既有 layout、zoom、pan、fit。顯示 Event title、summary、時間、已載入 Subject / Edge 數量與 partial 狀態。全局背景若保留，非成員淡化；Focus 子圖只呈現有效事件成員，不混入 Wiki links 或其他 Event 的 Edges。
5. Focus 中點 Subject / Edge 仍可查看詳情，並可透過 Wiki link 返回所屬 Wiki；保留當前 event context。提供 Clear focus / Back to global graph，恢復原搜尋與視窗。
6. 來源撤銷、Bot/scope 變更、refresh 或 API 授權錯誤時，不保留過期子圖。不要建立跨 session 的永久前端 cache。

### 完成條件

點 Related Event 後同一 Knowledge graph 區域呈現其有效 Subject / Edge 子圖，包括原全局視窗未載入的成員；所有成員可點選；返回全局不丟失原搜尋；部分結果明示；多 Event 共用 Edge 時依 membership 正確顯示。

## 7. 最小測試與驗收

沿用現有測試工具與 fixture，不建立新測試框架。優先更新 `tests/browser/memory-explorer.spec.ts`、既有 Graph V2 browser test、`tests/graph-provenance-mvp.test.ts`（如需後端修補）。實作前確認實際檔名與 npm scripts。

建議 fixture：Wiki A 包含 Subject A1、A2；Wiki B 包含 B1；Wiki C 包含 C1（不在初始全局視窗）。Event E1 包含 A1→B1、A2→B1、B1→C1 及 A1→A2；E2 共用其中一條 Edge，另有不屬 E1 的 Edge。加入歷史 state、平行邊、已撤銷來源、private/shared 同名 ID 測試。這些為合成資料，不是生產資料。

| 驗收項 | 預期 |
|---|---|
| Wiki / Fact 搜尋與圖點選 | 相同實體開啟相同詳情 |
| 平行邊 / 自環 / 拖曳 | 各 edge 可選；拖曳不誤觸 |
| Wiki / Subject 詳情 | A1、A2 可獨立探索，來源可追溯 |
| Related Event | 點 E1 進入 Focus，含 C1，不含 E2 專屬邊 |
| Event membership | 共用 Edge 正確；history 不引入非成員 state siblings |
| 分頁 / partial | 多頁去重、cursor 推進；截斷明示 |
| Bot / scope / revoke / race | 無舊資料殘留、無跨權限顯示 |
| 返回全局 | 原搜尋與視窗可恢復 |
| 既有功能 | Documents、Ingest Jobs、Dashboard、來源導航不退化 |

執行 frontend typecheck/build、相關單元與 browser 測試；如修改後端，執行相關 Graph API / provenance 測試及適用的 PostgreSQL contract。參考 `scripts/acceptance.sh` 中現有命令；不要求為本次任務重跑無關 CI/CD 流程。不得把未執行或跳過的測試寫成 PASS。

## 8. 交付要求

依 Part 1 → Part 2 → Part 3 順序實作，每階段保持可編譯、可測試。避免順手重構無關模組。交付程式碼、必要測試，以及 `docs/GRAPH_MEMORY_EXPLORER_MVP_REPORT.md`，記錄：base/final commit、各 Part 完成項目、實際修改檔案、API 契約差異、測試命令及結果、已知限制、部署影響與手動驗證方式。

如有部署需求變動，更新既有 `docs/CODEX_DEPLOYMENT.md` 及其目前採用的部署狀態文件；無變動則報告說明，不新增平行部署流程。本計畫不授權直接部署生產環境或修改 GCP 資源。

## 9. Definition of Done

管理者可從全局 Knowledge graph 或搜尋結果選擇 Wiki / Fact Edge，從 Wiki 查看個別 Subject 與 Related Events，再點選 Event 觀察精確 Subject-level 子圖，並返回全局繼續探索。所有畫面以有效、授權的證據關係為準；不改變 ingest 或 Event 形成機制。若受 API 有界查詢限制，必須如實顯示部分結果。

本計畫基於前次 main 原始碼檢查，尚未執行瀏覽器或線上環境驗證。Coding agent 須先確認最新 HEAD 與 API 行為；遇到契約差異時採最小修補並記錄，不擴大任務範圍。
