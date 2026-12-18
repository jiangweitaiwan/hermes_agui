# Graph Memory Single-Pipeline Cleanup MVP Report

- **Base Commit:** `80718f2d9b061f70f8d4cd1e03d187085d861ed8` (`add:Graph Memory Single Pipeline Cleanup plan`)
- **Working Tree State:** Completed & verified on `main` (ready for deployment review)
- **Deployment Status:** **未部署**（未觸碰任何 GCP 線上資源、未清空任何線上 Graph 資料或執行生產 migration）
- **Reference Plan:** `docs/GRAPH_MEMORY_SINGLE_PIPELINE_CLEANUP_MVP_PLAN.md`
- **Current Architecture Doc:** `docs/GRAPH_MEMORY_ARCHITECTURE.md`
- **Current Deployment Runbook:** `docs/CODEX_DEPLOYMENT.md`

---

## 1. Definition of Done 達成摘要

| 指標 | 基準 | 目標 | 實作結果 |
|---|---:|---:|---:|
| Ingest 執行路徑 | 3 | 1 | **1**（`compiler.ts`：Wiki-First） |
| Retrieve 執行路徑 | 3 | 1 | **1**（`retrieval-orchestrator.ts`：Event Activation + Planner + Storyteller） |
| Dreaming 管線 | 1 | 1 | **1**（`dreaming-worker.ts` / `dreaming-verifier.ts` / `dreaming-merger.ts` / `dreaming-rewriter.ts`） |
| Graph LLM 生成 Tasks（不含 `agent_primary` 與 `embedding`） | 14 | 7 | **7**（`ingest-parser`, `ingest-abstractor`, `retrieve-planner`, `retrieve-parser`, `retrieve-storyteller`, `dreaming-verifier`, `dreaming-rewriter`） |
| 需維護的向量索引種類 | 4 | 2 | **2**（`graph_event_embeddings`, `graph_wiki_identity_embeddings`） |
| 舊 Compiler/Retrieve 選項 | 多組 | 0 | **0**（移除 `graphCompilerVersion`、`retrievalMode`，舊值 fail-fast 拒絕） |
| 可執行舊 Task Fingerprints | 3 組相容 | 0 | **0**（`compatibleTaskFingerprints: []`，唯一 `taskFingerprint: ecc0b76eceedca71c3b5cbc0b2c17c823e3e5905bc8dede959ea83071205f140`） |
| 舊 Graph 資料轉換 / replay | 可能需要 | 不執行 | **不執行**（新資料直入唯一管線） |

---

## 2. 各 Part 變更摘要

### Part 1 — Runtime / Compiler / Retriever / Embedding 單一化
- **Ingest 單一化**：移除 V1/V2 compiler 與同步 Subject Matcher，收斂為唯一 `examples/copilotkit/server/graph/compiler.ts`（`ingest-parser.ts` → `relation-abstractor.ts` → `wiki-renderer.ts` → `graph-store.ts`）。`state` edge 與 self-loop 在驗證與寫入階段強制拒絕。
- **Retrieve 單一化**：移除 V1/V2/V3 orchestrator、old storyteller、structured/subject/edge retriever 與 net-builder，收斂為 `examples/copilotkit/server/memory/retrieval-orchestrator.ts` + `event-expander.ts` + `memory-net.ts` + `storyteller.ts` + `context-builder.ts`。無任何舊版 fallback。
- **Embedding 單一化**：移除 `edge-embedding.ts` 與舊 Wiki section embedding 寫入/查詢路徑；`evolution.ts`、`embedding-migration.ts`、`empty-dimension-init.ts`、`health.ts` 僅維護 `graph_event_embeddings` 與 `graph_wiki_identity_embeddings`。
- **Config / API 收斂**：移除 `graphCompilerVersion` 與 `retrievalMode` 切換；舊設定與舊 API stage 名稱明確拒絕。同步移除 `deploy/gcp/runtime.vertex.example.json` 與 `deploy/gcp/runtime.managed.example.json` 中的舊版本開關。

### Part 2 — LLM Task Contract / Registry / Validation / UI 清理
- **7 個 Graph LLM Tasks**：
  - Ingest：`ingest-parser`、`ingest-abstractor`
  - Retrieve：`retrieve-planner`、`retrieve-parser`、`retrieve-storyteller`
  - Dreaming：`dreaming-verifier`、`dreaming-rewriter`
  - （加上非 Graph 的 `agent_primary` 與共用 `embedding`）
