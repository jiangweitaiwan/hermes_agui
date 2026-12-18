# Graph Memory V5 — Wiki-first Ingest & Dreaming MVP 實作報告

- 依據規格：`docs/GRAPH_MEMORY_V5_WIKI_FIRST_DREAMING_MVP_PLAN.md`（commit `18ad9b28d28f594baf78b890727b404950780e0a`）
- 性質：Part 1–4 完整 MVP 落地、回歸測試與部署契約更新報告

## 1. 交付範圍與實作總覽

### Schema、Migration 與 LLM Task Contract
- **Additive Migration（Postgres & SQLite 同步）**：
  - `examples/copilotkit/server/storage/migrations/022_graph_memory_v5.sql`
  - `examples/copilotkit/server/graph/v2-sqlite-schema.ts`
  - 放寬 `graph_compiler_namespaces` 支援 `'v5'`（禁止同 namespace 混用 `v2`/`v5`），新增 6 張 additive 表：`graph_subject_state_evidence`、`graph_event_memberships`、`graph_merge_decisions`、`graph_subject_redirects`、`graph_wiki_identity_embeddings`（掛載 `guard_graph_identity()` 並納入 `embedding_switch_status()`）、`graph_dreaming_jobs`。
  - `graph_subjects.identity_key` 在 V5 使用 `v5:<subjectId>` 作為 storage key，與語意 `identity` 欄位解耦，無須對既有表做破壞性 ALTER。
- **LLM Task Contract（向下相容 V4/V3/Legacy）**：
  - 新增 `v5-parser`（`graph_parser`）、`v5-relations`（`graph_relations`）、`v5-verifier`（`graph_matcher`）、`v5-rewriter`（`graph_parser`）至 `server/llm/schema/v5-*.ts`、`server/llm/schema/registry.ts`、`server/llm/prompts/registry.ts`、`server/llm/config.ts`、`server/llm/prompt-contract.ts`、`frontend/LLMPrompts.tsx`。
  - `server/llm/control-contract.ts` 與 `hermes_agui/core/llm_task_contract.json` 保留 V4、V3 與 legacy `compatibleTaskFingerprints`，不需重寫已發布 Release。

### Part 1 — Wiki-first Ingest
- `server/graph/v5-types.ts`、`server/graph/v5-parser.ts`、`server/graph/v5-relations.ts`、`server/graph/v5-wiki-renderer.ts`、`server/graph/compiler-v5.ts`、`server/graph/v5-store.ts`。
- 取消同步 `matchSubjects` 與 `graphSubjects` 全域掃描；依 `(ns, sourceId, sourceVersion, local ref)` 確定性分配 Subject ID 與獨立 1:1 `wikiPageId`（`parentRef` 不共用 Wiki 頁）。
- 獨立 Event Assembler 寫入 `graph_event_memberships`（0-edge Event 合法）；無跨 Subject Narrative 時跳過 `v5-relations` LLM；嚴格禁止 V5 self-edge 與 state fact edge。
- 初次 Wiki 由 `renderV5Wiki` 確定性渲染（Identity / Attributes / States），無額外 Rewriter LLM；同交易註冊 `graph_dreaming_jobs` outbox。

### Part 2 — Dreaming Pipeline
- `server/graph/wiki-identity-embedding.ts`、`server/graph/dreaming-verifier.ts`、`server/graph/dreaming-rewriter.ts`、`server/graph/dreaming-worker.ts`。
- `WikiIdentityVectorIndex` 僅對同 namespace 有效 canonical Subject 建立 Identity Embedding（不含版本/State 歷史/Event Narratives），提供 `topK=5`、`threshold=0.75` 候選檢索與 exact name/alias 補充。
- `verifyWikiPair` 嚴格驗證雙邊不透明 evidence ref，任何無效引用或單邊證據 fail-closed 降級為 `uncertain`；`graph_merge_decisions` 提供 pair-revision cache 避免重複 LLM 呼叫。
- `rewriteMergedWiki` 驗證 `canonicalName` 來源與所有 `claimRefs` 覆蓋（State History 不交由 LLM 改寫）；`DreamingWorker` 支援 lease、retry、dry-run（`apply: false`）與 health 統計，並接線至 `MemoryEvolution`（預設關閉）。

