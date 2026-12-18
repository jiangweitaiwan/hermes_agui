# Hermes AG-UI — Codex Deployment Guide

## 1. Deployment Principles

GitHub runs application CI; Codex performs an explicitly authorized deployment using native
GCP commands. Preserve data, registry releases, bot settings and existing infrastructure.
No deployment journal, GitHub Run ID, generated credentials or recovery operation is an
input to this procedure. Reports are evidence only. Never reset production data or delete
infrastructure without explicit authorization. Read this guide before each deployment.

## 2. Environment and GCP Topology

Desired topology is authoritative in `deploy/gcp/deployment.state.json`. The following
is historical discovery context, not proof of current live values; recheck before use:

- Project `copilotkit-ag-ui` (number `172860252858`), region `asia-east1`.
- Artifact Registry `asia-east1-docker.pkg.dev/copilotkit-ag-ui/hermes`.
- Cloud SQL `copilotkit-ag-ui:asia-east1:hermes-db`, database `hermes`.
- GCS `copilotkit-ag-ui-hermes-data` holds graph/profile objects; preserve generations.
- Services: `hermes-runtime`, `hermes-host`, `hermes-worker`.
- Jobs: `hermes-completion`, `hermes-reconcile`, `hermes-runtime-migrate`.
- Queue `hermes-memory`; schedulers `hermes-worker-schedule`,
  `hermes-completion-schedule`, `hermes-reconcile-schedule` (all in asia-east1).
- Worker scheduler calls `/internal/jobs/reconcile`; the other two invoke Jobs.
- All three schedules are `0 9 * * 6` (Asia/Taipei; existing weekly schedule). The Host event-driven
  completion feature flag is absent/disabled. For session smoke, invoke the existing
  `hermes-completion` Job after the chat turn; do not change the scheduling policy.
- No deployed identity broker was present in the service inventory.

## 3. Authentication and Required Permissions

Use the environment OIDC GCP identity through ADC/gcloud. Select the `GCP` entry from
`OIC_MANIFEST_PATH`; preserve its credential bindings. This environment uses
`codex-use@copilotkit-ag-ui.iam.gserviceaccount.com`. Do not print access/identity tokens.
Read-only inventory, Cloud Build submission, registry reads, Run service/job updates and
invocation, logging, Tasks/Scheduler and required secret access must actually work.
Do not create a new service account or rotate database logins for an image upgrade.

```bash
export GCP_PROJECT=copilotkit-ag-ui GCP_REGION=asia-east1
export IMAGE_PREFIX=asia-east1-docker.pkg.dev/copilotkit-ag-ui/hermes
export BUILD_SOURCE_BUCKET=copilotkit-ag-ui-hermes-data
bash scripts/deploy/preflight.sh
```

## 4. Services and Image Mapping

| Resource | Image | Entry point |
|---|---|---|
| hermes-runtime | hermes-runtime | Node server, `--production --require-existing-control` |
| hermes-worker | hermes-runtime | Same, plus `--worker` |
| hermes-host | hermes-host | `python -m hermes_agui.server` |
| hermes-completion | hermes-host | `hermes_agui.storage.completion_delivery` |
| hermes-reconcile | hermes-host | `hermes_agui.storage.reconcile` |
| hermes-runtime-migrate | hermes-runtime | Existing mounted maintenance script; inspect before use |

All application resources currently use `hermes-app@copilotkit-ag-ui.iam.gserviceaccount.com`.
The migration Job uses `codex-use@copilotkit-ag-ui.iam.gserviceaccount.com`.

## 5. Required Configuration and Secret References

Preserve existing mounts, env, Cloud SQL connection, IAM, scaling and resource limits.
Required consumer contracts and secret resource names are in Desired State. Preserve live
numeric secret pins; never copy historical versions or switch all references to latest.
Config content must satisfy the source parsers and the compatibility rules below.
Secret values, DSNs and private source evidence must never be committed or logged.

## 6. Test Commands

Provision Python with the repository PM, with isolated HERMES_HOME/HERMES_RUNTIME_DIR:

```bash
python3 -m pm.build_env --source . --out /workspace/hermes-test-env \
  --extra agui --extra agui-cloud --group dev --group test
cd examples/copilotkit
npm ci --ignore-scripts --no-audit --no-fund
cd ../..
```

