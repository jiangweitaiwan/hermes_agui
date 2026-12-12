> Current operating guide: [docs/CODEX_DEPLOYMENT.md](docs/CODEX_DEPLOYMENT.md).
> The Graph Ingest Simplification service was deployed and smoke-tested through Codex on
> 2026-12-12; see [Phase 3 evidence](docs/deployments/2026-12-12-phase3.json).
> Final cleanup deployment: [implementation report](docs/CICD_SIMPLIFICATION_REPORT.md).
> The version notes below retain their original implementation-time status.

# Timeout / Embedding Dimension MVP 部署

本次以 `fa65b6ed70e292dc313ac9db88a03619e31c4109` 為基準。本基準未包含既有的 `CODEX_DEPLOYMENT.md`，因此新增本次操作補充；服務名稱、專案、Image 與密鑰綁定仍使用現有部署設定及 `deploy/gcp/README.md`，不建立新服務。

## 部署前必要確認

1. 由部署操作者確認目標資料庫、Runtime、Worker 與 Frontend。備份資料庫與目前 Runtime Config／Release ID。
2. 使用既有 maintenance fence 關閉新工作與 Graph jobs admission，暫停 Cloud Tasks delivery，停止舊 Runtime／Worker 的 Graph Ingest／Retrieve 流量，等待進行中工作結束。關閉 admission 本身不會停止既有 Retrieval 或 Worker，不能略過流量隔離。
3. 查詢 `hermes_agui_runtime.graph_embeddings`、`graph_edge_embeddings` 筆數，以及 `graph_jobs` 的 pending/running 狀態。兩張向量表必須為空，jobs 必須排空；存在需保留的舊向量時停止，禁止刪除或轉型。
4. 檢查 Active Release 的 `graph_embedding` provider/model/dimension/version、Draft 是否存在未發布變更，並確認所用模型實際回傳 2048 個有限數值。Vertex Gemini Embedding 使用 `outputDimensionality: 2048`；OpenAI compatible 使用 `dimensions: 2048`。OpenRouter 原生不支援 dimensions 時保留原有重試行為，回傳維度仍必須通過檢查。沒有實際成功回應不得宣告模型驗收完成。
5. 資料庫需提供 pgvector extension，Migration 身分需具備建立 extension 與變更資料表權限；既有 extension 應位於 public schema。測試／staging PostgreSQL Image 已改用固定 digest 的 pgvector PostgreSQL 17 Image。

## 配置

Runtime 與 Worker 使用同一份版本化 `runtime.json`：

```json
{"graph":{"evolution":{"timeoutMs":480000},"embeddingBudget":{"ingestDeadlineMs":30000,"retrieveDeadlineMs":750}}}
```

沿用 evolution 的其他必要設定。舊配置缺少新欄位時自動套用上述預設；新值必須為正整數。Compiler 最大 1800000 ms、Ingest Embedding 最大 120000 ms、Retrieve Embedding 最大 30000 ms。

LLM Registry 與 `llmControl.approved` 的 `graph_embedding.dimension` 同步設定為 2048；建議各 Role Timeout：parser 120000、matcher 60000、relations 120000、query 2000、story 1500、embedding 30000 ms。不要只修改啟動 JSON 而忽略 Active Release。

單獨 Graph Ingest CLI 的既有配置檔新增同源欄位：`timeoutMs` 對應 `graph.evolution.timeoutMs`，`embeddingBudget` 對應 `graph.embeddingBudget`。其預設亦相同；部署產生 CLI 配置時須從同版 Runtime Config 複製值。

## 執行順序

以下 Node 命令均在 `examples/copilotkit` 執行，沿用既有 Secret 綁定，不將連線密碼寫入命令或輸出。

1. 完成上述隔離、空資料與模型輸出確認後，建置 `npm run build` 及現有部署 Image。
2. 以 schema owner 綁定執行既有 `node --import tsx server/storage/migrate-cli.ts`。新增 `019_graph_vector_2048.sql`，舊 Migration 不改寫。失敗時停止部署，不手動刪資料來通過檢查。
3. 更新版本化 Runtime Config 與部署 allowlist，保持 Runtime／Worker 一致。
4. 已存在舊 Active Release 時，以既有 LLM admin 綁定執行：

   ```sh
   node --import tsx server/llm/control-cli.ts init-2048 "$RUNTIME_CONFIG"
   node --import tsx server/llm/control-cli.ts init-2048 "$RUNTIME_CONFIG" --apply
   ```

   無 `--apply` 僅檢查候選配置，不會執行資料庫前置檢查。套用要求兩個 fence 均關閉 admission、向量表為空、無 pending/running jobs、Draft 與 Active 相同；不符合就停止。命令保留既有 Prompt 與其他模型選擇，同步目標 Embedding 身分與 Graph Timeout，使用既有 Release、Draft、Audit 與 Embedding Lock 發布一次性配置，不修改歷史 Release。新部署則沿用既有 bootstrap 命令初始化 2048 配置。
