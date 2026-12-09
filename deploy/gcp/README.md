# Cloud Run deployment package

The [LLM console CI/CD workflow](../../.github/workflows/llm-images.yml) builds and publishes images.
Manual GitHub dispatch can also deploy the three existing Cloud Run services after managed rollout confirmation.
See [pipeline setup and rollout gates](../../docs/llm-management-console-operations.md#github-actions--cloud-build--cloud-run-管線)
and the [latest local acceptance report](../../docs/cloud-native-part-2-final-acceptance.md).
Images and three entrypoint startup checks pass locally with SDK doubles; the complete L01–L10 gate has not passed. Real cloud tests remain NOT RUN.

| Artifact | Consumer |
|---|---|
| `host.example.yaml` | Host `--bots-config` parser |
| `runtime.example.json` | Runtime and Worker `AGUI_BOTS_CONFIG` / bootstrap |
| `host.env.example` | Host and Host one-shot jobs |
| `runtime.env.example` / `worker.env.example` | Node Runtime / Worker |
| `frontend.env.example` | Vercel Vite build; public values only |
| `database-grants.sql` | Schema owner, after Host 001–006 and Runtime 001–010 |
| `compose.staging.yaml` | Optional operator-run staging composition; NOT RUN |

Copy examples to `host.yaml`, `runtime.json`, `host.env`, `runtime.env`, `worker.env`; replace all placeholders.
Never commit populated secret files. Compose requires a separate disposable PostgreSQL cluster, prepared roles/grants,
service DSNs pointing to `postgres:5432`, a mounted ADC credential and operator-provided GCS access.
It does not emulate IAM, Firebase, Tasks or GCS, and cannot establish cloud correctness.

Cloud SQL pool sizing: Host pool max 4; Runtime has registry, thread and Graph pools (each max 4);
Worker uses the same composition. Limit max instances against DB capacity, reserve migration/admin headroom,
and include scheduled jobs in the budget. Do not turn up instance counts without a connection budget.

Backup/restore: freeze new writes; preserve PG consistent backup and every referenced GCS generation together.
Restore into isolated DB/bucket, retain original object keys and generations, compare profile manifests/checksums
and Graph revision pointers before allowing traffic. No object GC is shipped. Keep unreferenced objects at least
seven days and retain all referenced generations. Never apply a bucket lifecycle rule that removes referenced history.
Local PG17 dump/restore and profile-manifest checks pass with filesystem object doubles; see the acceptance report.
Real GCS/PITR restore and image rollback drills remain NOT RUN.

Rollback: new migrations are additive. Roll back image/config only while retaining the expanded schema and
migration ledger. Do not drop columns/tables or restore an older DB independently of objects. Back up before migration.
Fresh deployment is the accepted Part 1 scope. An existing Part 1 database without a migration ledger must apply
only Host 006 / Runtime 008 manually with its schema owner; do not run the fresh migrators against it.

Runtime commits a job and delivery row before best-effort Tasks enqueue. Scheduler retries pending or expired jobs;
DB claim tokens and fencing decide publication. Task creation ACK loss can produce duplicates. Terminal failed/cancelled
jobs are acknowledged because their reason is persisted. An administrator can inspect a failed job and reset its
state/attempt/availability for a deliberate retry; do not replay external tool side effects automatically.
Scheduler must invoke Worker reconciliation and the independent Host completion/reconcile jobs. No reliability
claim depends on post-response timers or SIGTERM delivery. The compiler stops before the configured task deadline;
long work needs chunking or a separate Jobs design.

Never print environment dumps, tokens, service credentials, prompt bodies or connection URLs in logs. Restrict log
access and inspect redacted job/run status. The SDK and provider transports must not be put in verbose wire-log mode.

Graph Memory V2 adds Runtime `009_graph_memory_v2.sql` and immutable fact/evidence grants.
Review and apply through the existing schema-owner process; app startup does not run migrations.

Graph Memory V2 Part 2 adds Runtime `010_graph_fact_tokens.sql` after 009 and SELECT/INSERT/DELETE grants on its derived lexical table.
Backfill existing V2 facts using the scoped ingestion CLI `reindex`, then optionally rebuild `vectors`.
Cloud Tasks reconciliation retries missing Edge indexes on completed compilation jobs; no new public worker route is added.

Opt-in unified LLM/Vertex examples: `host.vertex.example.yaml`, `runtime.vertex.example.json`, and shared
`llm-registry.vertex.example.json` (editor schema: `llm-registry.schema.json`). Legacy examples remain valid.
See [registry deployment, reindex and rollback](../../docs/llm-unification-deployment.md). Real Vertex/PG/GCS
acceptance must pass separately before rollout; mocked tests are not cloud deployment evidence.

LLM Management Console uses Runtime `011_llm_control.sql` and `012_llm_prompts.sql`. Apply the separate
`llm-control-grants.sql` with the schema owner after creating dedicated control admin,
Runtime executor, Worker reader and Host reader logins. `runtime.managed.example.json`
explicitly selects managed mode (the original examples remain static). Start Runtime first: it atomically initializes an empty control plane once from the trusted baseline. Existing active releases, unpublished drafts and history are verified and preserved.
Start the read-only Host/Workers only after Runtime readiness; they fail readiness immediately when no active release exists. No manual bootstrap or per-Bot opt-in is needed. Mount the appropriate `AGUI_LLM_DATABASE_URL`
per consumer; only the admin Runtime/CLI receives `AGUI_LLM_ADMIN_DATABASE_URL`.
See [automatic initialization, deployment budgets and rollback](../../docs/llm-management-console-operations.md).
The existing Vercel public variables, Provider Adapters, native loop and Tasks topology remain in use.
日常 image-only CI/CD 使用 disposable PG 與 Cloud Run no-traffic readonly smoke；live Vertex/GCS/Tasks/full Graph acceptance 另行執行，不是所有 push 的必要條件。啟用與限制見 [CI/CD 手冊](cicd/README.md)。

## Graph Memory Admission / Document dispatch MVP (Phase 1–2)

此變更需重建並部署 CopilotKit **Runtime、Graph Worker** image。不修改 Python Host 程式，
但 Parser protected prompt 改變了 code task fingerprint，managed 部署必須依
[既有 prompt maintenance rollout](../../docs/llm-management-console-operations.md#console-part-2promptschemaplayground)
的相容版本／release 更新流程，同步 Host policy.taskFingerprint、Runtime、Worker 與 active release；
不要把舊 release 的 fingerprint 原地改掉或讓新舊 contract 混跑。新的 code fingerprint 可由新 image 的
`taskFingerprint()` 取得。既有 pending jobs 的 release pinning 仍有效，依 maintenance 流程排空／處理。

沒有新增 migration、資料表、DB grant 或 IAM 權限。部署仍須具備既有 migrations（包含 008 outbox、
015 consumer fence）及 grants。Runtime 使用現有 Cloud Tasks queue 設定、ADC、enqueue 權限與
對 Tasks OIDC service account 的 actAs 權限；Tasks OIDC identity 仍需能呼叫既有 Worker。

Upload／Update enqueue 和 Retry 在 DB commit 後等待派送嘗試，再回覆 accepted；不等待 LLM。
派送錯誤只記錄 Job ID，資料與 outbox 保留，既有 Scheduler reconciliation 必須繼續運作。
Revoke 仍會撤銷來源並取消其 Job；由撤銷衍生的其他重建 Job 沿用 Scheduler 補派。
SQLite local timer 不變。不需重建 embedding index，也不做歷史 re-ingest。
部署前應使用 disposable PostgreSQL 執行 document-api、cloud-tasks、event-driven-postgres 測試，
並在 staging 驗證 Runtime 即時派送失敗時的 Scheduler 補派；本輪未執行真實雲端部署。


## Graph Memory Event Provenance MVP (Phase 3–5)

此段接續上述 Phase 1–2，基準 `5cb7abb`。需要重新 build／部署 **CopilotKit Runtime（含前端 assets）、Graph Worker**。
Python Host 沒有程式變更；沒有新增 LLM stage、protected prompt 或 schema contract，沿用 Phase 1–2 fingerprint。
不建立新 Queue、Worker service、Scheduler 或部署 workflow。

部署沿用既有 maintenance drain／admission 與 consumer fences：停止接收新工作並排空／凍結 consumers，
由 schema owner 執行 Runtime migration `017_event_edge_evidence.sql`，再套用更新的 `database-grants.sql`。
新增的 Runtime 權限為 `SELECT, INSERT ON hermes_agui_runtime.graph_event_edge_evidence`；
該表保存不可變的 Event–Edge–Evidence membership，撤銷只改既有 Source validity，不刪歷史 evidence。
新 Runtime readiness 會 probe 此表；migration／grants 必須先於新 Runtime／Worker 啟用。
不要讓舊 Worker 在正常 ingest 時與新 Worker 混跑，舊 writer 無法保存新 membership。
完成既有 release／fence 相容性檢查後再恢復 admission／consumers。

017 包含 Event membership PK／Edge lookup 與 Subject Attribute lookup index。
歷史資料只回填單一 Source/version Edge 的既有 event pointer；多來源 Edge 的歷史歸屬不猜測，
仍可從 Edge Sources 查詢有效 evidence。`graph_session_knowledge` 不再參與新 Job 去重，但不刪表或歷史 key。
SQLite 在初始化時以 transaction 建立相同結構，並只在第一次建表時做保守回填，不依賴 Cloud Tasks。

Runtime 繼續使用原 queue、ADC、Tasks enqueue／OIDC service-account actAs 權限；
Tasks identity 的 Worker invoker 權限及既有 Scheduler reconciliation 必須保留，沒有新增 IAM 權限。
文件即時派送、失敗 outbox 補派、source revoke 衍生重建與 indexing 補償機制不變。

新 Browser 路徑（GET；沿用 bot-session／identity、no-store、scope 與 cursor）：

- `/api/graph/:bot/events?subjectId=...` 或 `edgeId=...`：Related Events。
- `/api/graph/:bot/sources?eventId=...`、`edgeId=...` 或 `subjectId=...`：有效來源；必須選一種 target。
- `/api/graph/:bot/facts?eventId=...&view=history`：Event member Subjects／Edges；只帶該 Event 的 evidence。

來源 metadata 需該 Bot ownership；維持既有共享記憶 namespace 授權，另外排除無權存取的私人 Thread／Run metadata。
既有 project 內不同 owner 的 principal 隔離不變。
Open Session 透過既有 thread_mappings 批次反查 browser ID，不新增 mapping；找不到時顯示不可用。
實際 history 仍由原 `/api/threads/:bot/:thread/history` 授權；改以 scope＋browserThread 精確查 mapping，
不受最近 100 筆 Thread list 限制。刪除／撤權時停止導航並顯示不可用。
來源清單不下載 Raw Source，只有使用者開啟 Session 才載入該 Thread 歷史。

驗證：disposable PostgreSQL 執行 migration 001–017、相關 Vitest DB／API contracts；
`npm run build`；`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/path/to/chromium npm exec playwright -- test --config playwright.provenance.config.ts`。
真實 GCS／Cloud Tasks IAM 與完整 Host DB 交付仍須在既有 staging 流程驗證；本輪未部署。

## OpenRouter LLM Management MVP

Managed Runtime、Host、Worker 必須部署本次相容版本後，才能 Publish OpenRouter release。
沿用現有 maintenance drain／consumer fence／image rollout，不清除 DB、不重做 bootstrap，
不新增服務或 SQL migration。既有 active release 保持原 fingerprint；Draft 會自動帶入新增的 approved provider。

兩份 managed examples 在 `llmControl.approved.providers` 加入固定 OpenRouter provider，
並以 `llmControl.credentialSecret` 指向同一個 Secret Manager resource
`projects/PROJECT/secrets/hermes-llm-openrouter-api-key`。這是部署設定，不接受瀏覽器覆寫。
Runtime 與 Worker 使用同份 Runtime policy；Host 使用相同 approved provider 和 credentialSecret。
不必把 OpenRouter models 加進 approved models。Embedding 設定維持原值。

由部署管理員建立專用空 Secret（不沿用其他功能共用的 Secret）：

```sh
gcloud secrets create hermes-llm-openrouter-api-key --project="$PROJECT" --replication-policy=automatic
# 對實際 Runtime、Host、Worker Service Account 分別執行：
gcloud secrets add-iam-policy-binding hermes-llm-openrouter-api-key --project="$PROJECT" \
  --member="serviceAccount:$EXECUTION_SA" --role=roles/secretmanager.secretAccessor
# 僅管理 API 所在 Runtime：
gcloud secrets add-iam-policy-binding hermes-llm-openrouter-api-key --project="$PROJECT" \
  --member="serviceAccount:$RUNTIME_SA" --role=roles/secretmanager.secretVersionAdder
```

若服務共用 Service Account，寫入權限也會共用；MVP 不重構現有身分架構。
沿用既有 `google-auth-library`／Python `google-auth`（GCP extra）與 ADC，直接呼叫 Secret Manager REST，
不增加 SDK 依賴。不將 Secret 值掛載到環境變數，不快取 key。
未設定 key 不影響 Vertex 啟動及執行；Managed OpenRouter 讀取失敗會拒絕執行，不使用環境變數備援。

完成 images／policy 更新並確認各服務 ready 後，部署管理員可於 Providers 儲存金鑰；
API 先呼叫官方 `/api/v1/key`，成功才新增 Secret version。Tasks 選 OpenRouter、填入完整 Model Name、
儲存 Draft、Validate、Publish。Validate 以 synthetic JSON 與 streamed tool-call probes 驗證能力；
更新金鑰後須重新 Validate 才能 Publish。已有 release 與 rollback 使用最新 key，不固定 secret version。
Host 下一個 Run 讀取最新 version，必要時重建 client，既有 Run 可使用原 key 完成。

上線前在 staging 使用非私人測試資料驗證：Agent streaming／tool call、Graph Parser JSON、
Runtime／Worker Secret 存取、同 Session 金鑰輪替、Vertex 混用、Publish／Rollback 與既有 run pins。
Mock 結果不代表 GCP IAM 或真實模型驗收；本輪未執行正式部署。

## OpenRouter Part 2：Credential Cache 與 Embedding

本節取代 Part 1 的「每次讀取 Secret」與「Embedding 維持唯讀」限制。
Runtime／Worker／Host 的 Managed OpenRouter credential 採 process-local 固定 60 秒 TTL、
同 resource single-flight；Save Key 成功後只清除當前 Runtime 的 cache。
其他 instance 最遲於下一個 TTL refresh 讀取新版本，已開始的 Run 可以用原 key 完成。
Validate、Publish version check、Connection Test、Credential metadata 繼續直接讀取 Secret Manager，
沒有過期 key 或 ambient key 備援。相同 Secret Version 不會因 TTL 到期重建 Native Client。

第一次部署 Part 2 需要新版 Host／Runtime／Worker image，以及既有 migration runner 套用
`018_embedding_fence.sql`。這是必要的資料正確性 fence，新增函式與 trigger；
不修改 vector 欄位、不重建索引、不搬移或刪除資料，不新增 GCP 資源。
先沿用現有 maintenance／consumer drain 流程，停止舊 consumer、套 migration、
更新所有實際 Graph producer／consumer 與 Host，確認相容版本 ready 後再恢復工作。
不要在舊 image 與新 fence 混跑期間切換 Embedding。不要重新 bootstrap／reset DB。

Runtime 與 Host 的 deployment-approved OpenRouter provider capabilities 須加入 `embedding`，
兩份 managed examples 已更新。官方 endpoint 與現有 credentialSecret 不變；
原 active release 的較小 capability 集仍可讀取，Draft metadata 會補齊部署批准的能力。
範例 Graph dimension 為 **768**，實際使用既有 `graph_embedding.dimension`，不提供編輯維度。
現有 PostgreSQL wiki 向量為 text、edge 向量為 jsonb，沒有本次需變更的 pgvector 欄位或索引。

在 Tasks 選 Graph Embedding → OpenRouter，手動填 Model Name，依序 Save Draft、Validate、Publish。
Probe 會驗證 batch index、數量、有限且非零的向量及固定維度；模型不接受 dimensions 時，
最多補一次不帶該參數的請求，原生維度仍須吻合。兩種請求使用同一 model，沒有跨模型 fallback。

只有所有 Bot／namespace 的 wiki 與 V2／V3 edge 向量都為空、沒有 pending／running Graph job，
且沒有進行中的受保護 Graph 執行，才允許切換或不相容 Rollback。
Raw session／document 本身不阻止切換；其待處理任務會阻止。
舊 Release 執行及舊 job 重試會被拒絕；資料庫 trigger 同時阻止舊 producer 寫入不相容向量。
介面的 Editable／Locked 是提示，Publish／Rollback 仍由資料庫在 activation transaction 內檢查。
已有向量時不能透過本功能換模型；本輪不提供清除或 re-embedding 工具。

部署後先在 staging 驗證真實 Secret Manager／OpenRouter embedding 權限、實際模型維度及輪替。
本次僅完成程式與測試，**未執行正式部署**。
實作與測試限制見 `docs/LLM_MANAGEMENT_OPENROUTER_PART_2_REPORT.md`。