Use disposable local pgvector PostgreSQL 17, user `hermes`, database `postgres`, loopback
port and an existing Unix socket directory. Set `HERMES_PYTHON`,
`AGUI_LLM_TEST_ADMIN_URL`, `HERMES_AGUI_TEST_DB_SOCKET`, `CI_EVIDENCE_DIR`.
Use `bash scripts/test.sh` for Basic CI and `bash scripts/acceptance.sh` for manual full
acceptance. The old script names forward to these application-only entry points. Trusted Basic CI PASS for the exact target commit may be reused; otherwise run Basic CI.
Schema changes additionally require migration integrity and disposable PostgreSQL tests;
major cross-component changes require relevant integration/acceptance tests. Never point these tests at Cloud SQL. Full acceptance includes
browser and dependency audit; a skipped gate is not a pass. The shared test entry creates a fresh
`agui_test_<uuid>` Node runtime database on each invocation and drops only that temporary
database on exit. The local `postgres` database remains the explicit test administration
connection; URL query overrides are rejected. This prevents old reconciliation work from
interfering with repeated test runs.

## 7. Deployment Preflight

1. Confirm authorization, exact commit, clean working tree and test evidence for that source.
2. Save service/job descriptions privately under `work/`; record old digests and traffic.
3. Inventory SQL, secret references, accounts, Tasks, Scheduler, registry, active builds and
   Run executions. Confirm no old GitHub deployment is running; do not run both paths.
4. Resolve actual maintenance effects before writing; reports are never recovery inputs.
   Inspect both Host and Runtime fences, pending/running jobs, role LOGIN and required grants,
   active release and migration ledgers. Running queue/schedulers alone do not prove admission.
5. Confirm migration requirements by comparing ledger with tracked SQL. Save aggregate counts
   for bots, threads, graph and registry before/after; never dump raw production evidence.

Do not proceed if an operation is active or an unexplained fence/disabled role remains.
Do not invoke database reset, credential installation or old recovery commands.

## 8. Image Build

Commit the phase changes first. `scripts/deploy/build.sh` archives tracked HEAD, hashes
its contents with the existing source identity utility, preserves tracked executable/read
permissions (including under a restrictive operator umask), submits Cloud Build, and prints
registry digests. It never submits the operator working directory.

```bash
bash scripts/deploy/build.sh
```

Use the same committed source for both images. Keep the printed Build ID and immutable
`image@sha256:...` references. An existing immutable digest may be reused only with trusted Cloud Build/source identity,
matching complete build inputs and applicable test evidence. Inspect Build source, substitutions,
status and results, Artifact Registry provenance and OCI revision labels; a tag is insufficient.
Unknown provenance or unproven equivalence requires a conservative build. No GitHub artifacts or release manifest are needed.

## 9. Database Migration

Host and Runtime migrators remain `python -m hermes_agui.storage.migrate` and
`node --import tsx server/storage/migrate-cli.ts`. Validate integrity first:
`python3 -m scripts.ci.migration_gate`.

For schema changes: inspect pending SQL, establish backup/PITR and object-generation
recovery, close affected admission fences, pause delivery and drain in-flight writes.
Use existing owner credentials in the migration Job, inspect its mounted script and
command first. Apply additive migrations and required `database-grants.sql`,
`llm-control-grants.sql`, `event-driven-grants.sql` as appropriate. Recheck ledger and
privileges. Stop on failure; never delete data or rewrite history to make migration pass.
No migration is needed when the deployed ledger matches source and grants are present.

## 10. Cloud Run Deployment

For image-only upgrades, use `gcloud run services update NAME --image=IMAGE@sha256:...`
with explicit project/region. Keep every other setting. Update Runtime first, verify its
existing Active Release; then Host and Worker. Update Completion/Reconcile host images
and migration Job runtime image if compatible; do not execute migration just to update it.
For candidate validation use `--no-traffic --tag=codex-candidate`; inspect readiness and
health with the service's canonical audience before routing traffic via
`gcloud run services update-traffic NAME --to-revisions=REVISION=100`.