5. 部署新版 Runtime、Worker 與 Frontend。確認 Active Release、Embedding Identity、Provider 輸出與兩張 PostgreSQL `vector(2048)` 欄位一致。不得回滾到舊維度 Release；如需復原，保持隔離並以備份進行受控還原。
6. 確認 Cloud Tasks `deadlineSeconds` 與 Cloud Run Worker Request Timeout 足以涵蓋 Compiler 480 秒，加上資料庫、兩個 Embedding 索引批次與 Job 狀態更新。Cloud Tasks 既有預設為 600 秒；Worker 及其他上游建議至少 900 秒，需依實際維度與批次量驗證。自訂更長 Compiler budget 時應同步提高上游限制（Cloud Tasks 上限 1800 秒），不可只改 Compiler。
7. 比對 `GET /api/admin/llm/tasks` 的 `pipelineBudgets` 與 Worker 所載入的配置版本。前端僅代表提供該 API 的 Runtime，不能證明其他 Worker 的即時配置。
8. 恢復流量與既有 admission／delivery，執行一次 Document Ingest、Session Ingest 及 Retrieve smoke。檢查 Job 不是 timeout 卻標 completed，向量長度／身分一致，未出現 dimension mismatch。

## 最終資料庫語意

兩張向量表的欄位為 `vector(2048)`，edge 的 dimension metadata 強制為 2048。原本沒有 ANN 索引，因此不需刪除歷史 ANN 定義；新 Migration 也不建立 HNSW／IVFFlat（標準 vector ANN 上限 2000 維）。保留一般索引與既有應用層 Exact cosine／排序、來源有效性與 ACL 檢查，沒有改用 ANN 或 SQL 排名。

Runtime Config 變更須重新啟動／部署載入，不支援 hot reload。後續純 Timeout 調整使用既有 Draft → Validate → Publish；不改向量身分，不需解除 Embedding Lock。新工作使用新 Release，既有執行保留原 pin。

## Graph Memory Ingest Reliability & Inspector MVP (runtime migration 020)

This change is code-only; no production migration or deployment was performed. It requires
`001`–`019` followed by the additive `020_graph_ingest_reliability.sql`. Migration 020 adds
stage artifacts, durable stage call budgets, `needs_review`, a publication completion record,
and independent embedding status. It does not change graph identities or the existing
2048-dimensional vector tables.

For a future rollout:

1. Use the existing maintenance/fence procedure to pause delivery and drain workers, including
   in-flight publication and embedding writes. Take the usual database backup.
2. Run the existing runtime migration CLI as schema owner, then reapply
   `deploy/gcp/database-grants.sql` and the existing LLM control grants. The runtime needs
   SELECT/INSERT/UPDATE on both new ingest tables. `PostgresDocumentIngestor.ready()` now
   requires migration 020 and fails startup if it is absent.
3. Roll out Runtime, Worker and Frontend together before reopening delivery. Keep the existing
   Cloud Tasks reconciliation; it now also recovers incomplete Wiki embedding work.
4. In LLM Management, Save Draft → Validate → Publish the desired task configuration. Suggested
   output budgets are Parser 32768, Matcher 8192, Abstractor 16384, Query 4096, Story 8192.
   Existing published releases and defaults are not rewritten. The configuration ceiling is
   65536, subject to provider/model support.
5. Open Graph Memory → Ingest Jobs and run four smoke scenarios with a mock/safe test source:
   ambiguous evidence retains Raw Output/Issues with zero automatic retry; token exhaustion
   retains finish reason/usage; Matcher failure resumes without another Parser call; embedding
   failure retries only missing fingerprints without recompilation or republication.
6. Reopen worker delivery using the existing maintenance procedure.

Reasoning is optional. OpenRouter maps effort or a custom budget to `reasoning` with
`exclude:true`; parameter support is required. Vertex Gemini 2.5 uses a custom thinking token
budget, or disabled thinking where supported. Other mappings, Vertex effort levels, and native
Agent reasoning overrides are rejected explicitly. Custom reasoning budgets must be smaller
than output budgets. Provider rejection is terminal and never silently clamped. Reasoning
traces and credentials are not stored in artifacts.

