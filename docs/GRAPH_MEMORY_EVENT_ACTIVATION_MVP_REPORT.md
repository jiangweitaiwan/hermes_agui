# Graph Memory Retrieve — Event-based Spreading Activation MVP 實作報告

- 計畫規格：`docs/GRAPH_MEMORY_EVENT_ACTIVATION_MVP_PLAN.md`
- Base Commit：`f6734e31024d6edddd90295db53d322bb73eac71`
- Retrieval Mode：`v4`（保留 `v2` / `v3` 作為明確回退選項，不自動降級）

## 1. 實作摘要

### Part 1 — Event 資料與 Embedding
- **Event Narrative 綁定**：在 `examples/copilotkit/server/graph/v2-types.ts` 的 `EventSchema` 新增可選欄位 `narrative`（舊資料向下相容），於 `relation-abstractor.ts` 將同一個 `eventRef` 對應的所有 Ingest Parser 原始 Narrative 寫入 `MemoryEvent.narrative`。
- **Additive Migration (`021_graph_event_embeddings.sql`)**：新增 `hermes_agui_runtime.graph_event_embeddings` 與索引 `graph_event_edge_member`，沿用既有 `guard_graph_identity` trigger 與更新 `embedding_switch_status()`，並在 migration 內以 role-guarded `DO` 區塊授權 `hermes_runtime`（不改動歷史 migration 與 `database-grants.sql` checksum）。同步更新 `v2-sqlite-schema.ts`。
- **EventVectorIndex (`server/graph/event-embedding.ts`)**：重用既有 embedding client、fingerprint、dimension 與 budget；支援冪等分批 `update()`、`pending()`、`readiness()`（回報 `eligible / ready / missing / stale / legacyNarrative / failed`）、一次批次 `encode()`、scoped `vectors()`。
- **撤銷與 Backfill**：`v2-revoke.ts` 與 `ingest-queue.ts` 在來源撤銷時同步刪除 `graph_event_embeddings`；`evolution.ts` 於 embedding stage 一併更新與驗證 Event vectors；`ingest-cli.ts` 支援 `vectors`、`event-vectors`、`event-readiness` 指令；`health.ts` 新增 `eventEmbeddings` 統計。

### Part 2 — Planner、Parser 與 Keyword Matcher
- **LLM Task & Contract**：新增 `v4-planner`（role `graph_query`）與 `v4-story`（role `graph_story`）至 `llm/schema/`、`llm/prompts/registry.ts`、`llm/config.ts`、`llm/prompt-contract.ts`、`llm/validation/retrieval.ts`、`llm/deployment.ts` 與 `frontend/LLMPrompts.tsx`。在 `llm/control-contract.ts` 保留既有 v3 與 legacy manifest 於 `compatibleTaskFingerprints`，並更新 `hermes_agui/core/llm_task_contract.json`。
- **MemoryPlanner (`server/memory/planner.ts`)**：依當前 user message 與同 thread 有界近期對話（`extractRecentTurns`，`pipeline.ts` / `middleware.ts` 傳入）判斷 `{ retrieve: false }` 或 `{ retrieve: true, query }`；失敗、超時或非法輸出時 fail-open 至正常 Agent Run，不啟動舊版檢索。
- **KeywordMatcher (`server/graph/keyword-matcher.ts`)**：純關鍵字 + 別名比對，**不使用 Subject Embedding、不做向量搜尋、不呼叫 Matcher LLM**。依 `exact > normalized_exact > partial` 優先序（有 exact/normalized_exact 時不混入 noisy partial），具中英文短詞保護（ASCII < 3、CJK < 2 僅允許 exact）、詞邊界加權、跨 query subject 去重，且所有候選均經 `V2RetrievalStore.subject()` 驗證來源有效性與 ACL。

