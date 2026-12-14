# Graph Memory Explorer — MVP 實作報告

## 1. 版本與範圍摘要

- **Repository**: `jiangweitaiwan/hermes_agui`
- **Branch**: `main`
- **Base commit**: `18a3153` (`add:GRAPH_MEMORY_EXPLORER_MVP_PLAN`)
- **Final commit**: 本變更提交於 `main`（base commit `18a3153` 之後）
- **遵循約束**:
  - 依序完成 Part 1 → Part 2 → Part 3。
  - 未修改 Graph Memory Ingest 管線（Parser / Matcher / Abstractor / embedding / retrieve / ingest job）或 Event 形成機制。
  - 未新增資料表、migration、LLM 呼叫或新前端套件。
  - 零後端 API 變動（沿用既有 `/api/graph/:bot/*` 契約與權限驗證）。

---

## 2. 各 Part 完成項目

### Part 1 — Wiki / Fact Edge 搜尋與點選

1. **共用選取狀態與型別（`examples/copilotkit/frontend/memory/explorer-types.ts`）**:
   - 建立 discriminated union `Selection`（`none | wiki | subject | edge | event`），所有鍵值皆包含 `visibility`（`${visibility}:${id}`）。
   - 實作 `edgeLabel()`（優先顯示 `relationLabel`，fallback 為 `relation`）、`groupParallelEdges()` 與 `buildEdgeCurve()`（支援平行邊對稱二次貝茲曲線與自環三次貝茲迴圈）。
2. **互動式 Knowledge Graph（`examples/copilotkit/frontend/memory/GraphView.tsx`）**:
   - 保留既有 Wiki links（灰色虛線）與 Wiki Page 節點（依 visibility 區分藍／橘色、支援 degree size、zoom、pan、fit）。
   - 新增互動式 Fact Edges（紫色實線＋方向箭頭），具 14px 透明寬 hit area、hover / selected 高亮與標籤顯示。
   - 支援平行邊曲線偏移與同 Wiki self-loop 獨立點選，不遺失 `edgeId`。
   - 以 pointer 位移閾值（>4px）區分拖曳／平移與點選，並於拖曳後抑制誤觸 `onClick`；節點文字設 `pointerEvents="none"` 避免遮擋鄰近邊或自環。
3. **搜尋結果與統一詳情區（`MemoryExplorer.tsx`, `WikiPageList.tsx`, `FactTimeline.tsx`, `EdgeDetailPanel.tsx`）**:
   - 搜尋輸入加入 250ms debounce（純 React `setTimeout`，不引入新套件）。
   - 搜尋結果清楚區分 **Wiki Pages**（套用 `Page type` / `Verification` 篩選）與 **Fact Edges**（套用 `current` / `history` 時間檢視，標明不套用 Wiki 篩選），各自呈現 loading / empty / partial / pagination 狀態。
   - 移除原本全局與 Wiki Detail 重複掛載 `FactTimeline` 的設計，改為單一 `<section aria-label="Memory detail">` 詳情區。
   - 新增 `EdgeDetailPanel.tsx`，以 `facts?edgeId=...&scope={visibility}&view=history` 呈現 endpoints（可跳轉 Subject / Wiki）、`relationLabel`（fallback `relation`）、`description`、`factKind` / `relationType` / `view` / `certainty` / `attribution`、時間與不確定性、較早狀態（`changes`）、分頁證據（`Evidence X–Y / Total` 與「更多來源證據」）、Provenance、`RelatedEvents` 與 `SourcePanel`。

### Part 2 — Wiki Detail / Subject Detail / Related Events

1. **Wiki 詳情整合（`examples/copilotkit/frontend/memory/WikiDetailPanel.tsx`）**:
   - 整合 `WikiPageViewer`（Markdown、Related pages、Provenance）與 page-scoped `facts?pageId=...&scope={visibility}` 查詢。
   - 顯示 **Subjects** 清單（可逐一點選進入 `SubjectDetailPanel`）、**Related Facts**（具詳情局部 `時間檢視` 與 `Subject` 篩選，不改寫全局搜尋）。
   - 實作按需展開的 **Wiki Related Events**（預設摺疊，不對全局圖預抓）：以有限並行（concurrency = 3，上限 12 個 Subjects）查詢各 Subject 的 `events`，以 `(visibility, eventId)` 去重；若受上限或後端 `partial`/`nextCursor` 限制，明示 `Partial` 並提供逐 Subject 查詢入口。
