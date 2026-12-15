# Graph Memory Explorer V2 — MVP 實作報告

## 1. 版本與範圍摘要

- **Repository**: `jiangweitaiwan/hermes_agui`
- **Branch**: `main`
- **Base commit**: `627e0284ec62fe90a8d405539ca9416a94c5a604` (`add:Graph Memory Explorer V2計畫書`)
- **性質**: Frontend-only MVP（零後端 API 變更、零 DB schema / migration 變更、未引入新前端套件或全域狀態框架）
- **遵循約束**:
  - 依序完成 Part 1（三層架構與狀態分離）→ Part 2（Subject-level Wiki / Event / Edge Focus）→ Part 3（精簡語意詳情與 Raw Data）。
  - 保留既有資料模型、Parser / Matcher / Abstractor / Retrieve / Event 定義、LLM 設定與權限隔離。

---

## 2. 各 Part 完成項目

### Part 1 — Three-layer Layout & State

1. **狀態模型分離（`examples/copilotkit/frontend/memory/explorer-types.ts`）**:
   - 保留既有 `Selection` discriminated union 供 L2 Focus Detail 使用。
   - 新增 `FocusContext`（`none | wiki | event | edge`）、`FocusSnapshot`（至多保留 1 個返回快照）與 `focusKey()`。
2. **三層垂直排版與 L1 永久掛載（`examples/copilotkit/frontend/memory/MemoryExplorer.tsx`, `GraphView.tsx`, `style.css`）**:
   - **L1 Knowledge Graph**（`data-layer="l1"`）：Wiki-level 全局圖，始終掛載且不因 L2 選取或 L3 Focus 切換而重置 camera / zoom / pan 或卸載；搜尋結果（`WikiPageList`、`FactTimeline`）保留於 L1 下方。
   - **L2 Focus Detail**（`data-layer="l2"`）：顯示目前選取物件的語意內容、`Related Events` 與預設收合的 `Raw Data`。
   - **L3 Focus Graph**（`data-layer="l3"`）：獨立局部 Subject-level 圖譜（`Wiki Focus`、`Event Focus`、`Edge Focus`），未選取時顯示簡短引導提示。
   - 保留既有 `Load neighbors` 全局鄰居探索並提供 `Reset global neighbors`，不與 L3 Focus 混淆。
3. **操作契約與 L1 Edge 事件解析**:
   - 採用上下文保留方案 B：在 L3 點選 Subject、Edge 或 Wiki 容器只更新 L2 與高亮，不重建 L3、不重新 fetch、不重設 camera。
   - L1／搜尋點選 Edge 時立即顯示 L2 Edge Detail 與 L3 Edge Focus，並重用 `RelatedEvents` 查詢結果：完整結果為 `0` 保留 Edge Focus；為 `1` 自動切換 L3 至 Event Focus 同時保留 L2 Edge Detail 並高亮該 Edge；大於 `1`、loading、error 或 `partial`/`nextCursor` 則保留 Edge Focus。L3 點選共享 Edge 絕不自動切換，且遲到回應依 token/key 保護忽略。
   - 切換 Bot / Scope 或 `Refresh memory` 時立即中止請求並清除舊選取、Focus、返回快照與過期資料。

### Part 2 — Subject-level Focus Graph

1. **純函式圖譜模型（`examples/copilotkit/frontend/memory/wiki-focus-graph.ts`）**:
   - `buildWikiFocusGraph()`：建立單一 Wiki 容器節點、所有已載入本頁 Subject（含無 Fact 的孤立 Subject）、Wiki → 本頁 Subject 虛線 containment link（僅為 UI 結構，非 Fact），以及真實 Subject → Subject 有向 Fact Edge（絕不投影至 Wiki 容器）；外部 Subject 以 `isExternal: true` 標記且不展開其鄰居；嚴格以 `(visibility, subjectId)` 與 `(visibility, edgeId)` 去重（絕不依名稱合併），保留平行邊、自迴圈與同頁多 Subject 關係。
   - `buildEventFocusGraph()`：重用既有 `buildEventGraph` / `loadEventNetwork`（10 頁上限、重複 cursor 偵測、後端 `partial` 處理），僅呈現該事件授權成員 Subject/Edge，不含 containment link。
   - `buildEdgeFocusGraph()`：重用既有 edge payload 呈現單一 Edge 與端點 Subject（自迴圈呈現單一 Subject），端點缺漏時安全 fallback。
   - `mergeWikiFactsPage()`：支援 Wiki Focus `Load more facts` 分頁追加與去重。