### Part 3 — EXPANDER 與 Memory Net
- **V2RetrievalStore 查詢擴充 (`server/graph/v2-retrieval-store.ts`)**：新增 `subjectAliases`、`relatedEvents`、`readEvent`、`stateSlotEdges`（僅供 current-state 有效性檢核，不作全域召回 seed）。
- **EventExpander (`server/graph/event-expander.ts`, `server/graph/v4-net.ts`)**：
  - 僅從 matched seed subjects 出發；每個 query narrative 於展開開始時一次性批次 embedding，並在整個 BFS 內快取事件分數（無距離衰減、不累乘前層分數）。
  - 每個 Subject 依閾值（含等於）與 Top K Events 排名；激活後整份有效 Event 原子加入 Net（超過 `maxActivatedEvents / maxSubjects / maxFactEdges / bytes` 預算時整筆跳過並標記 `net_budget`，不切斷單一 Event 邊）。
  - Frontier 傳播嚴格限制為與當前 Subject 直接相連的 Fact Edges（保留原邊方向、已激活 Event 仍可由其他 Subject 沿直接邊傳播、Net 成員與 Active Frontier 分離）。
  - 支援 state-slot 有效性降級（避免過期 state 被呈現為 `latest`）、Wiki Page lookup（含 wiki-only 無 narrative 路徑）與最終 revalidation。

### Part 4 — Storyteller、雙段 Context 與整合
- **V4Storyteller (`server/memory/v4-storyteller.ts`)**：以 namespace-scoped opaque refs（`ev:...`、`wiki:...`）約束引用，程式驗證所有 ref 均存在且非空故事至少引用一個 Event；wiki-only 自動跳過 LLM；失敗或非法引用時降級為明確標示的 `[Deterministic Event Facts — not LLM story]`。
- **雙段 Context Assembler (`server/memory/v4-context.ts`)**：分離輸出 `[Graph Memory — Event Story]` 與原文 `[Graph Memory — Subject Knowledge]`，遵守既有 `ContextAssembler` UTF-8 byte / record 預算與 HMAC `runtimeMemory` envelope 路徑。
- **V4Orchestrator (`server/memory/v4-orchestrator.ts`)**：整合進 `graph-memory.ts`、`graph/provider.ts`、`memory/runtime-memory-manager.ts`、`application.ts`；不自動 fallback 至 V2/V3，且在 Storyteller 生成後進行最終 revalidation，若來源於期間撤銷則丟棄過期 story。

## 2. 預設有效配置（`RetrievalConfig.v4`）

| 參數 | 預設值 | 說明 |
|---|---:|---|
| `retrievalMode` | `"v2"`（啟用新版設 `"v4"`） | 保留 `"v2"` / `"v3"` 明確回退 |
| `matcherTopK` | `3` | 每個 Query Subject 最多命中數 |
| `eventTopKPerSubject` | `3` | 每個 frontier Subject 最多激活 Event 數 |
| `eventActivationThreshold` | `0.70` | Event Narrative cosine similarity 閾值（含等於） |
| `maxExpansionDepth` | `3` | 從 seed 起最多擴散層數 |
| `maxActivatedEvents` | `20` | Net 最大 Event 數 |
| `maxSubjects` | `40` | Net 最大 Subject 數 |
| `maxFactEdges` | `100` | Net 去重後最大 Fact Edge 數 |

## 3. Migration、Backfill 與啟用 / 回退步驟

1. **套用 Additive Migration**：依既有流程執行 `node --import tsx server/storage/migrate-cli.ts`（套用 `021_graph_event_embeddings.sql`）。
2. **檢查與回填 Event Vectors**：
   - 僅檢視就緒度：`node --import tsx server/graph/ingest-cli.ts <DATA_ROOT> <CONFIG_JSON> event-readiness`
   - 執行冪等回填：`node --import tsx server/graph/ingest-cli.ts <DATA_ROOT> <CONFIG_JSON> event-vectors`（或 `vectors` 一併更新）
3. **啟用 V4**：確認 `readiness.missing === 0` 且 `queryParser` / `embedding` 已配置後，將 runtime graph config 的 `retrievalMode` 設為 `"v4"`。
4. **回退**：將 `retrievalMode` 明確切回 `"v3"` 或 `"v2"` 即可，無須刪除資料或回退 schema。