Resume retains the job's persisted release. Explicit Regenerate selects the current Active
Release for managed jobs under a private inspection lease; migration 020 narrowly permits that
pin change only for an unpublished terminal job with a valid lease and the active release.
Embedding identity fences still apply. Old attempt artifacts retain their original release.
Review jobs, including interrupted inspection operations, cannot be automatically claimed.
Concurrent actions, changed source versions, published jobs and revoked sources are rejected.

Publication and its completion record commit with Graph/Wiki writes. A completed job is never
ordinarily resumed through the compiler. Retry Embedding uses a separate lease and a bounded
25-second pass; large jobs continue through later reconciliation passes, using the existing
32-object batches. Completion checks include model/dimension and content fingerprints.

Artifact maintenance is explicit and repeatable, without a new service or scheduler:

```bash
# From examples/copilotkit, using the existing runtime database connection.
GRAPH_INGEST_ARTIFACT_RETENTION_DAYS=30 node --import tsx scripts/prune-ingest-artifacts.ts
```

The script prunes expired completed-job raw output and non-checkpoint terminal failures. It
retains active/review candidates, accepted failed-job checkpoints, publication records and
call counters. It does not delete vectors. Run it with the existing maintenance credentials;
artifacts are sensitive source data, not general logs.

Jobs created before Inspector show “Stage details unavailable. This job was created before
Ingest Inspector was enabled.” No historical LLM calls are fabricated. Drain older workers
before enabling review operations; an older UI does not understand `needs_review`. Prefer a
forward fix after migration 020 instead of dropping tables, pins or review data during rollback.

## Graph Memory Ingest Simplification MVP（2026-12-12）

本次只完成程式與回歸驗證，未部署 production、未清除資料。部署新版
Runtime/API、Graph Worker、Frontend 與 Python Host（依現有服務映像發布流程）。
Host 映像重建會由既有 contract build stage 打包目前與上一版明確契約 fingerprint，
以便舊 release 與新 Parser prompt release 均能載入；不新增部署服務或配置權限。沿用已部署的 migration 020，沒有新增 migration，也不需更動
embedding 維度、token budgets、retry、Cloud Tasks 或基礎設施。

本節更新前一節 smoke 的政策預期：重複 quote 與非逐字 identity/alias 不再
觸發 needs_review，Matcher 改為 deterministic，assistant_unverified 可發布並保留標記。
既有 Matcher 模型/registry/已發布設定暫留，前端標示 Inactive / Deprecated，
不用刪除設定或新增 provider。Matcher 舊為條件式呼叫，不代表每筆固定省一次 LLM。

部署後使用隔離測試 namespace 執行以下 smoke：

1. Document 輸入計畫書的 Alice / FeatureHub / Redis 範例，保留兩個相同
   `FeatureHub 使用 Redis。`。確認 Parser accepted、重複 quote 定位第一個有效位置，
   identity 可為 `FeatureHub maintainer Alice`，Redis 可無 identity。
2. Inspector 確認既有 stage 邊界、Raw Output、Normalized JSON、Issues、Token Usage
   仍可讀。subject_matcher 顯示 matched/create 與 0 LLM calls，沒有 provider attempt/token。
   活躍生成僅 Parser/Relations，Publish 及 Embedding accepted。
3. Session 使用只出現在 Assistant 回覆的測試知識，確認 Publish/Embedding 完成，
   Edge/Evidence 仍為 assistant_unverified；確認其他 Bot/namespace 看不到原始證據。
4. 讀取舊 Published Config，確認可啟動與新 ingest，不呼叫 Matcher provider。
   舊設定/prompt 不回寫；如需新 Parser prompt，沿用既有 Draft → Validate → Publish，
   同步既有 Host code-contract 配置產生流程。舊 release 的 prompt 保持原 pin。
5. 找一筆有完整 Raw Output 的舊 parser needs_review，選原 artifact → Revalidate Evidence
   （可不指定重複 quote correction）。確認舊 artifact 保留、新 accepted artifact 的
   Validator 為 2，worker 繼續完成。Raw 缺失/無效時重新執行 Parser；無效 correction、
   source 變更、lease 衝突仍拒絕。不直接修改 job verdict 或 Raw JSON。
6. 模擬 Relations/provider 或 publication 失敗，使用既有 Resume；確認相容 checkpoint
   重用，舊 Validator 1 / Matcher 舊演算法 checkpoint 不重用，其下游同步失效。
   completed job 不重新 publish；Embedding 故障使用 Retry Embedding，只補缺失向量。

無歷史 Graph 批次重跑或 migration。詳細測試與限制見
`docs/GRAPH_MEMORY_INGEST_SIMPLIFICATION_MVP_REPORT.md`。