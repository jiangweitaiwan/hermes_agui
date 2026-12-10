# Graph Memory Timeout & Embedding Dimension MVP 實作報告

## 範圍與版本

基於 `cf87bbf279025f824318806b4480bdccbb535d3e`，分支 `codex/graph-timeout-dimension-mvp`。僅修改 timeout budget、2048 維範例與必要測試；未新增 checkpoint、模型 role、前端管理介面、migration 或 re-embedding 功能。

## 修改內容

- `graph/evolution.ts` 新增 `graph.evolution.timeoutMs`（整數 1–600000 ms），預設 480000，傳入既有 WikiCompiler。
- Encoder `embed` 增加可選的呼叫 timeout；Legacy OpenAI、OpenAI-compatible、Vertex、ObservedEncoder 與 managed release proxy 均傳遞此 budget。不變更 registry model 或 fingerprint。
- Wiki / Edge update 使用 ingest budget；Wiki search / Edge encode 保留 retrieve budget。維持原有 retries、release pinning、lease、heartbeat、Cloud Tasks 與 publish transaction。
- Runtime、Vertex Registry、Host 及兩端 Managed Approved Registry 範例同步設定為 2048；未修改 Provider / Model Name。小維度測試 fixture 用於其原有合約驗證，保留；新增 2048 / 768 provider response 行為測試。

| 階段 | Timeout |
|---|---|
| Compiler job | 480 秒（可配置） |
| Parser / Matcher / Relations | 120 / 60 / 120 秒 |
| Ingest embedding Provider / 外層 | 30 / 30 秒 |
| Retrieve embedding Provider / 外層 | 500 / 750 ms |
| Query parser / Storyteller | 2 / 1.5 秒 |

Budget 不參與 Embedding Identity / Model Key；既有維度驗證與 Fence 沿用。2048 維使用新 dimension identity，不與舊維度向量混用。沒有固定 pgvector 欄位需遷移。

## 驗證

在 `examples/copilotkit` 執行：

- `npm run build`：通過（TypeScript + Vite；既有 bundle size 提示）。
- 新增 `tests/graph-timeout-dimension.test.ts`：5 項通過，涵蓋 Compiler 預設及自訂、Registry stage budget、Ingest 超過 750 ms、外層 timeout、Retrieve budget、Provider 2048 接受 / 768 拒絕與模型 key 不變。
- 相關 Vitest：`graph-timeout-dimension`、`wiki-evolution*`、`llm-openrouter-embedding`、`llm-embedding-durable`：47 通過、1 跳過。需將 `HERMES_PYTHON` 指向可用 Python；PostgreSQL durable 測試因未提供測試資料庫跳過。
- `git diff --check`：通過。

完整 `npm test` 另行執行，結果見下方補記；Python integration 需要額外的 Python dependencies，不能以本次局部測試推論全部整合皆通過。

## 部署狀態

Repo 配置與驗證已完成；正式環境尚未執行。詳見根目錄 `CODEX_DEPLOYMENT.md`：先查兩張向量表資料數、檢查現存 dimension / model key、更新 Runtime / Host approved registry、驗證並發布新版 Active Release，最後檢查 Cloud Run Worker request timeout 至少 600 秒。既有 Job 維持原 pin，不自動刪除資料或重綁 release。

### 完整測試補記

完整 `npm test`：294 通過、37 跳過、1 失敗（60 個測試檔；48 通過、11 跳過、1 失敗）。唯一失敗為 `llm-vertex-flow.test.ts` 的 Python 整合程序缺少 `ruamel.yaml`，錯誤 `ModuleNotFoundError: No module named 'ruamel'`；未修改依賴或 lockfile。完整測試執行於新增第 5 項 Registry 測試前，最終 5 項新增測試與 47 項相關測試已另外重跑通過。

`python scripts/check` 已嘗試執行，但環境缺少專案指定的 `ruff==0.15.22`（且無可用 uv），檢查啟動即退出，未宣稱通過；TypeScript 與 build 已通過。