The Host's existing exact hostname allowlist rejects tagged hostnames with HTTP 400.
A Ready Host candidate can therefore be checked for startup and expected hostname rejection;
verify Host `/health` through its canonical hostname immediately after traffic promotion.
Do not broaden the allowlist just to run a tag probe. Runtime/Worker tag health can be checked
before promotion. Record this distinction in the deployment report.

No-traffic is not a side-effect fence. Worker/scheduled delivery must be drained or paused
when version incompatibility requires it. Record and restore only the states deliberately
changed by this deployment. Do not overwrite existing pauses or enable an unexplained fence.

## 11. Frontend Deployment

Production frontend is https://hermes-agui.vercel.app/ on Vercel, separate from Cloud Run. Verify the connected Vercel project,
public variables and backend URL before deploying the exact committed frontend. The user
confirmed on 2026-12-12 that updates to this repository's main auto-deploy Vercel. Build with
`npm run build`. Never add backend credentials to Vite/public variables. If credentials or
project linkage are unavailable, explicitly report frontend deployment as NOT_COMPLETED;
a successful local build does not prove production frontend compatibility.

## 12. Smoke Tests

Require revision Ready plus real authenticated checks: Runtime and Host `/health`, Host ↔
Runtime communication, registry Active Release, SQL connectivity, graph reads, bot/thread
listing, Worker reconciliation, Completion/Reconcile execution, queue/scheduler state and
frontend API compatibility. Check errors and terminal Job conditions, not only HTTP 200.

Use a dedicated test bot/thread/namespace for actual LLM/ingest writes. Follow the affected Graph Ingest scenarios in section 17 below. Preserve old artifacts; never relabel historical results or bulk regenerate production
memory. Record which scenarios were actually run and any unverified cases.

## 13. Rollback and Failure Handling

Test/preflight failure: stop before production writes. Build failure: inspect Cloud Build.
Migration failure: stop and inspect actual ledger/schema. Candidate/smoke failure: stop
traffic changes, inspect logs. Use native Run revision traffic rollback only after verifying
old code against current schema, config, pinned releases and task contracts. No automatic
schema downgrade, backup restore, or destructive cleanup. Prefer a forward fix after additive migrations (020+).
Reports use DEPLOYED, NO_CHANGE, FAILED or NOT_COMPLETED and list limitations explicitly.

## 14. Fresh Installation

Not part of an image upgrade. Provision SQL/pgvector, registry, storage, dedicated application
roles and owner credentials, secrets, service IAM, Tasks and Scheduler from reviewed examples
in `deploy/gcp/`. Run both migrators and grants. Initialize managed Runtime first, then Host
and Worker. The old GitHub/clean bootstrap setup scripts and owner credential installers are removed.
Provision the reviewed native GCP resources and dedicated SQL roles explicitly; never run
historical reset/generation commands against an existing database. The retained event-driven
setup examples are optional configuration, not part of an image-only upgrade.

## 15. Compare and plan before applying

Read Target → Discover → Compare → Plan → Test → Apply → Verify → Report.
Resolve the exact target SHA and inspect the working tree. Run `scripts/deploy/preflight.sh`
with explicit project/region. It emits only selected metadata and secret references, never
literal environment values. Privately retain redacted observations under ignored
`work/deployment/`; inspect mounted configuration through approved access without logging secrets.
Inspect serving revisions (including split traffic), immutable digests, job templates and
executions, recent/ongoing builds, queue/schedulers. Query registry provenance as needed.
DB discovery is separate: use read-only owner-approved queries for
`hermes_agui_host_migrations.host` and `hermes_agui_runtime_migrations.runtime`
(`name, sha256`), grants, schema probes, admission/consumer fences, pending/running jobs and
Active Release compatibility. Compare each tracked SQL filename and SHA256 with its ledger.
Missing access, null checksums, gaps, unknown entries or schema disagreement are unresolved,
not evidence of no pending migration. Do not invoke migrators merely to discover state.