2. **Subject 詳情（`examples/copilotkit/frontend/memory/SubjectDetailPanel.tsx`）**:
   - 顯示 `canonicalName`、`type`、`subjectId`、`wikiPageId`（可跳回所屬 Wiki）、`sectionKey`、`parentSubjectId`（若存在）。
   - 透過純函式 `extractWikiSection()` 擷取對應 Wiki Markdown 章節預覽，並顯示該 Subject 的局部 `Fact Edges`（支援 `current`/`history` 切換與分頁）、`RelatedEvents` 與 `SourcePanel`。
3. **SourcePanel 與 RelatedEvents 強化（`examples/copilotkit/frontend/memory/SourcePanel.tsx`）**:
   - 當 `bot` / `scope` / `subjectId` / `edgeId` / `eventId` 變更時自動重置分頁 `cursor`。
   - `EventDetail` 顯示事件 `title`、`summary`、`time`（未知則明示「時間未知」）、`visibility`，新增點擊標題與 `Show in graph` 按鈕觸發 `onSelectEvent`，並保留獨立的「展開事件成員與來源」控制。

### Part 3 — Event Focus Mode

1. **純函式事件子圖與分頁載入（`examples/copilotkit/frontend/memory/event-graph.ts`）**:
   - 實作純函式 `buildEventGraph(facts)`：嚴格以 `(visibility, subjectId)` 建立 Subject 節點（絕不以 `wikiPageId` 合併同頁不同 Subject），以 `(visibility, edgeId)` 建立有向邊，保留平行邊、自環、方向與 `relationLabel`。
   - 實作 `loadEventNetwork(fetchPage, maxPages = 10)`：以 `facts?eventId=...&scope={visibility}&view=history&limit=100` 逐頁載入並去重，偵測重複 cursor、後端 `partial` 與 10 頁上限保護，未完整時回傳 `partial: true` 與原因，不靜默截斷。
2. **Event Focus 子圖視圖（`examples/copilotkit/frontend/memory/EventGraphView.tsx`）**:
   - 在同一 `<section aria-label="Knowledge graph" data-mode="event-focus">` 區域切換呈現 Subject-level 有向子圖，僅包含有效事件成員邊（不混入 Wiki links 或其他事件邊）。
   - 顯示 Event `title`、`summary`、`time`、已載入 Subject / Edge 數量、已載入頁數、敘事摘要語意說明，以及 `partial` 警告（「部分事件網絡」）。
   - 支援 zoom / pan / fit、拖曳與點選分離；點選 Subject 或 Edge 直接於 `Memory detail` 顯示詳情而不退出 Event Focus，並提供 `Back to global graph` 恢復原有搜尋條件與全局視窗。
   - Bot / scope / 搜尋變更、Refresh 或授權失敗（`Unauthorized`）時立即中止請求並清除 `eventFocus` 與 `selection`，不殘留過期子圖。

---

## 3. 實際修改檔案

### 新增檔案
- `examples/copilotkit/frontend/memory/explorer-types.ts`
- `examples/copilotkit/frontend/memory/EdgeDetailPanel.tsx`
- `examples/copilotkit/frontend/memory/WikiDetailPanel.tsx`
- `examples/copilotkit/frontend/memory/SubjectDetailPanel.tsx`
- `examples/copilotkit/frontend/memory/event-graph.ts`
- `examples/copilotkit/frontend/memory/EventGraphView.tsx`
- `examples/copilotkit/tests/graph-explorer-mvp.test.ts`
- `docs/GRAPH_MEMORY_EXPLORER_MVP_REPORT.md`

