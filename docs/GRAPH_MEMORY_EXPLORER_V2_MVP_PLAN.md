# Graph Memory Explorer V2 — MVP 實作計畫書

- Repository: https://github.com/jiangweitaiwan/hermes_agui.git
- Branch: main
- 評估基準：`ae7e9824d9678dd6e245adb5d145046b86886cf8`
- 日期：2026-12-15
- 交付對象：Coding Agent / Codex
- 性質：Frontend-only MVP

## 1. 目標與已確認決策

將 Explorer 從資料清單式管理介面改為以圖譜驅動的知識探索介面。保留現有資料與權限語意。

1. L1 Knowledge Graph：Wiki-level 全局圖，作為探索入口，始終保留。
2. L2 Focus Detail：目前選取物件的語意資訊，技術細節移至 Raw Data。
3. L3 Focus Graph：局部 Subject-level 圖，支援 Wiki、Event、Edge 三種模式。
4. 採用上下文保留方案 B：在 L3 點擊成員只更新 L2 與高亮，不重建 L3。
5. 採用 Subject-level Wiki Focus：Wiki 為容器節點，Fact Edge 必須連接真實 Subject，而不是投影至 Wiki。

非目標：修改 Parser、Matcher、Abstractor、Retrieve、Event 定義、資料庫 schema、LLM 設定、權限模型、部署架構；不引入新圖譜套件、全域狀態框架或通用圖譜編輯器。不新增 API 為預設原則；若現有契約確實無法支援必要功能，先記錄缺口，不自行擴大範圍。

## 2. 現況與修改入口

以下為前次原始碼評估的基準，開始前確認 main HEAD 與實際檔案，不覆蓋其他改版。

前端根目錄：`examples/copilotkit/frontend/memory/`。

| 檔案 | 現況／修改方向 |
|---|---|
| `MemoryExplorer.tsx` | Event focus 目前替換全局圖；拆分三層與狀態 |
| `GraphView.tsx` | 保留 Wiki-level 圖及既有互動 |
| `EventGraphView.tsx`, `event-graph.ts` | 重用 Subject-level 圖及 event loader |
| `WikiDetailPanel.tsx` | Related Facts 清單改為 L3 Wiki Focus；共享資料 |
| `EdgeDetailPanel.tsx` | 精簡 narrative、端點、Related Events |
| `SubjectDetailPanel.tsx` | 保留語意內容，移除重複關係清單 |
| `WikiPageViewer.tsx` | 保留 Markdown、來源能力 |
| `SourcePanel.tsx` | 保留 Related Events、來源、分頁及跳轉 |
| `explorer-types.ts` | 定義 FocusContext 與操作語意 |
| `style.css`（確認實際路徑） | 三層排版與獨立畫布 |

參考 `docs/GRAPH_MEMORY_EXPLORER_MVP_REPORT.md`。本計畫未重新拉取最新 HEAD 或執行測試；實作者需先核對契約。

## 3. 目標畫面

```text
Graph Memory Explorer
  Scope / Bot / Filters / Search
  L1 Knowledge Graph (Wiki-level)
     Search results (既有功能，優先保留)
  L2 Focus Detail
     Semantic content
     Related Events
     Raw Data [collapsed]
  L3 Focus Graph
     Wiki Focus / Event Focus / Edge Focus
     Local filters / Fit / Zoom / Back
     Subject-level graph
```

採垂直排版，三層獨立 loading/error/empty 狀態。L1 始終掛載，不因選取或事件切換而重設 camera、zoom、pan 或全局篩選。合法 scope/filter 改變可更新全局資料。L3 未選取時顯示簡短提示。L2、L3 不遮蔽 L1；窄螢幕維持垂直排列。搜尋結果整合為可收合區是 P1 選配，不阻擋本次核心交付；既有搜尋及結果點選不得退化。

## 4. Part 1 — Three-layer Layout & State

### 4.1 狀態模型

沿用既有 Selection discriminated union；新增 FocusContext（名稱可依現有程式慣例調整）。