Derive build inputs from `deploy/gcp/cloudbuild.llm-images.yaml`, its Dockerfiles, COPY/ADD,
contexts, ignore files, lockfiles, base images, PM inputs and shared task contracts at both
source commits. Host also packages the Node contract: a Runtime directory change can affect
Host. Inspect the transitive contract/dependency changes before skipping either component.
Frontend assets are also copied into Runtime: frontend-only GCP skip is valid only when the
Vercel path suffices and embedded assets/API compatibility remain acceptable; otherwise
classify Runtime as affected. Documentation-only changes outside effective inputs need no build.
Existing dual-image Cloud Build and cross-component validation remain unchanged; building both
images never requires updating all resources. Reuse independently verified matching digests.

Before production writes present a short plan with target SHA, observed/desired per resource,
BUILD/REUSE/UPDATE/SKIP/MIGRATE and reason, compatibility evidence, tests and maintenance.
Only managed drift is corrected; preserve unlisted env, scaling, IAM, numeric secret pins,
paused queues and scheduler policies. Unknown resources are reported, never deleted.
Secret/infra changes require explicit authorization. Already authorized routine deployment
steps do not require repeated confirmation.

| Classification | Minimal action |
|---|---|
| NO_OP | No build, migration, secret/IAM, queue or revision changes |
| FRONTEND_ONLY | Verify Vercel target SHA and API compatibility; no GCP changes when above input check permits |
| HOST_ONLY | Update differing Host/Completion/Reconcile only; prove Runtime compatibility |
| RUNTIME_ONLY | Update differing Runtime/Worker/migration Job image only; prove Host compatibility |
| BACKEND_FULL | Update only differing backend resources |
| CONFIG_CHANGE | Update affected managed config and its consumers only |
| SCHEMA_CHANGE | Pending SQL/grants and compatible rollout order only |
| INFRA_CHANGE | Only explicitly authorized resources |

Types may combine; these are decisions by Codex, not persisted states. Image equality plus
healthy serving traffic means SKIP, including after interruption. A migration Job image update
never authorizes execution. Inspect its mounted maintenance script for old image/tag references;
do not invoke historical smoke modes (retired ingest-candidate tag).
Compatible image-only rollout uses native Run revisions without pausing every background job.
Incompatible schema/protocol/task/checkpoint or uncertain mixed-worker behavior requires the
existing drain/fence/pause mechanisms. Verify active release and pinned work compatibility;
stop rather than rewriting a published release. No-traffic does not fence side effects.
After interruption rediscover target/desired/live and recompute: reuse proven builds, skip healthy
updated Runtime, complete differing Worker, skip ledger-confirmed migrations. Diagnose partial
migration, unknown fences, running executions and failed smoke before proceeding. Restore only
states this operation changed and proved safe; never blindly resume delivery or roll back schema.

## 16. Selective verification and reports

For every changed backend resource check Ready, actual serving digest/traffic, authenticated
health, DB connectivity and related background errors. For Jobs inspect template digest and
terminal execution result if invocation is necessary and authorized; triggering is not completion.

| Affected contract | Functional smoke |
|---|---|
| Host | Chat, Session, Completion |
| Runtime API | Bot, Thread, relevant API |
| Parser / Matcher / Abstractor | Document/Session ingest; match/create; edge publication |
| Embedding / Retrieve | 2048 dimension and indexing; Query/Storyteller/memory retrieval |
| LLM management | Registry, preserved Active Release, provider |
| Schema | Ledger checksums, schema, grants, aggregate data preservation |
| Frontend | Vercel target SHA, API compatibility |

Run affected functions and necessary cross-component regression only. Keep writes in isolated
Bot/Thread/namespace; cleanup only this test's data when authorized. Never mark skipped tests,
dependency audit failures or mocks as live PASS.

For an actual deployment, create a new timestamped JSON in `docs/deployments/` (do not overwrite
historical evidence). Include targetSha, timestamp, status (DEPLOYED/NO_CHANGE/FAILED/NOT_COMPLETED),
types, built/reused immutable digests with provenance/test evidence, updatedResources,
migration/config actions, skipReasons, observed images/revisions/traffic/ledger checksums,
CI/health/smoke results and limitations. Include no credentials, raw evidence or secret values.
The report records history and is never a required control input for the next operation.

## 17. Current compatibility and conditional upgrades

The following rules apply only when comparison shows the relevant old contract/schema.
Already satisfied requirements do not authorize repeat migration, release publication or smoke writes.