### 修改檔案
- `examples/copilotkit/frontend/memory/MemoryExplorer.tsx`
- `examples/copilotkit/frontend/memory/GraphView.tsx`
- `examples/copilotkit/frontend/memory/FactTimeline.tsx`
- `examples/copilotkit/frontend/memory/WikiPageList.tsx`
- `examples/copilotkit/frontend/memory/SourcePanel.tsx`
- `examples/copilotkit/frontend/style.css`
- `examples/copilotkit/tests/browser/memory-explorer.spec.ts`
- `examples/copilotkit/tests/browser/graph-v2.spec.ts`
- `examples/copilotkit/tests/browser/graph-provenance.spec.ts`

---

## 4. API 契約驗證與差異

經逐項檢查 `server/graph/v2-browser.ts`、`server/graph/v2-retrieval-store.ts`、`server/graph/provenance-browser.ts` 與 `server/graph/api.ts`，**無需修改任何後端程式碼**：

- `facts?eventId=...&scope=...&view=history&limit=100`：
  - 候選邊來自 `V2RetrievalStore.related()` 查詢 `graph_event_edge_evidence`（而非 `graph_fact_edges.event_id`），多 Event 共用 Edge 時各自保留正確成員關係。
  - 驗證 `V2Browser.expand()` 與 `V2RetrievalStore.read(ns, id, eventId)`：即使事件成員為 `state` edge，其非成員 state siblings 會因 `graph_event_edge_evidence` 過濾而被排除（已於 `tests/graph-explorer-mvp.test.ts` 新增回歸測試驗證）。
  - 驗證 cursor 分頁：`V2Browser.scan()` 以 `Buffer.compare` 嚴格跳過已回傳鍵值並推進 `nextCursor`（已於 `tests/graph-explorer-mvp.test.ts` 驗證多頁不重複且完整遍歷）。
- `publicSubject` 投影：
  - 現有契約僅公開 `subjectId`、`canonicalName`、`type`、`wikiPageId`、`parentSubjectId`、`sectionKey`，不含 `identityKey`、`aliases` 或 structured `attributes`；MVP 依計畫只呈現已公開欄位、Wiki 內容與來源，未擴充後端投影。

---

## 5. 測試命令及結果

所有命令皆於 `examples/copilotkit` 目錄執行：

| 測試項目 | 命令 | 結果 |
|---|---|---|
| TypeScript 型別檢查與 Vite 建置 | `npm run build` (`tsc --noEmit && vite build`) | **PASS**（exit code 0） |
| 單元測試與 Graph API / Provenance 合約測試 | `npx vitest run tests/graph-explorer-mvp.test.ts tests/graph-provenance-mvp.test.ts tests/graph-browser.test.ts` | **PASS**（3 files / 24 tests passed：含 `graph-explorer-mvp.test.ts` 5 tests、`graph-provenance-mvp.test.ts` 4 tests、`graph-browser.test.ts` 15 tests） |
| Graph V2 瀏覽器測試（實作 API） | `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/google-chrome ./node_modules/.bin/playwright test --config playwright.graph-v2.config.ts` | **PASS**（1 passed） |
| Provenance & Open Session 瀏覽器測試（實作 API） | `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/google-chrome ./node_modules/.bin/playwright test --config playwright.provenance.config.ts` | **PASS**（2 passed） |
| Ingest Inspector 回歸瀏覽器測試（實作 API） | `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/google-chrome ./node_modules/.bin/playwright test --config playwright.ingest-inspector.config.ts` | **PASS**（1 passed） |
| Memory Explorer 瀏覽器測試（含 MVP 合成情境） | Playwright 執行 `tests/browser/memory-explorer.spec.ts`（對本機 Vite dev server） | **2 passed / 2 skipped**（mocked 測試：延遲回應／分頁／權限拒絕 1 passed、MVP 平行邊／自環／拖曳防誤觸／Wiki・Subject 詳情／Event Focus 分頁與返回全局 1 passed；另 2 個需 `GRAPH_MEMORY_TEST=1` 與 Python `uvicorn` Host 之全端測試在本環境為 skipped，未計為 PASS） |

---