```ts
type FocusContext =
  | { kind: 'none' }
  | { kind: 'wiki'; visibility: Visibility; pageId: string }
  | { kind: 'event'; visibility: Visibility; eventId: string }
  | { kind: 'edge'; visibility: Visibility; edgeId: string };
```

- GlobalGraphState：全局資料、篩選、viewport。
- Selection：L2 當前選取物件。
- FocusContext：L3 的資料範圍與載入 key。
- PreviousFocus：至多一個返回快照（context、selection、必要的局部 filter）；不實作無限導航堆疊。
- 所有 key 使用既有 visibility + ID 語意，並受 bot/scope 限制。

### 4.2 操作契約

| 操作 | L2 | L3 |
|---|---|---|
| L1 點 Wiki／搜尋 Wiki | Wiki detail | 新 Wiki Focus |
| L1 點 Edge／搜尋 Edge | Edge detail | 先 Edge Focus，再依事件數決定 |
| L2 點 Subject 或 Edge 端點 | 對應 detail | 保留 |
| L2 點 Related Event | Event detail | 新 Event Focus |
| L3 點 Subject、Edge 或 Wiki 容器 | 對應 detail | 保留，更新高亮 |
| 明確 Open Wiki Focus | Wiki detail | 新 Wiki Focus |
| Back to previous focus | 恢復快照 selection | 恢復快照 context |
| Scope/Bot 改變 | 清除舊選取 | 清除舊 focus、快照與過期資料 |

返回按鈕無快照時隱藏或停用；L1 新探索清除舊返回快照。L2 選取不觸發 L3 fetch/layout。明確切換 focus 才更新局部圖；同一 focus key 重複點選不重新載入。移除舊 event focus 替換全局圖的分支及會清空全局 network 的局部操作。保留既有全局鄰居探索功能，但不得與 L3 focus 混淆。

### 4.3 L1 Edge 的事件解析

立即顯示 Edge Detail 和 Edge Focus，重用 Related Events 查詢結果：

- 完整結果為 0：保留 Edge Focus，顯示無相關事件。
- 完整結果為 1：自動切換 Event Focus，L2 仍為 Edge Detail，並高亮該 Edge。
- 多於 1：保留 Edge Focus，由 L2 Related Events 明確選擇。
- Loading、error、partial 或尚有 cursor：不推斷為 0 或 1；保留 Edge Focus，提供載入更多／重試。

自動切換只適用於 L1 或搜尋發起的該次 Edge 探索；L3 點 Edge 絕不自動切換。若使用者已另選 focus、scope 或物件，忽略遲到的自動切換結果。

## 5. Part 2 — Subject-level Focus Graph

### 5.1 Wiki Focus

資料來源沿用 `pages/${visibility}/${pageId}` 與 `facts?scope=...&pageId=...&view=...&limit=50`，依既有契約傳 cursor、bot 等參數。

圖模型：

- 一個 Wiki 容器節點，使用 pageId。
- 所有已載入的本頁 Subject（包含沒有 Fact 的孤立 Subject）。
- Related Facts 的兩端真實 Subject；外部 Subject 以不同樣式標記。
- Wiki → 本頁 Subject 使用虛線 containment link，僅為 UI 結構，不是 Fact，不寫入 DB。
- Fact Edge 使用有方向的實線與 relationLabel，保留平行邊、自迴圈及同頁不同 Subject 的關係。
- Subject 以 visibility + subjectId 去重，Edge 以 visibility + edgeId 去重；不可依名稱合併。
- 外部端點不展開其全部 Wiki 或鄰居，避免無限擴張。

```text
          [FeatureHub Wiki]
             :         :       (虛線：包含)
          Cache     Deployment
            ^           ^
            |           |
           Bob         Alice   (外部 Subject)
```