- **Contract 嚴格化**：更新 `examples/copilotkit/server/llm/control-contract.ts`、`prompts/registry.ts`、`schema/registry.ts` 與 `hermes_agui/core/llm_task_contract.json`，移除 `compatibleTaskFingerprints` 歷史相容表，TS 與 Python 兩端完全對齊。
- **Prompt Override / Release 升級**：`examples/copilotkit/server/llm/control-upgrade.ts` 僅保留現行 7 個 Graph task + `agent_primary` + `embedding` 的升級與審計語意，淘汰舊 task override。
- **Frontend UI 更新**：更新 `LLMPrompts.tsx`、`LLMEmbedding.tsx`、`IngestJobDetail.tsx`、`StageInspector.tsx`、`StageTimeline.tsx`，移除舊 task/stage 與退役向量種類的 UI 顯示。

### Part 3 — Graph-Only Controlled Reset & Schema Cleanup
- **受控 Graph-only Reset 工具**：新增 `examples/copilotkit/server/storage/graph-reset.ts` 與 `examples/copilotkit/server/storage/graph-reset-cli.ts`（支援 `--dry-run`、顯式確認保護與 allowlist 清理）。
  - **清理範圍（Graph 派生資料）**：`graph_subjects`, `graph_subject_aliases`, `graph_subject_attribute_evidence`, `graph_subject_state_evidence`, `graph_events`, `graph_event_memberships`, `graph_fact_edges`, `graph_edge_evidence`, `graph_event_edge_evidence`, `graph_event_embeddings`, `graph_wiki_identity_embeddings`, `graph_subject_redirects`, `graph_merge_decisions`, `graph_dreaming_jobs`, `graph_fact_tokens`, `graph_ingest_jobs`, `graph_ingest_stage_artifacts`, `graph_wiki_pages`, `graph_wiki_revisions` 以及退役表資料（`graph_edge_embeddings`, `graph_embeddings`, `graph_compiler_namespaces`）。
  - **嚴格保留（非 Graph 與原始來源）**：`graph_sources`（含已撤銷 source 安全語意與原件 metadata）、`bot_registry`、`thread_mappings`、`llm_*` 控制平面與 release/config、migration ledger（`schema_migrations` / `agui_schema_migrations`）、以及任何非 Graph 表與 GCS 原始上傳原件。
- **Additive Postgres Migration**：新增 `examples/copilotkit/server/storage/migrations/023_graph_memory_cleanup.sql`：
  - 保留 `001`–`022` 歷史 migration 與 `deploy/gcp/*grants.sql` checksum 完全不動。
  - 若偵測到退役表（`graph_edge_embeddings`、`graph_embeddings`、`graph_compiler_namespaces`）仍有未清理資料，明確 `RAISE EXCEPTION` fail-fast，要求先執行受控 Graph-only reset。
  - 檢查通過後 `DROP TABLE IF EXISTS` 移除上述 3 張退役表，並更新 `embedding_switch_status()` 等相關函數使其僅依賴 2 張現行向量表。
- **SQLite Schema 更新**：重命名並精簡為 `examples/copilotkit/server/graph/graph-sqlite-schema.ts`，與 Postgres 現行表結構對齊。

### Part 4 — Naming / Tests / Docs / Deployment Runbook
- **功能命名統一**：依計畫完成檔案重命名（`compiler.ts`, `ingest-parser.ts`, `relation-abstractor.ts`, `wiki-renderer.ts`, `graph-types.ts`, `graph-store.ts`, `graph-retrieval-store.ts`, `graph-browser.ts`, `revoke.ts`, `graph-sqlite-schema.ts`, `memory-net.ts`, `retrieval-orchestrator.ts`, `storyteller.ts`, `context-builder.ts`）。保留既有穩定 storage key（如 `v5:subject:*`）避免無謂變更資料識別格式。
- **計畫外但必要的設計決策**：
  - **保留 `graph_fact_tokens`**：確認 Explorer lexical search（`graph-retrieval-store.ts`）仍依賴此表提供精簡關鍵字搜尋，保留該表但不維護任何舊版 Retrieval 管線。
  - **更新 `FakeGraphProvider`**：使測試 stub 暴露現行 `v4` (`query`, `validateNet`)、`planner`、`v4Storyteller` 介面，讓 Runtime / Python Host bridge 測試直接覆蓋唯一檢索路徑。
  - **既有 Category B 測試遷移**：更新 `tests/hermes_agui/test_managed_llm.py`、`test_runtime_memory.py`、`test_graph_evolution.py` 以及 `examples/copilotkit/tests/*.test.ts`、`tests/acceptance/*.pg.ts` 至 V5 `{ wikis, narratives }` schema 與 7-task contract，並新增 `examples/copilotkit/tests/graph-single-pipeline-cleanup.test.ts` 驗證 reset/migration/contract/reject-legacy 邊界。
