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