Current/History 與 Subject filter 從 Related Facts 清單移至 Wiki Focus toolbar。預設 Current；History 沿用既有 API 語意。Subject filter 僅限制顯示的相關 facts，不能改寫資料或讓其他 scope 資料混入。保留既有 cursor 分頁、Load more、partial 提示。不可將首批 facts 當作完整圖。

Wiki Detail 與 Wiki Focus 共用同一份 page/facts 載入狀態或既有快取機制；避免兩份相同請求。局部點擊不重新載入同一圖。分頁追加可更新 layout，但選取變更只更新樣式。

### 5.2 Event Focus

重用 `buildEventGraph`、`loadEventNetwork`、`EventGraphView` 的既有能力，將畫布移到 L3。依 `facts?eventId=...&scope=...&view=history&limit=100` 的現有契約取得成員。

Event 成員以後端 `graph_event_edge_evidence` 關係為準；不使用單一 `graph_fact_edges.event_id` 猜測，不加入非成員歷史 sibling 或 Wiki containment link。圖只包含該事件可見的 Subject/Edge。保留現有最多 10 頁、重複 cursor 偵測、partial 與後端 expansion 失敗處理；不將截斷圖標為完整事件。Event summary 可能僅來自首條 narrative，不宣稱是完整事件重建。

### 5.3 Edge Focus

重用現有 edge payload 與 Subject-level graph builder，僅呈現單一 Edge 和兩端 Subject；自迴圈只呈現一個 Subject。無需新增 API。若端點資料缺少，沿用現有安全 fallback，禁止捏造名稱或跨 scope 補資料。

### 5.4 共用圖譜能力

優先抽取既有 EventGraphView 的最小共用 renderer；可新增 `FocusGraphView.tsx` / `wiki-focus-graph.ts`，但不重寫 GraphView 或引入通用框架。維持 zoom、pan、fit、點擊 hit area、drag/click 區分、方向箭頭、平行邊、自迴圈。多個 SVG 同時掛載時 marker/clipPath ID 必須唯一。圖例區分 Wiki、內部／外部 Subject、Fact、containment；高亮不能只依顏色。各圖使用獨立 viewport。切換 Selection 不重建 layout 或重設 camera。

## 6. Part 3 — Semantic Detail & Raw Data

| Detail | 預設顯示 | Raw Data／進階區 |
|---|---|---|
| Wiki | 標題、Markdown、Subjects、Related Events | revision、provenance、原始 API 資料 |
| Subject | 名稱、類型、Wiki 章節、Related Events | ID、parentSubjectId、sectionKey、來源及其他已提供欄位 |
| Fact Edge | 簡短端點／relation header、description narrative、Related Events | factKind、relationType、certainty、attribution、時間精度、changes、evidence、provenance、sources |
| Event | title、summary、time | 成員資料、來源、技術欄位 |

Fact Edge 的主要內容以 `edge.description` 為準，不呼叫 LLM 改寫。時間、否定、計畫／已完成、歷史狀態或不確定性若影響語意，保留簡短必要提示，避免把不確定事實呈現為已確認。移除 Wiki Related Facts 及 Event 成員的重複主畫面清單；Subject 既有 facts 清單若包含目前 L3 無法呈現的資料，保留在進階區，不能無聲刪除可存取功能。

新增共用 `RawDataPanel.tsx`（或等效元件）：預設收合、切換 selection 時重設收合、JSON 可複製、長內容可捲動。展示既有 API 實際回傳的資料，不宣稱是完整 DB row；標明已載入頁數或 partial。保留 Evidence 分頁、Changes、Sources 與 Session/Document 跳轉，允許以進階子區塊呈現。沿用既有授權，不讀取內部欄位、credentials 或未授權資料。

Related Events 保留可點擊、分頁、來源狀態。Wiki 目前依已載入 Subjects 查詢事件，既有前 12 個 Subject、併發 3、去重及 partial 限制應保留並明示；不假裝已涵蓋全部 Wiki 事件，不新增 pageId events API。

## 7. 共通資料一致性與錯誤處理