- **文件交付**：
  - 更新 `docs/CODEX_DEPLOYMENT.md`（stateful 現行部署指南，移除 V1/V2/V3 切換、舊向量 backfill 與舊 task hash compatibility）。
  - 建立 `docs/GRAPH_MEMORY_ARCHITECTURE.md`（唯一現行架構文件）。
  - 建立本報告 `docs/GRAPH_MEMORY_SINGLE_PIPELINE_CLEANUP_MVP_REPORT.md`。

---

## 3. 退役清單（Removed Inventory）

### 退役 Server 模組（24 檔）
- `examples/copilotkit/server/graph/compiler-v2.ts`
- `examples/copilotkit/server/graph/compiler-v5.ts`（合併為唯一 `compiler.ts`）
- `examples/copilotkit/server/graph/edge-embedding.ts`
- `examples/copilotkit/server/graph/edge-retriever.ts`
- `examples/copilotkit/server/graph/net-builder.ts`
- `examples/copilotkit/server/graph/parser.ts`
- `examples/copilotkit/server/graph/structured-retriever.ts`
- `examples/copilotkit/server/graph/subject-matcher.ts`
- `examples/copilotkit/server/graph/subject-retriever.ts`
- `examples/copilotkit/server/graph/wiki-merger.ts`
- `examples/copilotkit/server/graph/wiki-rewriter.ts`
- `examples/copilotkit/server/memory/retriever.ts`
- `examples/copilotkit/server/memory/story-context.ts`
- `examples/copilotkit/server/memory/story-types.ts`
- `examples/copilotkit/server/memory/story-validator.ts`
- `examples/copilotkit/server/memory/v3-orchestrator.ts`
- 命名重構取代之原版檔：`v2-browser.ts`, `v2-retrieval-store.ts`, `v2-revoke.ts`, `v2-sqlite-schema.ts`, `v2-store.ts`, `v2-types.ts`, `v4-net.ts`, `v5-parser.ts`, `v5-relations.ts`, `v5-store.ts`, `v5-types.ts`, `v5-wiki-renderer.ts`, `memory/v4-context.ts`, `memory/v4-orchestrator.ts`, `memory/v4-storyteller.ts`

### 退役 LLM Schema 與 Prompt Fixture（6 檔）
- `examples/copilotkit/server/llm/schema/legacy.ts`
- `examples/copilotkit/server/llm/schema/matcher.ts`
- `examples/copilotkit/server/llm/schema/parser.ts`
- `examples/copilotkit/server/llm/schema/relations.ts`
- `examples/copilotkit/server/llm/schema/story.ts`
- `examples/copilotkit/server/llm/prompts/regression-v1.json`

### 退役資料表與設定鍵
- **資料表（於 `023_graph_memory_cleanup.sql` DROP）**：`graph_edge_embeddings`, `graph_embeddings`, `graph_compiler_namespaces`
- **設定鍵**：`graphCompilerVersion`, `retrievalMode`
- **Contract 相容欄位內容**：`compatibleTaskFingerprints`（清空為 `[]`）

### 退役測試與舊版 Probe Fixtures（19 檔）
- `examples/copilotkit/tests/fixtures/graph-v3-probe.ts`
- `examples/copilotkit/tests/fixtures/wiki-evaluate.ts`
- `examples/copilotkit/tests/graph-ingest-parser.test.ts`
- `examples/copilotkit/tests/graph-ingest-simplification.test.ts`
- `examples/copilotkit/tests/graph-v2-postgres.test.ts`
- `examples/copilotkit/tests/graph-v2-retrieval.test.ts`
- `examples/copilotkit/tests/graph-v2.test.ts`
- `examples/copilotkit/tests/graph-v3-config.test.ts`
- `examples/copilotkit/tests/graph-v3-net.test.ts`
- `examples/copilotkit/tests/graph-v3-postgres.test.ts`
- `examples/copilotkit/tests/graph-v3-runtime.test.ts`
- `examples/copilotkit/tests/graph-v3-storyteller.test.ts`
- `examples/copilotkit/tests/wiki-evolution-lifecycle.test.ts`
- `examples/copilotkit/tests/wiki-evolution-runtime.test.ts`
- `examples/copilotkit/tests/wiki-evolution.test.ts`
- `examples/copilotkit/tests/wiki-graph.test.ts`
- `examples/copilotkit/tests/wiki-hybrid.test.ts`
- `examples/copilotkit/tests/wiki-ingest.test.ts`