### Part 3 — Canonical Redirect & Graph Consistency
- `server/graph/canonical-store.ts`、`server/graph/dreaming-merger.ts`、`server/graph/v2-revoke.ts`、`server/graph/ingest-queue.ts`、`server/graph/v2-browser.ts`。
- `DreamingMerger` 於單一原子交易內鎖定雙根（排序防 deadlock）、檢查並發 redirect 與 live sources、扁平化更新 loser 與其全體既有成員至 winner、發布合併後 Wiki Page 並刪除 loser 向量；提供受控 `undoMerge()`。
- Source Revocation 同步刪除受影響 `graph_event_embeddings`（含 `graph_event_memberships`）與 `graph_wiki_identity_embeddings`，當成員失去所有有效來源證據時自動停用相關 `graph_subject_redirects` 並將 merge decision 標記 `reverted`。
- `V2Browser` 解析 canonical `subjectId` 並隱藏合併後退化為 self-loop 的 V5 edges。

### Part 4 — V4 Retrieve Adaptation
- `server/graph/state-temporal-view.ts`、`server/graph/v2-retrieval-store.ts`、`server/graph/event-embedding.ts`、`server/graph/v4-net.ts`、`server/graph/event-expander.ts`、`server/memory/v4-context.ts`、`server/memory/v4-orchestrator.ts`。
- `V2RetrievalStore` 統一套用 canonical 解析、`membersOf` 展開、`graph_event_memberships` 0-edge Event 讀取與 ACL-verified `subjectAttributes` / `subjectStates`。
- `EventVectorIndex` 支援 `graph_event_memberships` 活性判定，0-edge Event 可被正常嵌入與激活檢索，但不作為跨 Subject 擴散邊。
- `resolveWikiStateView` 依 `(canonicalSubjectId, property, scope)` 與有效時間計算 `current` / `as_of` / `history` / `uncertain`（不比較 semver、不合併 unknown 與 explicit scope、保留衝突與 `assistant_unverified`）。
- `assembleV4Context` 於 V5 輸出三段式 Context（`[Graph Memory — Event Story]`、`[Graph Memory — Subject Attributes]`、`[Graph Memory — Subject States]`），純 Wiki/State 查詢跳過 Storyteller；既有 V2/V4 雙段式行為維持不變。

## 2. 驗證結果

- **TypeScript + Vite Build**：`cd examples/copilotkit && npm run build` — PASS
- **V5 新測試套件（SQLite）**：
  - `tests/graph-v5-ingest.test.ts` — PASS（Part 1：Wiki-first ingest、無同步 Matcher、0-edge event、獨立 component Wiki、self-edge/壞 quote 拒絕、generation 隔離）
  - `tests/graph-v5-dreaming-merge.test.ts` — PASS（Part 2 & 3：invalid citation fail-closed、pair cache、原子合併、三節點 cluster 扁平化、source revoke 失效 redirect、`undoMerge`）
  - `tests/graph-v5-e2e-retrieval.test.ts` — PASS（Part 4 & §8.1 S1–S6 全通路：合併別名召回、純 State 查詢跳過 Storyteller、rollback 時間排序、`as_of`、staging scope 分離、planned 狀態不生效、0-edge 事件激活、三段式 Context、Revoke S2 重算最新狀態、unverified 衝突保留）
- **既有回歸測試**：`graph-v4-event-activation`、`graph-v4-runtime`、`graph-ingest-parser`、`graph-v2-retrieval`、`graph-browser`、`graph-explorer-mvp`、`llm-control`、`llm-prompts`、`llm-validation` — 見最終執行輸出。
- **Disposable PostgreSQL 16 Migration Gate**：`tests/migrations.test.ts`（prefixes `0`, `1`, `10` + idempotent rerun 涵蓋 `022_graph_memory_v5.sql`）— PASS (3/3)

## 3. 未執行項與後續事項

- **真實外部 LLM Provider Quality Smoke**：本環境未配置線上 LLM API 金鑰，尚未執行真實 Provider 的品質 smoke 測試（§8.2）；上線前應於隔離測試 namespace 使用固定 S1–S6 fixture 補跑並校準 `similarityThreshold`。
- **正式環境部署**：本實作未執行任何 GCP 部署或破壞性 DB 操作；上線請依 `docs/CODEX_DEPLOYMENT.md` 的 V5 分階段流程執行。