2. **共用 L3 圖譜元件（`examples/copilotkit/frontend/memory/FocusGraphView.tsx`）**:
   - 統一支援 Wiki / Event / Edge Focus，提供獨立 zoom / pan / fit、`Back to previous focus`、drag vs click（>4px 位移閾值）、方向箭頭、平行邊與自迴圈。
   - 使用 React `useId()` 產生唯一 SVG `<marker>` ID（`GraphView.tsx` 亦同步採用），確保 L1 與 L3 SVG 同時掛載不衝突。
   - 高亮不僅依賴顏色（選取節點含外框虛線環與底線粗體文字；選取邊含外光暈、加粗線寬與底線粗體標籤），圖例清楚區分 Wiki 容器、內外部 Subject、Fact Edge 與 containment link。
   - Wiki Focus 與 L2 `WikiDetailPanel` 共享同一份 page/facts 載入狀態（避免重複請求），並將 `Current / History`、本頁 `Subject filter`、`Load more facts` 與 `Partial` 提示移至 Wiki Focus toolbar。

### Part 3 — Semantic Detail & Raw Data

1. **共用 `RawDataPanel.tsx`**:
   - 預設收合，切換 `selectionKey` 自動重設收合；提供可捲動 JSON 檢視與 `Copy JSON` 按鈕，明示僅顯示現有 API 回傳資料（非完整 DB row）並標示已載入頁數與 `Partial`。
2. **各詳情面板精簡**:
   - `WikiDetailPanel.tsx`：主畫面保留標題、Markdown、Related pages、Subjects、按需展開 Related Events（保留上限 12 Subject / 併發 3 / 去重 / Partial 標示）與明確 `Open Wiki Focus` 按鈕；移除重複的 `Related Facts` 主畫面清單；將 `Revision`、`Provenance` 與原始 API JSON 移至 `RawDataPanel`。
   - `EdgeDetailPanel.tsx`：主畫面精簡為端點／relation header、`edge.description` narrative、必要時間與不確定性／歷史語意提示、以及 `Related Events`；將技術欄位、`較早狀態 (changes)`、`Evidence` 分頁（`更多來源證據`）、`Provenance`、`SourcePanel`（含 `Open Session` 跳轉）移至 `RawDataPanel`。
   - `SubjectDetailPanel.tsx`：主畫面保留名稱、類型、所屬 Wiki（含 `Open Wiki Focus`）、對應 Wiki 章節與 `Related Events`；將技術 ID（`subjectId`、`wikiPageId`、`sectionKey`、`parentSubjectId`）、進階 `Fact Edges` 清單（保留可存取性）與 `SourcePanel` 移至 `RawDataPanel`。
   - `Event Detail`：主畫面精簡為 `title`、`summary`、`time` 與已載入統計；移除重複的成員主畫面清單，將技術欄位、成員 JSON 與 `SourcePanel` 移至 `RawDataPanel`。
   - L2 / L3 非授權類 API 錯誤皆保留局部錯誤提示與 `重試` 按鈕，不影響 L1 全局圖操作。

---

## 3. 實際修改與新增檔案

### 新增檔案
- `examples/copilotkit/frontend/memory/wiki-focus-graph.ts`
- `examples/copilotkit/frontend/memory/FocusGraphView.tsx`
- `examples/copilotkit/frontend/memory/RawDataPanel.tsx`
- `docs/GRAPH_MEMORY_EXPLORER_V2_MVP_REPORT.md`

### 修改檔案
- `examples/copilotkit/frontend/memory/explorer-types.ts`
- `examples/copilotkit/frontend/memory/MemoryExplorer.tsx`
- `examples/copilotkit/frontend/memory/GraphView.tsx`
- `examples/copilotkit/frontend/memory/WikiDetailPanel.tsx`
- `examples/copilotkit/frontend/memory/EdgeDetailPanel.tsx`
- `examples/copilotkit/frontend/memory/SubjectDetailPanel.tsx`
- `examples/copilotkit/frontend/memory/WikiPageViewer.tsx`
- `examples/copilotkit/frontend/memory/SourcePanel.tsx`
- `examples/copilotkit/frontend/style.css`
- `examples/copilotkit/tests/graph-explorer-mvp.test.ts`
- `examples/copilotkit/tests/browser/memory-explorer.spec.ts`
- `examples/copilotkit/tests/browser/graph-v2.spec.ts`
- `examples/copilotkit/tests/browser/graph-provenance.spec.ts`

---

## 4. 決策差異與實作說明