---

## 4. 驗收命令與實測結果

所有驗證皆在本地環境搭配 disposable PostgreSQL 16 + pgvector（`127.0.0.1:55432`）執行，未連接任何線上 GCP 資源。

### 4.1 完整 Basic CI Gate（`scripts/test.sh`）
```bash
HERMES_PYTHON=/home/antigravity/.hermes-agui-venv/bin/python \
AGUI_LLM_TEST_ADMIN_URL=postgresql://hermes@127.0.0.1:55432/postgres \
HERMES_AGUI_TEST_DB_SOCKET=/tmp/hermes-pg-socket \
bash scripts/test.sh
```
執行結果（全數通過，exit code `0`）：
1. `python -m scripts.ci.migration_gate`：**PASSED**（歷史 migration `001`–`022` 與 grants checksum 未被竄改，新增 `023_graph_memory_cleanup.sql` 合法）
2. TS ↔ Python `llm_task_contract.json` 一致性檢查：**PASSED**（`taskFingerprint: ecc0b76eceedca71c3b5cbc0b2c17c823e3e5905bc8dede959ea83071205f140`）
3. Fresh PostgreSQL 16 + pgvector Migrations：Host `001`–`009` + Runtime `001`–`023`：**PASSED**
4. Python 測試（`scripts/run_tests.sh tests/hermes_agui tests/scripts/test_cicd_integrity.py -m 'not integration' -j 2`）：**38 files, 162 passed, 0 failed**
5. Frontend + Server Build（`cd examples/copilotkit && npm run build` = `tsc --noEmit && vite build`）：**PASSED（0 TypeScript errors）**
6. Node Vitest Suite（`npm test -- --maxWorkers=1 --testTimeout=15000`）：**50 active files passed, 234 passed, 0 failed**（另有 4 個需外部 cloud/bucket 憑證的測試檔自動 skip）

### 4.2 PostgreSQL LLM Control & Embedding Acceptance
```bash
cd examples/copilotkit && \
HERMES_PYTHON=/home/antigravity/.hermes-agui-venv/bin/python \
AGUI_LLM_TEST_ADMIN_URL=postgresql://hermes@127.0.0.1:55432/postgres \
AGUI_LLM_TEST_HOST_PYTHON=/home/antigravity/.hermes-agui-venv/bin/python \
npm test -- --config vitest.llm-control.config.ts --reporter=dot
```
執行結果：
- `tests/acceptance/llm-control.pg.ts` + `tests/acceptance/openrouter-part2.pg.ts`：**2 files passed (2), 17 passed (17)**（12.42s）

### 4.3 未執行項目與原因
- **Live Vertex AI / OpenRouter / GCS / Cloud Run 線上 Smoke Test**：未執行。本環境未配置生產 GCP 憑證，且本次任務範圍明確限定於程式碼精簡與本地隔離驗證；不得以本地 mock/disposable PG 測試代替線上 smoke。

---

## 5. 待辦與正式部署前置提醒

- **目前狀態**：**未部署**。尚未執行任何 GCP 部署操作，亦未清空任何線上 Graph 資料。
- **後續部署時**：請依 `docs/CODEX_DEPLOYMENT.md` 執行正式順序：
  1. Plan（核對目標 commit 與線上現況）
  2. Prepare（建置新 Image 並於隔離 DB 驗證 reset + migration `023` + release upgrade）
  3. Fence（啟用 maintenance/drain 停止舊 writer 與 Cloud Tasks 派送）
  4. Graph-only Reset（先 `--dry-run` 核對 allowlist，再執行 scoped reset，嚴格保留 `graph_sources`、Bot/Thread、LLM config 與非 Graph 資料）
  5. Migrate + Release（套用 `023_graph_memory_cleanup.sql` 並升級 Active Release 至最新 `taskFingerprint`）
  6. Deploy（移除舊 `graphCompilerVersion` / `retrievalMode` 配置並同步部署 runtime/host/worker/frontend）
  7. Smoke & Open（於隔離 namespace 驗證空 Graph、ingest/retrieve/dreaming dry-run/revoke 後開啟 fence）
  8. Stateful Update（將實際部署版本寫回 `docs/CODEX_DEPLOYMENT.md`）