## 6. 已知限制

1. **單一事件查詢上限**：後端 `V2RetrievalStore.related()` 對單一 `eventId` 設有 128 條邊的展開上限（超過時回傳 503 `Event/slot expansion budget exceeded`）；前端另設最多 10 頁分頁保護，遇上限或後端 `partial` 時明確標示「部分事件網絡」。
2. **Wiki 層級 Related Events 彙整**：因後端無 `events?pageId=...` 端點，Wiki 層級 Related Events 係於使用者按需展開後，對該 Wiki 已載入的前 12 個 Subjects 以有限並行（concurrency = 3）查詢並以 `(visibility, eventId)` 去重；若超過 12 個 Subjects 或任一 Subject 回傳 `partial` / `nextCursor`，UI 會標示 `Partial` 並提供逐 Subject 檢視入口。
3. **Subject 結構化屬性與別名**：`publicSubject` 尚未包含 `aliases`、`identityKey` 與 `graph_subject_attributes` 投影，目前僅顯示既有公開欄位、對應 Wiki 章節與來源。
4. **Event 摘要語意**：Event 的 `title` / `summary` / `time` 仍維持既有定義（取首個建立 Edge 的 Narrative），UI 已明確註記僅供導航參考，不宣稱為完整敘事摘要。
5. **需要 Python Host 的瀏覽器測試**：`tests/browser/memory-explorer.spec.ts` 中依賴 `GRAPH_MEMORY_TEST=1` 與 Python `uvicorn` Host 的 2 個全端整合測試，於本機無 Python `uvicorn` 環境下為 skipped（未標記為 PASS），其餘 mocked 測試與 Node 實作 API 的 `graph-v2.spec.ts`、`graph-provenance.spec.ts`、`ingest-inspector.spec.ts` 皆實際執行驗證。

---

## 7. 部署影響

- **無部署需求變動**：本次變更僅限於 `examples/copilotkit/frontend/memory/` 與 `frontend/style.css` 及測試檔案，未變動資料庫 Schema、Migration、環境變數、Secret 引用、GCP 服務拓撲、建置輸入或後端路由。
- 因此 `docs/CODEX_DEPLOYMENT.md` 與 `deploy/gcp/deployment.state.json` 無需修改，且未執行任何生產環境部署。

---

## 8. 手動驗證方式

1. 於 `examples/copilotkit` 執行 `npm run build` 確認 TypeScript 與 Vite 建置通過。
2. 啟動本地服務（或測試伺服器 `node --import tsx tests/fixtures/graph-v2-browser-server.ts`，預設 `http://127.0.0.1:3039`），登入後切換至 **Graph Memory**。
3. **Part 1 驗證**：
   - 於 Knowledge graph 點選任一 Wiki 節點與紫色 Fact Edge，確認與下方 **Wiki Pages** / **Fact Edges** 清單點選開啟相同詳情。
   - 拖曳節點或平移畫布，確認不會誤觸選取切換。
   - 驗證平行邊曲線與同頁自環皆可個別點選；驗證搜尋 debounce 與 `時間檢視` (`current` / `history`) 切換。
4. **Part 2 驗證**：
   - 於 Wiki 詳情點選各個 Subject，進入 `Subject Detail` 確認顯示 `subjectId`、`wikiPageId`、`sectionKey`、`parentSubjectId`（若有）、對應 Wiki 章節、局部 Fact Edges 與 Sources。
   - 展開 Wiki 的 `Related Events（按需展開）`，確認同一事件不重複顯示。
5. **Part 3 驗證**：
   - 點擊任一 Related Event 的標題或 `Show in graph`，確認 Knowledge graph 切換為 `Event Focus` Subject 子圖（含原全局視窗外的事件成員，不含非成員邊）。
   - 於 Event Focus 內點選 Subject 與 Edge 確認詳情可查看且不退出 Focus；點擊 `Back to global graph` 確認原搜尋條件與全局視窗完整保留。
   - 切換 Bot / Scope 或點擊 `Refresh memory`，確認 Focus 與舊結果被正確清除。