1. **共用渲染器與舊 `EventGraphView.tsx`**：依計畫新增 `FocusGraphView.tsx` 與 `wiki-focus-graph.ts` 統一承載 Wiki / Event / Edge Focus，並保留 `event-graph.ts` 既有 `buildEventGraph` / `loadEventNetwork` 邏輯；原有 `EventGraphView.tsx` 未刪除以避免破壞外部或歷史參照，主畫面已改由 `FocusGraphView.tsx` 統一渲染。
2. **搜尋結果收合整合（P1 選配）**：計畫書明訂搜尋結果收合為 P1 選配且不阻擋核心交付；本次優先保留既有 `WikiPageList` 與 `FactTimeline` 呈現於 L1 下方，確保鍵盤與既有測試流程零退化。
3. **共享 Wiki 初始請求去重**：實作時於 `MemoryExplorer.tsx` 在 L3 聚焦同一 Wiki 的首個 render 即提供載入中 `sharedData` 佔位狀態，確保 `WikiDetailPanel` 與 L3 Wiki Focus 嚴格共用單次 `facts?pageId=...` 與 `pages/...` 請求（已由瀏覽器測試驗證 `wikiAFactsFetches === 1`）。

---

## 5. 測試命令與結果

所有命令皆於 `examples/copilotkit` 目錄執行：

| 測試項目 | 命令 | 結果 |
|---|---|---|
| TypeScript 型別檢查與 Vite 建置 | `npm run build` (`tsc --noEmit && vite build`) | **PASS**（exit code 0） |
| 單元測試與 Graph API / Provenance 合約測試 | `npx vitest run tests/graph-explorer-mvp.test.ts tests/graph-provenance-mvp.test.ts tests/graph-browser.test.ts` | **PASS**（3 files / 27 tests passed：含 `graph-explorer-mvp.test.ts` 8 tests、`graph-provenance-mvp.test.ts` 4 tests、`graph-browser.test.ts` 15 tests） |
| Graph V2 瀏覽器測試（真實 Node V2 API） | `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/google-chrome ./node_modules/.bin/playwright test --config playwright.graph-v2.config.ts` | **PASS**（1 passed） |
| Provenance & Open Session 瀏覽器測試（真實 Node API） | `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/google-chrome ./node_modules/.bin/playwright test --config playwright.provenance.config.ts` | **PASS**（2 passed） |
| Ingest Inspector 回歸瀏覽器測試（真實 Node API） | `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/google-chrome ./node_modules/.bin/playwright test --config playwright.ingest-inspector.config.ts` | **PASS**（1 passed） |
| Memory Explorer V2 瀏覽器測試（A01–A12 合成情境） | Playwright 執行 `tests/browser/memory-explorer.spec.ts`（對本機 `vite preview`） | **3 passed / 2 skipped**（mocked 測試：延遲回應／分頁／權限拒絕 1 passed、V2 三層架構／上下文保留／共享請求／Raw Data／SVG marker 唯一性 1 passed、L1 Edge 0/1/N/partial/error 解析與 L3 錯誤隔離 1 passed；另 2 個需 `GRAPH_MEMORY_TEST=1` 與 Python `uvicorn` Host 之全端整合測試在本環境為 skipped，未計為 PASS） |

---

## 6. 已知限制

1. **Wiki 層級 Related Events 查詢上限**：後端無 `events?pageId=...` 端點，Wiki Related Events 維持按需展開、前 12 個 Subjects、併發 3、去重與明確 `Partial` 提示。
2. **單一事件查詢上限**：維持後端 128 條邊展開上限與前端最多 10 頁分頁保護，遇上限或 `partial` 時明確標示「部分事件網絡」。
3. **需要 Python Host 的瀏覽器測試**：`tests/browser/memory-explorer.spec.ts` 中依賴 `GRAPH_MEMORY_TEST=1` 與 Python Host 的 2 個測試未在本環境執行（標記為 skipped，不計為 PASS）。
4. **Event 摘要語意**：Event 的 `title` / `summary` / `time` 仍取自首個建立邊的敘事，UI 已明確註記僅供導航參考。

---

## 7. 部署需求

- **無後端或資料庫變更**：本次變更僅限前端（`examples/copilotkit/frontend/`）與測試檔案，無 DB migration、無環境變數或 Secret 變動、無 GCP 拓撲契約變動，因此 `docs/CODEX_DEPLOYMENT.md` 與 `deploy/gcp/deployment.state.json` 無需更新。
- **前端生效方式**：前端需依既有部署流程重新 build / deploy 才會於線上生效；本次未執行任何生產環境部署。