## 4. 實際修改與新增檔案

- **新增**：
  - `examples/copilotkit/server/storage/migrations/021_graph_event_embeddings.sql`
  - `examples/copilotkit/server/graph/event-embedding.ts`
  - `examples/copilotkit/server/graph/keyword-matcher.ts`
  - `examples/copilotkit/server/graph/v4-net.ts`
  - `examples/copilotkit/server/graph/event-expander.ts`
  - `examples/copilotkit/server/llm/schema/planner.ts`
  - `examples/copilotkit/server/llm/schema/v4-story.ts`
  - `examples/copilotkit/server/memory/planner.ts`
  - `examples/copilotkit/server/memory/v4-storyteller.ts`
  - `examples/copilotkit/server/memory/v4-context.ts`
  - `examples/copilotkit/server/memory/v4-orchestrator.ts`
  - `examples/copilotkit/tests/graph-v4-event-activation.test.ts`
  - `examples/copilotkit/tests/graph-v4-runtime.test.ts`
  - `docs/GRAPH_MEMORY_EVENT_ACTIVATION_MVP_REPORT.md`
- **修改**：
  - `examples/copilotkit/server/graph/v2-types.ts`, `relation-abstractor.ts`, `v2-sqlite-schema.ts`, `v2-revoke.ts`, `ingest-queue.ts`, `v2-retrieval-store.ts`, `provider.ts`, `evolution.ts`, `ingest-cli.ts`, `health.ts`, `query-config.ts`, `types.ts`
  - `examples/copilotkit/server/llm/schema/registry.ts`, `prompts/registry.ts`, `config.ts`, `prompt-contract.ts`, `validation/retrieval.ts`, `control-contract.ts`, `deployment.ts`, `embedding-migration.ts`
  - `examples/copilotkit/server/memory/pipeline.ts`, `middleware.ts`, `runtime-memory-manager.ts`
  - `examples/copilotkit/server/graph-memory.ts`, `application.ts`
  - `examples/copilotkit/frontend/LLMPrompts.tsx`
  - `hermes_agui/core/llm_task_contract.json`

## 5. 驗證命令與結果

- `examples/copilotkit`: `npm run build` (`tsc --noEmit && vite build`) — **PASS**
- `examples/copilotkit`: `npx vitest run --maxWorkers=1 --testTimeout=20000 tests/graph-v4-event-activation.test.ts tests/graph-v4-runtime.test.ts tests/graph-v3-runtime.test.ts tests/graph-v3-net.test.ts` — **4/4 files, 24/24 tests PASS**
- `examples/copilotkit`: `npx vitest run --maxWorkers=2 tests/llm-prompts.test.ts tests/llm-control.test.ts tests/llm-registry.test.ts tests/llm-validation.test.ts tests/graph-v3-config.test.ts tests/graph-v3-storyteller.test.ts tests/runtime-memory.test.ts tests/graph-explorer-mvp.test.ts` — **PASS**
- `examples/copilotkit`: `npx vitest run tests/graph-v2-retrieval.test.ts` — **6/6 PASS**
- `llm_task_contract.json` 一致性驗證 (`deployedTaskContract()` 比對，含兩組相容舊版 fingerprint) — **PASS**
- `python3 -m scripts.ci.migration_gate` — **PASS**

## 6. 注意事項與後續風險

- 歷史上已入庫且沒有 `Event.narrative` 欄位的舊 Event 會以原本的 `Event.summary`（第一段 parser narrative）進行回填，並於 `readiness.legacyNarrative` 計數呈現；若需完整多段 narrative 可針對對應來源重跑 ingest。
- `eventActivationThreshold` 預設 `0.70` 為 MVP 起始值，正式切換前建議以目標 embedding 模型於測試環境小量實測校準。
- 本次環境未預裝 PM Python venv 與 disposable PostgreSQL，故未執行 `scripts/test.sh` 的 PG/Python 整合測試（CI 將於 push 後自動驗證完整 gate）。