### Legacy embedding dimension upgrade: trigger and prerequisites

Only when source/ledger/config comparison requires moving a legacy deployment to 2048.
Do not repeat the empty-vector checks or init-2048 publication for an already compatible deployment.

#### 部署前必要確認

1. 由部署操作者確認目標資料庫、Runtime、Worker 與 Frontend。備份資料庫與目前 Runtime Config／Release ID。
2. 使用既有 maintenance fence 關閉新工作與 Graph jobs admission，暫停 Cloud Tasks delivery，停止舊 Runtime／Worker 的 Graph Ingest／Retrieve 流量，等待進行中工作結束。關閉 admission 本身不會停止既有 Retrieval 或 Worker，不能略過流量隔離。
3. 查詢 `hermes_agui_runtime.graph_embeddings`、`graph_edge_embeddings` 筆數，以及 `graph_jobs` 的 pending/running 狀態。兩張向量表必須為空，jobs 必須排空；存在需保留的舊向量時停止，禁止刪除或轉型。
4. 檢查 Active Release 的 `graph_embedding` provider/model/dimension/version、Draft 是否存在未發布變更，並確認所用模型實際回傳 2048 個有限數值。Vertex Gemini Embedding 使用 `outputDimensionality: 2048`；OpenAI compatible 使用 `dimensions: 2048`。OpenRouter 原生不支援 dimensions 時保留原有重試行為，回傳維度仍必須通過檢查。沒有實際成功回應不得宣告模型驗收完成。
5. 資料庫需提供 pgvector extension，Migration 身分需具備建立 extension 與變更資料表權限；既有 extension 應位於 public schema。測試／staging PostgreSQL Image 已改用固定 digest 的 pgvector PostgreSQL 17 Image。

#### 配置

Runtime 與 Worker 使用同一份版本化 `runtime.json`：

```json
{"graph":{"evolution":{"timeoutMs":480000},"embeddingBudget":{"ingestDeadlineMs":30000,"retrieveDeadlineMs":750}}}
```

沿用 evolution 的其他必要設定。舊配置缺少新欄位時自動套用上述預設；新值必須為正整數。Compiler 最大 1800000 ms、Ingest Embedding 最大 120000 ms、Retrieve Embedding 最大 30000 ms。

LLM Registry 與 `llmControl.approved` 的 `graph_embedding.dimension` 同步設定為 2048；建議各 Role Timeout：parser 120000、matcher 60000、relations 120000、query 2000、story 1500、embedding 30000 ms。不要只修改啟動 JSON 而忽略 Active Release。

單獨 Graph Ingest CLI 的既有配置檔新增同源欄位：`timeoutMs` 對應 `graph.evolution.timeoutMs`，`embeddingBudget` 對應 `graph.embeddingBudget`。其預設亦相同；部署產生 CLI 配置時須從同版 Runtime Config 複製值。

#### 執行順序

以下 Node 命令均在 `examples/copilotkit` 執行，沿用既有 Secret 綁定，不將連線密碼寫入命令或輸出。

1. 完成上述隔離、空資料與模型輸出確認後，建置 `npm run build` 及現有部署 Image。
2. 以 schema owner 綁定執行既有 `node --import tsx server/storage/migrate-cli.ts`。僅在 ledger 顯示 pending 時套用對應 2048 migration；舊 Migration 不改寫。失敗時停止部署，不手動刪資料來通過檢查。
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

#### 最終資料庫語意

兩張向量表的欄位為 `vector(2048)`，edge 的 dimension metadata 強制為 2048。原本沒有 ANN 索引，因此不需刪除歷史 ANN 定義；新 Migration 也不建立 HNSW／IVFFlat（標準 vector ANN 上限 2000 維）。保留一般索引與既有應用層 Exact cosine／排序、來源有效性與 ACL 檢查，沒有改用 ANN 或 SQL 排名。

Runtime Config 變更須重新啟動／部署載入，不支援 hot reload。後續純 Timeout 調整使用既有 Draft → Validate → Publish；不改向量身分，不需解除 Embedding Lock。新工作使用新 Release，既有執行保留原 pin。

### Ingest reliability / Inspector compatibility

