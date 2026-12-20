# Self-hosted Embedding — MVP 實作計畫書

- 專案：[`jiangweitaiwan/hermes_agui`](https://github.com/jiangweitaiwan/hermes_agui)
- 目標分支：`main`（執行前重新確認 HEAD）
- 盤點基準：`0f3e7814dc0c8cf3235776b619fb37508465d711`
- 日期：2026-12-21
- 執行對象：Coding Agent / Codex
- 決策狀態：方案 C 已定案；本文為實作與部署計畫，不代表已實作或部署。

## 1. 目標與範圍

將 Graph Memory 的文字 Embedding 從外部模型 API 移至自有 GCP Cloud Run Service，以現有 `Encoder` 介面、Model Registry、LLM Management 與 Release 機制為基礎，新增 Self-hosted Provider。

### 1.1 已定案的 MVP

| 項目 | 規格 |
|---|---|
| 架構 | 獨立 Cloud Run Service（方案 C） |
| Service | `hermes-embedding` |
| 推論框架 | Hugging Face Text Embeddings Inference（TEI），CPU image |
| 模型 | `BAAI/bge-m3`，Dense Embedding |
| 輸出 | 1024 維有限數值向量，L2 normalized |
| Model Role | 現有 `graph_embedding` |
| Client | 新增 `SelfHostedEmbeddingClient`，實作 `Encoder` |
| Provider Driver | `self-hosted`，僅支援 embedding |
| 模型權重 | Build 時封裝至 image，執行時不下載 |
| 呼叫者 | `hermes-runtime`、`hermes-worker` 及必要的受控驗證／維運 Job |
| 身分驗證 | Cloud Run IAM、ADC 取得 Google ID Token；不使用外部模型 API Key |
| 區域 | `asia-east1`（與現況部署區域對齊，部署前確認） |
| 資源初值 | 4 vCPU、8 GiB、min=1、max=2、concurrency=4、startup CPU boost |
| Billing | Request-based，暖機閒置仍計費 |
| 前端 | 既有 LLM Management，保留 Draft / Validate / Publish 流程 |
| 遷移 | 2048 → 1024；不得混用不同模型向量；MVP 自動切換僅限經驗證的空向量空間 |

CPU、記憶體、並行與延遲設定均是起始值，須經測試調校；不是已量測的服務容量。方案 C 決策包含不自動 scale to zero 的初始配置，不保證任意時間皆無冷啟動。

### 1.2 Non-goals

- 不重寫 Parser、Abstractor、Event Expander、Dreaming Verifier/Rewriter、Storyteller、Context Assembler、Runtime Tool / Agentic Retrieval。
- 不改變 Graph Memory Namespace、ACL、Source Evidence、Canonical Wiki Knowledge 或事件語意。
- 不改用混合檢索、稀疏向量、ColBERT、Reranker 或多模型動態路由。
- 不新增 GPU、Sidecar、模型管理平台、專屬排程器或新 CI/CD framework。
- 不將 Hermes Host 變成模型伺服器；不變更 Agent 主模型與其他生成 Task 的供應商。
- 不引入靜默回退至 Vertex/OpenRouter Embedding；保留原 Provider 程式作為可控選項，不等於可混用向量。
- 不清空 Graph、Session、Document、Wiki 或 Event 來解除發布限制；不改寫既有資料庫 migration checksum。

## 2. 目標架構與責任邊界

```mermaid
flowchart TD
  R["hermes-runtime / Retrieve / graph_memory_search"]
  W["hermes-worker / Ingest / Dreaming"]
  L["Active Release / graph_embedding"]
  A["Encoder interface / embeddingClient"]
  S["SelfHostedEmbeddingClient"]
  E["hermes-embedding / IAM-protected Cloud Run"]
  M["TEI CPU / local BGE-M3 weights"]
  DB["PostgreSQL / event + wiki identity vectors"]
  R --> A
  W --> A
  L --> A
  A --> S
  S -->|ID token / POST embed| E
  E --> M
  R --> DB
  W --> DB
```

Runtime / Worker 擁有檢索語意、資料庫、job、namespace、索引與錯誤處理；TEI 僅接收文字批次並回傳向量。TEI 不直接讀取 PostgreSQL、不保存 session、bot 或 graph 資料、不需要 GCP 模型供應商 API Key。

Ingest Event indexing、Retrieve Query Narrative、Dreaming Wiki Identity indexing 全部使用相同模型 identity。不同 Namespace 可共用推論服務，但不得據此放寬資料庫隔離或來源權限。

## 3. 實作前盤點與契約

以下路徑以盤點基準為參考；Coding Agent 先比對 main 最新版本，若檔案搬移則以現有程式為準，不復活已淘汰管線。

| 範圍 | 參考位置 |
|---|---|
| Encoder / bounded deadline | `examples/copilotkit/server/graph/embedding.ts` |
| Client Factory | `examples/copilotkit/server/llm/client.ts` |
| Provider schema / validation | `examples/copilotkit/server/llm/config.ts`、`control-contract.ts` |
| Managed Release / credentials / transport | `server/llm/control-store.ts`、`execution-release.ts`、`managed-transport.ts`、`credentials.ts`（相對於 examples/copilotkit） |
| capability validation | `server/llm/openrouter-validation.ts`、`control-api.ts` |
| Event / Identity index | `server/graph/event-embedding.ts`、`wiki-identity-embedding.ts` |
| Pipeline binding | `server/graph/provider.ts`、`evolution.ts`、`event-expander.ts`、`ingest-cli.ts` |
| Python Registry / release verification | `hermes_agui/core/llm_registry.py`、`hermes_agui/core/managed_llm.py` |
| vector schema / fences | `server/storage/migrations/019_graph_vector_2048.sql`、`023_graph_memory_cleanup.sql`、`server/llm/empty-dimension-init.ts`、`embedding-migration.ts` |
| frontend | `examples/copilotkit/frontend/LLMManagement.tsx`、`LLMEmbedding.tsx` |
| deployment | `docs/CODEX_DEPLOYMENT.md`、現有 deploy/gcp 配置與驗證腳本 |

已確認的約束（需實作處理而非繞過）：

1. TypeScript Factory 目前僅允許 `graph_embedding`；保留此限制。
2. TS / Python 同時驗證 Provider discriminated union、capability、registry canonical fingerprint 與 Release Snapshot。即使 Python 不執行 Embedding，也必須能驗證新 Provider 與新 baseline。
3. TS control policy 與 Python Managed policy 均把 embedding dimension/version 視為唯讀。
4. `initializeEmpty2048()` 只接受 2048，要求部署／job fence 關閉並取得 embedding lock；不可直接拿來改 1024。
5. 023 migration 定義 `embedding_switch_status()`，有任一向量或 pending/running/needs_review Graph job 時阻止切換。另須盤點 Dreaming job、Runtime execution、Worker lease、release pin 和所有向量 writer。
6. 現有 embedding migration planner 明確阻止一般線上 activation；不要假造已具備完整非空資料遷移能力。

## 4. Part 1 — TEI Model Server

### 4.1 Build artifacts

建議新增 `deploy/embedding/Dockerfile` 與小型 model manifest（實際位置依 repo 既有慣例）。不需要寫第二個 Python Web Server。

- 選定並鎖定 TEI 官方 CPU image 的 tag + digest；不得使用浮動 latest。
- 在可下載模型的 Build 階段從官方 BGE-M3 repo 取得固定 commit revision；記錄 license、必要 tokenizer/config/safetensors 檔案及 digest。
- 最終 image 只包含必要權重與 TEI executable、runtime libraries；模型目錄例如 `/models/bge-m3`。
- 以 TEI `--model-id /models/bge-m3`、`--port 8080` 啟動（以選定 image CLI / entrypoint 驗證）；不可把執行時遠端 repo ID 當模型目錄。
- Dense 模式、Pooling 與 Normalization 必須符合 BGE-M3 原始模型定義。驗證 TEI 所選版本的預設 CLS pooling、normalize 與 truncation policy；不要依賴未知預設值。不要啟用 sparse/ColBERT。
- TEI 僅開放 Cloud Run ingress port；建置憑證不進 image，runtime 無需 Hugging Face token。
- 本地確認 TEI 版本支援 CPU 與模型架構、實際輸出 1024 維及 /health 行為，並做無外網啟動測試。不允許運行時下載模型或把缺少模型的錯誤隱藏為遠端 fallback。

### 4.2 HTTP contract（TEI native API）

以固定 TEI 版本 OpenAPI / 实際測試結果為準，MVP 只使用 /embed：

```http
POST /embed
Content-Type: application/json
Authorization: Bearer <GOOGLE_ID_TOKEN>
```

```json
{
  "inputs": ["FeatureHub cache incident", "Bob rolled back the service"],
  "normalize": true,
  "truncate": false
}
```

回傳 JSON `number[][]`，每個輸入對應一個 1024 維向量、維持順序。若所鎖 TEI 版本的欄位契約不同，採用同等明確且經測試的設定，不默默截斷或傳送不受支援欄位。模型 token 上限依 manifest 固定（BGE-M3 最大 8192 tokens），現有 32 texts / 16 KiB per text 上限保留，再補 token/batch 上限；輸入過長明確失敗或由既有上層分批，不修改 source 內容。

### 4.3 Cloud Run deployment

使用現有 GCP project 與 Artifact Registry，部署時保留原本 Runtime/Worker/Host。示意命令（由 Codex 依當下部署 state 解析實際 project、region、image 與 service account）：

```bash
gcloud run deploy hermes-embedding \
  --project "$PROJECT" --region asia-east1 \
  --image "$PINNED_IMAGE_DIGEST" \
  --service-account "$EMBEDDING_SA" \
  --port 8080 --cpu 4 --memory 8Gi \
  --min 1 --max 2 --concurrency 4 \
  --cpu-boost --cpu-throttling \
  --no-allow-unauthenticated
```

- 用實際 CLI/API 支援的 service-level scaling flag；不混用 service/revision min。發佈前確認資源配額與 request-based billing。配置僅是初始值。
- 以 HTTP startup probe 檢查經驗證的 TEI readiness endpoint（候選 `/health`），確保模型已載入才接流量；依冷啟動實測設定合法 probe budget。不只驗 TCP port。
- Cloud Run IAM 私有服務：撤除 allUsers / allAuthenticatedUsers invocation；只授權實際 Runtime、Worker、必要部署 smoke / migration SA 的 `roles/run.invoker`，限定在 hermes-embedding service。Dedicated TEI SA 不需要 Cloud SQL、Secret Manager 權限。
- IAM 私有不等於網路 ingress 隔離。MVP 可使用 IAM-protected run.app endpoint；若要限制 internal ingress，先確認 Runtime/Worker 的 VPC routing 能正確到達，勿僅設定 internal 造成 403/404。
- Replica 不必保留本地可寫 state；可由同一 image digest 重建。禁止把向量或原始文字記錄到服務 logs。
- 部署前置 smoke：從具 invoker 的 SA 呼叫成功、未授權 caller 被拒絕、1024 維/順序/normalize 正確，模型 revision 與 image digest 可追溯。

### 4.4 Cold start / batching

- min=1、startup boost 與預封裝權重是 MVP 預設；新 revision、scale-out 或平台重啟仍會有 cold start。
- 不用 ping/Cloud Scheduler 製造虛假暖機；以 Cloud Run min instance 管理生命週期。
- 保持 TEI 原生 batching，限制輸入批次、最大 token budget、concurrent requests；若 CPU contention 出現，先降低 Worker batch/parallelism 或調整 service concurrency，再評估第二個常駐 instance。不要先建立優先排程系統。
- 注意 min=1 不能保證所有流量低延遲，且會產生 idle 成本；保存實測與預估成本於 deployment report。

## 5. Part 2 — Self-hosted Client / Registry

### 5.1 Provider manifest（概念契約）

```json
{
  "id": "self-hosted",
  "driver": "self-hosted",
  "baseUrl": "https://<approved-hermes-embedding-service>",
  "audience": "https://<approved-hermes-embedding-service>",
  "capabilities": ["embedding"],
  "modelRevision": "<pinned-revision>",
  "inferenceRevision": "<immutable-model-service-release>"
}
```

```json
{
  "alias": "graph_embedding",
  "provider": "self-hosted",
  "model": "BAAI/bge-m3",
  "dimension": 1024,
  "version": "<model-space-version>"
}
```

Snippet 為新增欄位與意圖示意，不是完整既有 Registry schema。合併現有 ModelConfig 必填 timeout/retries 等；不新增不必要欄位。可將 immutable artifact manifest 指紋作為 version，模型與 inference identity 必須有真實來源。

- Deployment-owned allowlist 固定 baseUrl/audience、模型與模型 revision；UI 不讓使用者輸入任意 URL / audience。防止 SSRF 或向其他服務傳送 ID token；不要使用 API Key 欄位。
- Driver 只允許 graph_embedding，不允許 chat/structured_output、generation fallback。保留 Vertex/OpenAI-compatible 邏輯。
- TS/Python 同步新增 schema、驗證、canonical serialized fingerprint fixture。Host 的 native agent route 必須拒絕 embedding-only provider。
- Managed Client 仍透過 `executionRelease()` 取得每次執行 pin 的 Release Snapshot，不在 embed() 時改讀最新 draft 或其他 release。

### 5.2 Client

檔案建議 `server/llm/providers/self-hosted.ts`。

```typescript
class SelfHostedEmbeddingClient implements Encoder {
  // model, dimension, version, fingerprint, timeoutMs
  async embed(texts: string[], signal: AbortSignal): Promise<number[][]> {
    // 1. Validate batch/input.
    // 2. Obtain Google ID token for approved audience via ADC.
    // 3. POST /embed using bounded transport and effective deadline.
    // 4. Validate HTTP status, size, JSON, count, order/shape, 1024-d vector.
    // 5. Return vectors or classified failure.
  }
}
```

- 延用 `embeddingClient()` 的 managed pin 規則、`ObservedEncoder`、`boundedEmbedding`、`assertVector`、現有 HTTP response size limit、AbortSignal 與 retry budget。
- token 取得使用 ADC / Google Auth Library ID Token client（可注入 mock transport）並快取 client/token 至適當 expiry；不得用 access token 或 service-account key file 代替。在呼叫前檢查 deadline，禁止 redirects。
- 驗證 2xx、JSON number[][]、batch count、每一向量 dimension=1024、finite、nonzero、L2 norm 在明確容許誤差內。不自動補零、改維度、重排或使用 fake vectors。TEI response 無 model ID 時，依已核准不可變 serving artifact + endpoint identity 控制，不假設 response 提供該欄位。
- 只對原既有可重試的暫態錯誤（例如 429/503）在同一 deadline 內 bounded retry；401/403/config mismatch/invalid vector 不重試成無限循環。無可用向量時沿用既有 retrieve 降級和 ingest retry/inspector 機制。
- Fingerprint 包含 driver、provider identity、endpoint/audience、model、pinned model revision、推論/模型空間 version、dimension、pooling、normalize、truncation 與 encoding preprocessing contract。不得把 token、timeout、易變 instance ID、request id 當模型空間 fingerprint。
- TEI 單一固定模型。任何可能改變向量語意的 image/model 更新都必須建立新 serving identity、驗證向量空間切換；不得讓同一 active endpoint 悄悄換成不同模型。MVP 可以在 maintenance fence 下切換；新模型可用 IAM-protected 獨立驗證 endpoint/revision，嚴禁不同空間的 revision 同時接 Active Release 流量。

### 5.3 Deadline 與故障行為

保留 Pipeline Budgets 獨立管理（provider timeout 與 ingest/retrieve outer deadline 取較小值）。以測試量出的 p95 延遲作為是否調整上層 budget 的依據，而非將 deadline 一律設得很長。模型服務 Cloud Run request timeout 應有上限且與 client/outer deadline 一致考量；client abort 不保證 server CPU 推論立即取消。記錄 ad hoc 測試、失敗分類、必要待調值。

## 6. Part 3 — LLM Management / Capability Validation

- 新增 Self-hosted provider 設定展示，Endpoint、Audience、Model Revision、Dimension 皆 deployment-owned / read-only。保留 Model Role `graph_embedding`、provider 與既有 Task 編輯流程。
- Provider 卡片對 self-hosted 顯示 IAM（無 API key）；不要錯誤要求 Save API Key。
- 用既有 Candidate Validation/Publish seam 整合 self-hosted capability probe（兩段固定 synthetic 文字、1024 維、norm、順序、可達性／權限）；可測候選 draft 而不污染 Active Release 或向量 DB。Probe 不建立 Graph 記憶。
- Save Draft 不等於已生效；Validate 成功後仍要依既有 embedding identity protection 和 release publish gate。UI 顯示 validation result / actionable error，空間遷移未完成時必須阻止不相容 Publish。
- 不要重寫既有 prompt/task roles；不新增 generalized embedding role。維持既有 Active Release audit、pinning、fingerprints 與 Host policy。
- 建立驗證錯誤分類：endpoint unreachable、IAM denied、timeout、model/manifest mismatch、dimension mismatch、invalid vector、probe failed。只回傳 safe metadata。

## 7. Part 4 — 2048 → 1024 遷移與發布

此階段必須明確區分「模型服務已能運作」和「Graph Memory 已切換」。

兩個保留向量表：

- `hermes_agui_runtime.graph_event_embeddings`
- `hermes_agui_runtime.graph_wiki_identity_embeddings`

需維持 Event vector 與 Wiki identity vector 的來源、revision、fingerprint 和資料庫一致性；不重跑 Parser 或刪除 Canonical Wiki。

### 7.1 Preflight / dry-run（必要）

- 從實際 Cloud SQL 讀取兩表 count（所有 ns / model）、column typmod、相關 index/constraint、DB-wide graph embedding identity、現有 release/draft、`embedding_switch_status()`。
- 確認 active/pending graph execution、Ingest pending/running/needs_review、Dreaming jobs、lease、已完成但尚待 embedding retry、outbox/queue；逐一盤點 background writers。
- 確認 migration ledger、TS/Python approved baseline、新舊 registry/policy fingerprint 及 source compatibility。舊部署報告不代表目前向量為空。
- Checkpoint：備份/確認 PITR、保留舊 artifact / release / deployment config、記錄 draft 差異及 rollback 路徑。
- 輸出 dry-run report；不得擅自清空非空向量或 graph jobs。

### 7.2 MVP cutover：空向量空間（安全路徑）

只有兩表為空、切換 gate 通過、沒有不相容工作或執行 pin、draft 無未處理衝突時，才執行：

1. 使用既有 deployment fence 關閉 Graph job admission 與 execution，暫停相關 scheduler / worker 消費，drain 已存在的 execution / lease；確認沒有其他 writer。
2. 取得既有 embedding advisory lock（基準程式為 92017012），在鎖保護下重新檢查 gate 和表內容。若不符，停止、不清資料。
3. 新增下一個 append-only PostgreSQL migration，將兩個 vector column 明確設為 vector(1024)，處理實際存在的索引/constraint/identity guard。保留既有 migration 檔案與 checksum；更新 SQLite schema 與 parity tests、migration ledger/verification/grants（如需）。
4. 將 `initializeEmpty2048()` 的部署專用能力收斂為受控、僅支援本次 target 的 empty-space initializer（改名或新 command 皆可，避免保持多條可執行 legacy 路徑）；共同驗證實際 1024 schema、target provider、維度、version、policy 與 lock。普通 Publish 及 UI 仍不得隨意變更 dimension/version。
5. TS/Python approved policy 同步新 baseline；建立新的 immutable Release / parent / audit，更新 active pointer 與相容 draft；保留非 embedding 模型、prompt、歷史 release、release ID 與 audit。不要複製舊 initializer 中不相關 timeout 變更。已存在舊 pin 的 job 不得默默改用新 release。
6. 在 fence 未開放前確認新 Runtime/Worker/Host 皆能驗證 snapshot、policy 與 DB identity；服務部署、Migration 和 Release activation 按現有部署工具順序協調，失敗時不得混合新舊寫入者。
7. 如果有現存合法 Event / Wiki source 但尚無向量，建立受控且可追蹤的 reindex/resume 路徑：採既有 event-vectors CLI 及 WikiIdentityVectorIndex/Dreaming indexing，遵循新 release pin；不得只重建 Event 忽略 Wiki Identity。先確認 eligibility、pending/stale/failed 和既有 source evidence 不變。針對被關閉的 admission，使用既有受控 maintenance 授權路徑，不直接繞過 fence。
8. 驗證完成後解除 fence，恢復 Scheduler/Worker，進行實際 Ingest、Retrieve、Dreaming smoke。

### 7.3 非空向量、待處理 job 或歷史 pin 衝突

MVP 不建置完整雙向量空間在線切換與 bulk migration 平台。若 preflight 不通過，**保留現行 Active Release**，新 TEI Service 可獨立完成 capability probe，停止生產 cutover，回報 count、衝突和處理方案，取得使用者核准後再安排受控離線 reindex／job reconcile。

離線 reindex 若另外獲准，至少需：fence、可還原備份、保留來源/事件/wiki/evidence、只重建兩張衍生向量索引、清楚處置舊 pin，完整 coverage 驗證與可測 rollback。不能把既有 `embedding_switch_status()` 刪除、偽造 coverage 或用 zero-padding/裁切舊向量解鎖。

### 7.4 Rollback

- Part 1–3 未切 active：直接保留現行 Provider；移除候選 draft 依既有流程。
- 已切換但新向量尚未寫入：維護 fence 下使用受控逆向 schema/identity/policy 變更與相容 Release 回退（依實際 migration ledger 修正，不重寫歷史）；驗證完整後再開 gate。
- 新 1024 向量已存在：不可只把 pointer 切回 2048。先停寫，依演練的備份復原或獲准的衍生索引重建策略回復一致舊空間，避免丟失切換後的非向量資料；沒有已驗證回退方式時，保持 fence 並請求決策。

## 8. 驗收與測試（只做 MVP 必要項目）

| 測試 | 最小通過條件 |
|---|---|
| TEI local/container | 固定 artifact；無外網仍可啟動；readiness 成功；批次、1024 維、finite、nonzero、normalized |
| IAM | Runtime/Worker SA 可呼叫；未授權身分拒絕；錯誤 audience fail closed；不需要外部模型 API key |
| Client unit | 正確 endpoint/body/auth；abort、timeout、429/503 bounded retry、403 不重試；invalid shape/count/dim/norm fail closed |
| Registry parity | 同一 fixture TS/Python 產生一致 fingerprint；自架 driver 不能做 Agent/chat；任意 URL、未批准模型拒絕 |
| Managed execution | 使用 pinned release；draft 不立即影響執行；歷史 pin 不被無聲替換 |
| UI | Provider 顯示 IAM；可驗證候選；不相容 dimension 或 identity 不能 Publish |
| DB | 空間初始化可重跑且不污染資料；非空向量/active job/未閉 fence 拒絕；PG 與 SQLite schema 一致；兩表均 1024 |
| Graph integration | Ingest 新 Event vector、Retrieve Query vector/Cosine、Dreaming 新 Wiki Identity vector；三者同一模型 fingerprint |
| Security/logging | 不印 token、source text、raw vectors；namespace/source ACL 不變；沒有 public invoker |
| API degradation | TEI down/timeout 不回傳 fake vector、不靜默用外部模型、不寫入壞資料；回到既有失敗/降級行為 |
| Deployment | 文件能由 Codex 重部署；rollback 路徑經測試或明確列為未驗證阻塞 |

### 8.1 冷啟動、暖機與資源競爭（必做）

在獨立測試 service/revision 避免干擾 production：

1. 量測 fresh instance 啟動 → ready → first response，至少 3 次（含 model load、startup probe time），記錄是否接觸遠端模型 repo；不能用已熱 instance 冒充 cold start。
2. 暖機短 narrative 與 wiki identity 單筆各測至少 30 次，記錄 p50/p95、失敗率；再以實際常見長度測 8/16/32 input 批次（受 TEI token limit 約束）。
3. Worker 模擬 Ingest batch 同時 Runtime 模擬 Retrieve，至少做 30 筆互動查詢並記錄 queue latency、p95、CPU/Memory/instance count、timeout 和 batch throughput。
4. 暫定性能驗收：暖機 Retrieve embedding p95 不超過現行 retrieve outer deadline 的 80%，且測試集不得有 deadline failure；若不符合，不直接宣布 production ready，先調整 batch/parallelism、CPU、deadline（僅在互動總延遲可接受時）或評估 GPU，呈報實測後決定。Cold Startup 完成時間須低於實際 startup probe 總預算。
5. 檢查切換前後少量代表性中英混合 Graph Memory case（Event activation、相近 wiki identity 候選），以 smoke 確認基礎語意方向與設定正確；不建大型 benchmark 平台、不聲稱 1024 維必然等同原模型品質。

保留現有 observability：記錄 provider、model identity、dimension、batch size、duration、outcome、retry count、timeout scope；另用 Cloud Run/TEI 指標判斷 pending / execution latency 與 TEI queue saturation。只記錄安全 metadata。

## 9. 交付物與實作順序

| Part | 交付物 | 完成條件 |
|---|---|---|
| 1 | TEI Dockerfile、locked manifest、部署配置、CPU smoke/benchmark | 私有服務可獨立運行，無現有 Graph 變更 |
| 2 | SelfHostedEmbeddingClient、雙語言 registry、測試 | Factory 能解析並執行候選 self-hosted embedding |
| 3 | LLM Management provider/capability validation | Draft/Validate/Publish 規則保留，候選可用性驗證 |
| 4 | 1024 migration、controlled initializer、必要整合測試、部署及 rollback 文件 | preflight 通過才可切 Active Release；否則交付 blocker/report |

依 Part 1 → Part 2 → Part 3 → Part 4 執行，每段先跑相關 targeted tests；最後執行 repo 既有必要 test/lint/typecheck、PostgreSQL integration 與部署 smoke。保持最小改動，不重新建立 GitHub Actions deploy/recovery 平台。

## 10. 部署文件與最終報告

更新 `docs/CODEX_DEPLOYMENT.md` 的 stateful deployment desired/current state，而不是只在末尾追加註解：

- 服務列表新增 hermes-embedding、區域、CPU/Mem、min/max/concurrency、IAM、billing、readiness、image digest。
- 保存模型 revision、權重 manifest fingerprint、1024 維、TEI 版本、approved Provider 與 active release identity（不含 secret/token）。
- 記錄 Artifact Registry build/部署路徑、驗證指令、fence / 空間初始化 / reindex / rollback 步驟。
- 明確同步 Runtime/Worker/Host config secret 版本與 policy、部署順序；保持其他服務 state 與非 embedding 模型配置。
- 如果實際未切換，文件要區分 desired state 和 verified live state，不能將預定配置寫成已部署完成。

新增 `docs/SELF_HOSTED_EMBEDDING_MVP_REPORT.md`，列出 commit、各 Part 完成狀態、修改檔案、測試、cold/warm benchmark、資料庫 preflight 結果、兩表維度與 coverage、active release、live config、成本／並行限制、未完成問題。若未查 GCP、未執行 benchmark 或未實作非空 migration，必須明確記錄，不得虛構 PASS。

## 11. 參考資料

- 現有 Encoder：[graph/embedding.ts](https://github.com/jiangweitaiwan/hermes_agui/blob/0f3e7814dc0c8cf3235776b619fb37508465d711/examples/copilotkit/server/graph/embedding.ts)
- Factory：[llm/client.ts](https://github.com/jiangweitaiwan/hermes_agui/blob/0f3e7814dc0c8cf3235776b619fb37508465d711/examples/copilotkit/server/llm/client.ts)
- Empty dimension initializer：[empty-dimension-init.ts](https://github.com/jiangweitaiwan/hermes_agui/blob/0f3e7814dc0c8cf3235776b619fb37508465d711/examples/copilotkit/server/llm/empty-dimension-init.ts)
- DB switch gate：[023_graph_memory_cleanup.sql](https://github.com/jiangweitaiwan/hermes_agui/blob/0f3e7814dc0c8cf3235776b619fb37508465d711/examples/copilotkit/server/storage/migrations/023_graph_memory_cleanup.sql)
- [TEI Quick Tour](https://huggingface.co/docs/text-embeddings-inference/quick_tour)
- [TEI Supported Models and Hardware](https://huggingface.co/docs/text-embeddings-inference/supported_models)
- [BAAI/bge-m3 Model Card](https://huggingface.co/BAAI/bge-m3)
- [Cloud Run Service-to-Service Authentication](https://docs.cloud.google.com/run/docs/authenticating/service-to-service)
- [Cloud Run Minimum Instances](https://docs.cloud.google.com/run/docs/configuring/min-instances)
- [Cloud Run CPU configuration](https://docs.cloud.google.com/run/docs/configuring/services/cpu)
- [Google Cloud: A Guide to AI Cold Starts on Cloud Run](https://cloud.google.com/blog/topics/developers-practitioners/a-guide-to-ai-cold-starts-on-cloud-run)

---

**最終完成定義：** Graph Memory 的三條主動向量化管線使用自有 TEI 服務，模型載入／推論不依賴外部供應商 API；資料庫與 Active Release 的 embedding identity 一致；未修改 Graph 知識和檢索演算法。若真實資料不符合安全切換前提，則交付已驗證的候選服務與明確阻塞報告，而非強行發布。
