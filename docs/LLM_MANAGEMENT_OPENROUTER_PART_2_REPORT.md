# OpenRouter Part 2 — MVP 實作報告

## 基準與範圍

- 基準：`c71abb1cc5a05765c1a76d545b1c53569c719eca`。
- 分支：`codex/openrouter-part2-mvp`。
- 交付 Credential Cache、OpenRouter Graph Embedding、必要的資料正確性 fence、前端與文件。
- 未部署 GCP，未修改正式環境、刪除資料、重建索引或實作 re-embedding。

## Credential Cache

TypeScript 在現有 credential resolver 加入以完整 Secret Resource 為 key 的 process-local Map，
Python 使用相同 resource key、Lock + Future single-flight。固定 TTL 60 秒，以 monotonic clock 計時，
從成功讀取起算；hit 不延長期限、沒有背景更新或過期 fallback。

TypeScript `CredentialStore.read()` 保持 Fresh，正常 managed execution 透過 `cachedCredential()`；
Python `read_openrouter()` 預設 cache，`fresh=True`／`read_fresh_openrouter()` 可強制 Fresh。
管理端 metadata、Connection Test、Validate、Publish version check 不使用 cache。
Validate 的所有 probe 使用同一次實際讀出的 key，前後 Fresh version 檢查避免錯誤綁定。

Save Key 驗證及 Secret Manager write 成功後，清除本 process 的 resource entry。
失敗不清除有效 entry。Entry／Future identity 防止輪替前啟動的 refresh 在 invalidation 後回填。
其他 instance 於約 60 秒視窗後重新讀取；已開始的 request／run 仍可完成。
Native Client identity 與 transcript 機制未改，TTL 到期而 Secret Version 相同不會強制重建。
不儲存或記錄 key；沒有 ambient key 備援；Vertex／Static 路由未新增 Secret 讀取。

## Embedding 與維度

擴充現有 OpenAIEmbeddingClient，沿用 `/api/v1/embeddings`、credential resolver、timeout／retry。
明確要求 float，驗證 response model、batch 數量、連續且唯一的 index，按 index 還原順序；
拒絕空向量、全零向量、非有限值及錯誤維度。
OpenRouter 若以 400／422 拒絕帶 dimensions 的請求，最多補一次省略該參數的同模型請求，
原生輸出仍必須符合固定維度；不截斷、不補零、無跨模型 fallback。
已查閱官方 contract：
<https://openrouter.ai/docs/api/api-reference/embeddings/submit-an-embedding-request>。

兩種語言的 Registry／Snapshot 驗證開放 approved OpenRouter provider 的手動 embedding model，
維持官方 endpoint、driver、Model ID 格式及 capability 檢查；其他 provider allowlist 不變。
Dimension／version 維持 deployment baseline，前端唯讀。舊 snapshot 可保留較小的 capability 集，
但不能擴大 deployment approval；Draft 補齊部署批准的 provider capabilities。

部署範例的 Graph dimension 是 **768**；測試 fixture 是 3。
執行時依既有 `graph_embedding.dimension`，未連線正式 DB 宣稱量測其設定。
實際 schema 並沒有需修改的 pgvector column：`graph_embeddings.vector` 為 text，
`graph_edge_embeddings.vector` 為 jsonb（V2／V3 共用），model key 含 encoder fingerprint。
本次不修改欄位或索引。兩種持久化位置都納入所有 namespace 的安全檢查。

Managed encoder 及 VectorIndex／EdgeVectorIndex 的 key 在執行時依 server-resolved release 取得，
Runtime、Worker、vectors CLI 不再固定啟動時的 encoder。Ingest／Retrieve 共用 graph_embedding。

## Publish／Rollback 與 Runtime Fence

新增必要 migration `018_embedding_fence.sql`，僅新增函式與 trigger：

- Embedding identity 包含 provider 語意設定、model、dimension、version；排除 keyEnv、capability list、secret 與 request tuning。
- Active pointer UPDATE 的 trigger 同時保護 Publish 與 Rollback。Identity 相同直接沿用原 flow。
- Identity 改變時取得 database-wide exclusive advisory transaction lock；有執行中 Graph 工作則立即拒絕。
- 所有 namespace 的兩個 vector table 必須為空，且沒有 pending／running Graph job。
- Graph job admission／claim／retry／completion 及 vector INSERT／UPDATE 取得同一把 shared lock，並核對 active identity。
- 向量寫入另外核對完整 encoder fingerprint，連非新版應用程式 producer 的不相容寫入也會被拒絕。
- Managed Graph execution 持有 shared transaction lock，先核對 pinned 與 active identity；涵蓋任務執行、檢索準備、Graph HTTP API 與背景向量建立。
- Failed／cancelled 舊任務可以保留，但轉回 pending／running 時必須通過 identity 檢查，不能重新啟動舊模型。

這個 migration 是計畫允許的最小必要隔離措施。單純 COUNT 無法涵蓋並行 admission、
舊 producer 寫入及舊任務重試；未新增 migration framework 或永久 maintenance 狀態。
Raw document／session 不等於已建立向量空間。介面的 Editable／Locked 僅作提示，
後端 activation transaction 才是最終判斷。無法取得安全狀態時顯示 Locked。