When the reliability tables are absent, compare the source SQL with the ledger and apply
the pending additive reliability migration. Migration 020 adds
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

### Parser / deterministic Matcher compatibility

當 Parser／Matcher contract 改變時，確認 Runtime、Worker、Frontend 與 Host 相容。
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

### Event-based Spreading Activation (v4) compatibility and rollout

When migration 021 or the v4 retrieval task contract is pending:

- **Schema (`SCHEMA_CHANGE`)**: Additive runtime migration `021_graph_event_embeddings.sql` adds
  `hermes_agui_runtime.graph_event_embeddings`, index `graph_event_edge_member`, the existing
  `embedding_identity` trigger, updates `embedding_switch_status()` to include event vectors, and
  grants `SELECT,INSERT,UPDATE,DELETE` to `hermes_runtime` via a role-guarded block. It does not
  modify historical `database-grants.sql`, `graph_edge_embeddings`, or existing event/edge rows.
- **Task contract & images (`BACKEND_FULL`)**: `v4-planner` (reusing `graph_query`) and `v4-story`
  (reusing `graph_story`) are added to `taskRegistry` and `hermes_agui/core/llm_task_contract.json`,
  while retaining prior v3 and legacy fingerprints in `compatibleTaskFingerprints`. Rebuild both
  `hermes-runtime` and `hermes-host` from the same committed HEAD. No new GCP services, jobs,
  queues, secrets, IAM roles, or LLM model aliases are required. Existing Active Releases and
  `retrievalMode` (`v2`/`v3`) continue working without rewriting published releases.
- **Staged rollout & backfill**:
  1. Drain/fence per section 9 and apply pending runtime migration `021_graph_event_embeddings.sql`
     via `hermes-runtime-migrate` (`node --import tsx server/storage/migrate-cli.ts`).
  2. Roll out `hermes-runtime`, `hermes-host`, `hermes-worker` and Jobs; verify Active Release and
     health under the existing `retrievalMode`.
  3. Inspect readiness and run idempotent Event vector backfill from `examples/copilotkit` using
     the scoped CLI config (`event-readiness` / `event-vectors` via `server/graph/ingest-cli.ts`).
  4. When Event vectors are ready (`missing = 0`), switch `graph.retrievalMode` to `"v4"` in
     versioned `hermes-runtime-config` (optional `graph.v4` tuning overrides; `graph.planner`
     defaults to `graph.queryParser` / `graph_query`). To customize `v4-planner` or `v4-story`
     prompts, use existing LLM Management Draft → Validate → Publish.
  5. Run isolated smoke in a test bot/thread/namespace: Planner skip on greetings (empty context,
     no V2/V3 fallback), Planner rewrite → Parser → Keyword Matcher (no Subject embedding) → Event
     Expander → dual-section Context (`[Graph Memory — Event Story]` and
     `[Graph Memory — Subject Knowledge]`), and source revocation deleting `graph_event_embeddings`.
  6. **Rollback**: switch `graph.retrievalMode` back to `"v3"` or `"v2"` in config without dropping
     `graph_event_embeddings` or downgrading schema.

### Wiki-first Ingest & Dreaming (v5) compatibility and rollout

When migration 022 or the v5 Wiki-first Ingest & Dreaming contract is pending:

- **Schema (`SCHEMA_CHANGE`)**: Additive runtime migration `022_graph_memory_v5.sql` allows `'v5'`
  in `graph_compiler_namespaces` and adds `graph_subject_state_evidence`, `graph_event_memberships`,
  `graph_merge_decisions`, `graph_subject_redirects`, `graph_wiki_identity_embeddings` (with the
  existing `embedding_identity` trigger and included in `embedding_switch_status()`), and
  `graph_dreaming_jobs`, with role-guarded grants to `hermes_runtime`. Existing v1/v2/v4 tables,
  constraints, and historical rows remain intact and readable.
- **Task contract & images (`BACKEND_FULL`)**: `v5-parser` (`graph_parser`), `v5-relations`
  (`graph_relations`), `v5-verifier` (`graph_matcher`), and `v5-rewriter` (`graph_parser`) are
  added to `taskRegistry` and `hermes_agui/core/llm_task_contract.json`, while retaining v4, v3,
  and legacy fingerprints in `compatibleTaskFingerprints`. Rebuild `hermes-runtime`, `hermes-host`,
  and `hermes-worker` from the same committed HEAD. No new GCP services, queues, secrets, IAM roles,
  or LLM model aliases are required. Existing Active Releases and v2/v4 namespaces continue working
  without rewriting published releases.