- 使用既有 scope、bot、visibility 授權與查詢參數；不同 scope 不共用不相容快取。
- Scope/Bot/授權上下文改變時，清除舊資料與選取；AbortController 或 request generation 防止過期回應覆蓋新狀態。
- Refresh 依現有契約重新驗證資料；被刪除或不可見的 focus/selection 安全清除，顯示提示。
- L2、L3 失敗不影響 L1；局部 retry 不重置全局圖。
- Loading、empty、error、partial 明確區分；不吞掉 API 錯誤。
- 不做背景全圖抓取，不增加 N+1 查詢；保留既有上限、分頁及併發限制。

## 8. 驗收與測試

沿用 `examples/copilotkit/tests/graph-explorer-mvp.test.ts`、`memory-explorer.spec.ts`、`graph-v2.spec.ts`、`graph-provenance.spec.ts`（確認實際路徑與測試指令）。不新增大型測試框架。

| ID | 必須通過的情境 |
|---|---|
| A01 | 點 L1 Wiki，L2 顯示 Wiki，L3 顯示容器、內外部 Subjects、真實 facts |
| A02 | L3 點不同 Subject/Edge，L2 更新；L3 context、viewport、fetch 次數不變 |
| A03 | 點 Related Event，L3 只顯示該事件成員；L1 DOM 與 camera 保留 |
| A04 | Event Focus 點共享 Edge，不自動跳往其他 Event；Back 恢復先前 Wiki Focus |
| A05 | L1 Edge 的 0/1/N events、partial/error 分支符合契約 |
| A06 | 同名不同 ID、同頁多 Subject、孤立 Subject、平行邊、自迴圈正確呈現 |
| A07 | Wiki Current/History、Subject filter、Load more 正常；partial 可見 |
| A08 | Edge 主畫面只保留語意內容；Raw Data、Evidence 分頁與來源跳轉可用 |
| A09 | 快速切換 Wiki/Event、Bot/Scope/refresh 時，舊回應不得污染新畫面 |
| A10 | 全局與局部 SVG 同時顯示，marker 不衝突；各自 zoom/pan/fit 正常 |
| A11 | 搜尋、既有 scope 過濾、權限隔離、provenance 功能無退化 |
| A12 | 局部 API 失敗、無資料、截斷時，L1 仍可操作；無假完整狀態 |

最低驗證：既有 frontend typecheck/build、相關 unit tests、browser integration tests。優先使用現有 fixture/mock；若真實 API 測試環境可用，再執行既有整合測試。報告實際命令、pass/fail/skip 與原因，不將未執行視為通過。

## 9. 執行順序與交付

1. 核對 HEAD、既有 API 與測試；確認工作樹，避免覆蓋無關變更。
2. Part 1：先完成三層與狀態分離，驗證 L1 不被替換。
3. Part 2：完成三種 Focus 與互動，驗證資料粒度、上下文及分頁。
4. Part 3：精簡 Detail、Raw Data 與來源能力，完成回歸測試。
5. 新增 `docs/GRAPH_MEMORY_EXPLORER_V2_MVP_REPORT.md`，記錄實際 commit、修改檔案、決策差異、測試結果、已知限制及部署需求。

每個 Part 保持可 build；避免順手重構其他模組。搜尋結果收合整合屬 P1，僅在核心完成且改動小時實作。無需 DB migration 或後端服務變更是本計畫預期，不是未驗證的部署結論。前端需依現有部署流程重新 build/deploy 才會在線上生效；本任務不要求直接部署 GCP 或 Vercel。若部署契約確有變更才同步更新 `docs/CODEX_DEPLOYMENT.md`。

## 10. Definition of Done

三層同時存在；全局 Wiki-level 與局部 Subject-level 粒度清楚；Selection 與 FocusContext 分離；Wiki/Event/Edge Focus 可用；Fact Edge Detail 精簡且 Raw Data 可追溯；既有權限、搜尋、分頁、partial 語意不退化；測試與限制有可查證報告。不得以新增後端架構或重寫 Graph Memory 來達成本次 UI 目標。
