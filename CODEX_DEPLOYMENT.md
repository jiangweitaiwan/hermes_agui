# Graph Memory Timeout / Dimension MVP 部署

本次基於 `cf87bbf279025f824318806b4480bdccbb535d3e`。不會自動發布正式環境或刪除向量。

1. 部署前查詢正式 PostgreSQL：
   ```sql
   SELECT COUNT(*) FROM hermes_agui_runtime.graph_edge_embeddings;
   SELECT COUNT(*) FROM hermes_agui_runtime.graph_embeddings;
   ```
   兩表皆空即可切換；若有資料，先檢查 dimension / model key，人工決定清理或補建，禁止自動刪除。不需 schema migration，既有 TEXT / JSONB 可容納 2048 維。
2. 保留正式環境現有 Provider、Model、Credential 與版本。將 Runtime Config 的 `graph.evolution.timeoutMs` 設為 `480000`。省略欄位亦預設為 480 秒。
3. 同步 Runtime / Host 的 LLM Registry 及 Managed Approved Registry：`graph_parser.timeoutMs=120000`、`graph_matcher.timeoutMs=60000`、`graph_relations.timeoutMs=120000`、`graph_embedding.dimension=2048`。Embedding Registry timeout 保留 500；Query / Story 保留 2000 / 1500。
4. 透過現有 LLM Management 驗證並發布新版 Active LLM Release；不能只改 runtime 的 llm 區塊而略過 approved policy / active release。先更新核准配置，再驗證候選、發布；不要直接修改舊 release 或既有 job 的 release pin。新 job 使用新版 release；既有 job 沿用原 pin。
5. 部署包含本次變更的 Runtime / Worker / Host image 與配置。Repo 範例使用 Vertex，僅供結構參考；正式環境若使用 OpenRouter，保留現有名稱與憑證。
6. 查驗 Worker Request Timeout：
   ```sh
   gcloud run services describe "$WORKER_SERVICE" --project "$PROJECT_ID" --region "$REGION" --format='value(spec.template.spec.timeoutSeconds)'
   ```
   若低於 600 秒，使用 `gcloud run services update "$WORKER_SERVICE" --project "$PROJECT_ID" --region "$REGION" --timeout=600s` 調整。Worker lease 30 秒、heartbeat 5 秒、Cloud Tasks deadline 600 秒、最大執行次數 3 與 Provider retries 不變。
7. 以一筆測試文件確認抽取完成、2048 維索引與 Retrieve 正常，觀察既有 embedding / job logs。Embedding Identity / Fence 會因 dimension 形成新 identity；不提供轉維或自動 re-embedding。

Ingest 每次 embedding 呼叫的 Provider 與外層 budget 均為 30 秒；Retrieve 為 500 / 750 ms。Budget 不參與模型識別。

本次工作未連線正式資料庫、未查驗線上 Cloud Run 設定、未發布 Active Release；部署時須完成上述檢查。