## 修改檔案

- `hermes_agui/core/{llm_credentials,llm_registry,managed_llm}.py`。
- `examples/copilotkit/server/llm/{credentials,config,control-contract,control-store,control-api,client,deployment,execution-release,run-pinning,openrouter-validation}.ts`。
- `examples/copilotkit/server/llm/providers/openai-compatible.ts`。
- `examples/copilotkit/server/graph/{compiler,embedding,edge-embedding,evolution,ingest-cli}.ts`、`server/index.ts`。
- `examples/copilotkit/server/storage/migrations/018_embedding_fence.sql`。
- `examples/copilotkit/frontend/LLMManagement.tsx`。
- TypeScript cache／embedding／OpenRouter tests、PostgreSQL acceptance、browser tests、`vitest.llm-control.config.ts`。
- Python cache tests 與既有 OpenRouter Fresh-read test。
- `deploy/gcp/README.md`、Runtime／Host managed examples、本報告。
- 基準未有 `CODEX_DEPLOYMENT.md`，未新增第二份部署文件。

## 驗證

以下皆在本次 checkout 執行；外部服務未以 production credential 呼叫。

| 項目 | 結果 |
|---|---|
| TypeScript 11 個相關測試檔 | 71 passed、4 skipped（真實 Vertex／外部 DB gate）；10 files passed、1 skipped |
| Python managed LLM、cache、registry、instruction、OpenRouter | 合計 17 tests passed；canonical `scripts/run_tests.sh` |
| Playwright OpenRouter／Embedding UI | 3 passed，headless Chromium；API route fixtures |
| PostgreSQL 17.12 Part 2 acceptance | 1 passed，真正 disposable PostgreSQL；包含多個並行與狀態案例 |
| 修改 Python 檔案 Ruff | passed（0.15.22） |
| TypeScript typecheck／Vite build | passed；最終 `tsc --noEmit` 亦 passed |
| 全專案 `scripts/check --base c71abb1…` | 17 checks 中 16 passed；既有 no-tmp 規則失敗（如下） |
| `git diff --check` | passed |

PostgreSQL acceptance 使用正式 migration runner 套用 001–018；真實資料庫驗證
pending／running job 阻擋、raw source 可保留、執行中 retrieval 阻擋、empty publish、
舊 release 執行／舊 job retry 拒絕、並行 ingest vector write 阻擋切換、
wiki 與 edge 非空各自阻擋 rollback、empty rollback、舊 fingerprint 寫入拒絕。
只有 Secret Manager 與外部 capability probe 被 stub；不能將此描述為真實 OpenRouter／GCP 驗收。

既有 `tests/acceptance/llm-control.pg.ts` 另有一次執行失敗：beforeAll 的初始化子程序失敗，
16 cases 未執行。該 fixture 在 empty DB 呼叫預設要求 existing control 的 `openControl(policy,llm)`；
本次未擴大範圍修正其初始化流程。Part 2 acceptance 自行明確 bootstrap disposable DB。
這個套件不列為通過。

全專案 lint 唯一未通過項為未修改檔案的 6 個 `/tmp` literal：`host-config.yaml`，
以及 `artifacts/graph-memory-v2-part-1/verification/{baseline-no-tmp,check}.txt`。
沒有擴大修正歷史設定／驗證紀錄；其餘 16 checks 通過，code health 為 0 blocking／0 advisory。

主要重現指令（在 `examples/copilotkit` 執行 TS 指令）：

```sh
npm test -- tests/llm-credential-cache.test.ts tests/llm-openrouter-embedding.test.ts tests/llm-openrouter.test.ts
AGUI_LLM_TEST_ADMIN_URL=postgresql://USER@HOST/DISPOSABLE_ADMIN_DB npx vitest run --config vitest.llm-control.config.ts tests/acceptance/openrouter-part2.pg.ts
PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/path/to/chromium npx playwright test --config playwright.openrouter.config.ts
npm run build
```

Python 在 repo root 以備妥的 test interpreter 執行 `scripts/run_tests.sh`，
選擇 `tests/hermes_agui/test_{llm_credential_cache,managed_llm,llm_registry,managed_instruction,openrouter_managed}.py`。

## 尚待驗證與部署

- 真實 GCP Secret Manager IAM、API Key rotation 的多 instance TTL、真實 OpenRouter 模型與 768 維 probe。
- 真實 GCS／Cloud Tasks／正式 consumer rollout；Vertex 外部模型 gate 未執行。
- 未執行完整 repo 所有測試，既有控制面 PostgreSQL suite 尚有上述初始化阻擋。

首次部署先沿用現有 maintenance／drain 流程，套用 018，更新所有 Runtime／Worker／Host
與 Graph CLI consumer，確認全部相容後才啟用 OpenRouter Embedding。
不新增 Secret、Service Account、IAM role、queue、Redis 或 Cloud Run service。
不 bootstrap／reset DB、不清除任何正式 Release／Session／Document／Graph 資料。
後續符合安全條件的 key 或模型更新不需要重啟 Cloud Run。