- **Feature flags & generation isolation**:
  - `graph.evolution.graphCompilerVersion`: `"v1" | "v2" | "v5"` (default unchanged; namespaces
    cannot mix `v2` and `v5` compiler generations).
  - `graph.evolution.dreaming`: `{ enabled: boolean, apply: boolean, topK?, similarityThreshold?,
    maxVerifiersPerJob? }` (default `enabled: false, apply: false`). Dry-run (`apply: false`) records
    proposals in `graph_merge_decisions` without writing `graph_subject_redirects`.
- **Staged rollout**:
  1. Drain/fence per section 9 and apply additive migration `022_graph_memory_v5.sql` via
     `hermes-runtime-migrate`.
  2. Roll out `hermes-runtime`, `hermes-host`, `hermes-worker`, and Jobs with existing v2/v4 config
     flags unchanged; verify Active Release and health.
  3. Enable `graphCompilerVersion: "v5"` + `dreaming: { enabled: true, apply: false }` on an
     isolated test/shadow namespace; verify Wiki-first ingest (zero synchronous matcher), 0-edge
     events, dry-run merge proposals, and `EventVectorIndex` readiness.
  4. Enable `dreaming.apply: true` in the test namespace; verify atomic canonical merge redirects,
     source revocation (redirect invalidation & state recomputation), Explorer canonical resolution,
     and V4 three-section Context (`Event Story` / `Subject Attributes` / `Subject States`).
  5. Production cutover uses source replay into a fresh v5 generation (never mixing legacy v2 rows
     in place) followed by atomic compiler+reader switch after verifying watermark catch-up.
  6. **Rollback**: disable `dreaming.enabled` / `dreaming.apply` and switch serving generation back
     to the prior consistent compiler + reader generation without dropping v5 tables; replay any
     post-cutover sources into the active generation if needed.

### Additional configuration and legacy upgrade contracts

- For databases predating migration ledgers, inspect schema with its owner and use existing
  migrator legacy-history checks; never assume an empty DB or manually mark unknown SQL applied.
- When event membership schema is pending, drain old writers before the additive migration
  and corresponding immutable evidence grants. Historical multi-source membership is not guessed;
  do not re-ingest history or delete old keys. Preserve outbox/Tasks reconciliation and source ACLs.
- Managed bootstrap starts Runtime first for an empty control plane. Existing releases/drafts
  remain untouched; Host/Worker readiness requires an active compatible release. Runtime admin,
  Runtime executor, Worker reader and Host reader DSNs retain their separate capabilities.
- If enabling managed OpenRouter, use the dedicated credentialSecret resource and approved
  provider capabilities in both managed config examples; Runtime/Host/Worker need secretAccessor,
  only the management Runtime needs secretVersionAdder. No new identity framework or ambient key
  fallback. Credentials use the source-defined 60-second process cache; validation/version checks
  read Secret Manager directly. Existing runs may finish with their pinned credential.
- Embedding provider/model changes require empty wiki/edge/event vectors, no pending/running Graph
  jobs or protected execution, and the existing activation transaction/fence checks. Never clear
  vectors to unlock publication. Preserve release pins, audit history and embedding identity.
- Source-driven Graph contract upgrades may require compatible Host policy fingerprints and a
  newly validated release through existing Draft → Validate → Publish. Never mutate old release
  fingerprints/prompts or permit incompatible workers/checkpoints to mix. Existing public Vercel
  variables, provider adapters and Tasks topology remain. Real provider/IAM smoke is separate
  from mocks. See [LLM operations](llm-management-console-operations.md) for scoped operations.

## 18. Specification maintenance

Update the current rule in place when topology/config/secrets/dependencies/build inputs or
compatibility changes. Derive migration lists and build contexts from source, never duplicate
version inventories. Ordinary application changes without deployment-contract impact need no
runbook edit. Use Desired State for topology, this guide for decisions, reports for history.
