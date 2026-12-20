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
- Existing services: `hermes-runtime`, `hermes-host`, `hermes-worker`.
- Desired candidate service: `hermes-embedding` (private IAM, TEI CPU, BGE-M3); activation requires the self-hosted gate below. Its live deployment is not verified.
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
| hermes-embedding | hermes-embedding | TEI `/models/bge-m3`, port 8080; candidate until verified |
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

### Self-hosted embedding: candidate service and controlled empty-space cutover

The approved target is `BAAI/bge-m3`, 1024 dense dimensions, CLS pooling, L2 normalization,
no truncation, served by TEI CPU 1.8. The immutable base image and model revision/file checksums
are in `deploy/embedding/Dockerfile` and `model-manifest.json`. The official pinned model supplies
`pytorch_model.bin`; TEI Candle supports this format. No conversion or runtime download is needed.
The two retained vector columns created by 021/022 are **jsonb** before cutover; the retired
019 columns were vector(2048). Do not infer the live column types from old deployment reports.
Migration 026 installs a fenced conversion capability and identity guard without changing
existing column types, policy, vectors or Active Release.

#### Build and candidate verification

1. Submit `deploy/embedding/cloudbuild.yaml` from the repository root with `_IMAGE` set to an
   Artifact Registry tag, then resolve and retain the resulting immutable image digest. Build
   downloads public weights at the fixed revision and verifies every file checksum. For example,
   `gcloud builds submit . --project "$GCP_PROJECT" --config deploy/embedding/cloudbuild.yaml --substitutions "_IMAGE=$EMBEDDING_IMAGE_TAG"`.
   Do not treat that tag as the serving identity; resolve its digest before deployment. The final
   image copies only model files; no build credentials or downloader are copied.
2. On a machine with enough disk/RAM, pre-pull the `python:3.12-slim` smoke client image and run `python deploy/embedding/offline-smoke.py "$EMBEDDING_IMAGE_DIGEST"`. It starts three containers with `--network none`; from inside its
   network namespace verify `/health`, ordered `/embed` output, 1024 finite nonzero values and
   norm tolerance 0.001. Missing files must fail startup. Run at least three fresh containers,
   measuring ready and first-response time; never substitute a warm instance.
3. Render `deploy/embedding/service.template.yaml` with the dedicated embedding SA and built
   digest. Deploy in `asia-east1`, preserving other resources. Defaults: 4 CPU, 8 GiB, service
   min=1/max=2, concurrency=4, request-based billing, CPU boost, 60-second request timeout.
   Render only the two named template variables into ignored `work/embedding-service.yaml`, then
   `gcloud run services replace work/embedding-service.yaml --project "$GCP_PROJECT" --region "$GCP_REGION"`.
   `/health` startup probe has a 240-second budget; verify actual cold-start completion fits.
4. Give only the Runtime/Worker and explicitly required maintenance SAs service-scoped
   `roles/run.invoker`. Inspect the service IAM policy and remove public invocation grants if
   present. Keep the dedicated TEI SA without SQL or Secret Manager access. Verify both allowed
   and denied callers and wrong audience. IAM protection with public ingress is intentional.
5. Approve an exact endpoint/audience in deployment-owned Registry/policy. Only HTTPS Cloud Run
   `hermes-embedding-*` hosts are accepted. Pin `modelRevision` to the manifest revision and
   `inferenceRevision` to the resulting serving image digest; use a manifest-derived model-space
   version. Do not reuse an endpoint identity for a changed artifact or split active traffic
   between different model spaces. No API key is used. UI displays these settings read-only. Add the exact target model/dimension/version to deployment-owned `llmControl.embeddingCandidates` to allow its provider-card synthetic probe before cutover; this does not relax ordinary Draft/Publish baseline checks.
6. Run `deploy/embedding/benchmark.ts` with the application's `tsx` and a trusted registry file.
   It emits safe latency/failure metadata for 30 requests each at 1/8/16/32 inputs and mixed
   retrieval/worker load. Measure cold startup separately and record Cloud Run CPU, memory,
   instance count and queue latency. Run it from `examples/copilotkit` with `node --import tsx ../../deploy/embedding/benchmark.ts "$REGISTRY_FILE"`. Warm retrieval p95 must fit 80% of the existing retrieve
   deadline (currently default 750ms) with zero deadline failures. Do not raise budgets without
   latency evidence. Inputs retain 32 texts and 16KiB hard ceilings; this driver additionally
   uses conservative 8190 UTF-8 bytes/text and 32768 aggregate bytes including special-token
   allowance, while TEI enforces its exact 8192-token model limit with truncation disabled.

#### Preflight and cutover

Use the existing deployment procedure, backup/PITR check, versioned secrets and maintenance
identities. This is an explicit maintenance operation; normal Draft/Validate/Publish cannot
change the deployment baseline's dimension/version.

1. Apply pending additive migration 026 with the existing migrator/schema owner. Preserve all
   prior migration checksums. Prepare matching TS/Python approved policy and target Registry,
   preserving all non-embedding models, prompts and secret references. Keep old numeric config
   pins, artifact digests and immutable release IDs for recovery. Do not deploy consumers with
   incompatible policy while traffic remains admitted.
2. With `AGUI_LLM_ADMIN_DATABASE_URL` bound to the existing admin secret, run in
   `examples/copilotkit`:

   ```sh
   node --import tsx server/llm/control-cli.ts init-1024 "$RUNTIME_CONFIG"
   ```

   No `--apply` returns database-wide counts, actual column types, job states, historical pin
   count, active identity, draft conflict, fences and advisory-lock availability. It neither
   converts schema nor publishes. Also inspect migration ledger, actual constraints/indexes,
   source eligibility, worker leases, outbox/Cloud Tasks and live consumer config pins. The
   report is a point-in-time check, not proof that external writers have stopped.
3. Close execution/job admission using the existing deployment fence, pause schedules and queue
   consumption, isolate old Runtime/Worker traffic and drain all writers. Event jobs including
   completed jobs that could retain vector retries conservatively block the MVP; Dreaming
   pending/running/failed jobs block too. Reconcile separately with authorization; do not clear
   jobs or vectors to pass. Historical run pins remain immutable and old incompatible graph
   execution is rejected by the existing shared embedding lock and identity check.
4. Invoke the same command with `--apply`. It holds deployment serialization and embedding lock
   92017012, rechecks both fences, both empty vector tables and jobs, converts both columns to
   vector(1024), checks actual typmods, verifies approved self-hosted target and synthetic
   capability, then inserts a new immutable child release, updates Active/Draft and audits in
   one transaction. Unpublished draft conflicts abort; non-embedding tuning is preserved.
5. Deploy matching Runtime/Worker/Host numeric config secret versions together under the
   fence. Verify snapshots and Python policy parity before reopening traffic. A new empty
   deployment can bootstrap its approved release, then use `init-1024` under the fence.
6. For existing eligible source with empty derived indexes, use the existing ingestion CLI
   with explicit namespace and new managed release. `event-readiness` / `identity-readiness`
   report coverage. `maintenance-vectors` requires the admin binding and both closed fences,
   holds the shared embedding lock and rebuilds both Event and Wiki Identity indexes using
   existing index implementations. It does not rerun Parser or mutate source evidence.
   Repeat per namespace and verify eligible/ready/missing/stale/failed counts; do not claim
   completion on partial output. `identity-vectors` is also available for ordinary operation.
7. Reopen admission/consumption only after verification. Run Ingest, Retrieve and Dreaming
   smoke with an isolated namespace and representative Chinese/English cases, check ACLs and
   both index identities, then retain latency/cost evidence in the deployment report.

If any preflight, IAM, benchmark or compatibility condition fails, retain the existing Active
Release and stop production cutover. Nonempty migration and bulk reindex/reconcile are outside
this MVP. No destructive reset, vector padding or external-provider fallback is permitted.

#### Rollback

Before activation, keep the old service/Active Release. After an empty activation with no
new vectors, keep the maintenance fence closed and execute a separately reviewed additive
reverse schema/policy/identity migration plus compatible child release. No automatic reverse
DDL is provided or verified. Once 1024 vectors exist, pointer-only rollback is forbidden:
use a verified backup restoration or separately authorized derived-index rebuild preserving
non-vector data. Without an exercised recovery path, keep the fence closed and stop rollout.

### Ingest reliability / Inspector compatibility

When the reliability tables are absent, compare the source SQL with the ledger and apply
the pending additive reliability migration. Migration 020 adds
stage artifacts, durable stage call budgets, `needs_review`, a publication completion record,
and independent embedding status. It does not change graph identities or the existing
current vector space; 1024 conversion remains an explicit fenced operation.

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

### Graph Memory canonical Wiki knowledge cutover

Graph Memory uses the single pipeline in `docs/GRAPH_MEMORY_ARCHITECTURE.md`.
Runtime/Worker require additive migration `024_canonical_wiki_knowledge.sql`; no new
LLM task, vector space, provider configuration or Host envelope contract is introduced.
Event and identity vector contracts follow the active approved space; the self-hosted target is 1024 and requires the fenced initializer above. Keep Dreaming's current
`enabled` / `apply` values (default false). Do not edit old migrations, grant scripts,
published releases or existing source data.

This is a **SCHEMA_CHANGE / RUNTIME_ONLY** compatibility change: rebuild Runtime/Worker
and the migration Job image from the reviewed commit; rebuild frontend only when its
inputs differ. Host/task-contract redeployment is unnecessary when source comparison
proves it unchanged. Do not mix old writers with the new projection-only reader.

1. Inventory the actual migration ledger and aggregate Subject/Redirect/active Wiki counts.
   Confirm the target DB/namespace, preserve source/session/LLM/audit data, and retain the
   normal backups. This change does **not** authorize a Graph reset or GCP deployment.
2. Use existing maintenance controls to stop Graph ingress and retrieval, pause relevant
   deliveries, drain running writers/leases and stop old Runtime/Worker Graph work.
   Closing admission alone does not stop in-flight readers or workers.
3. Apply pending migrations with the existing schema-owner Runtime migration CLI. Migration
   024 adds only the canonical projection table, FK and digest/JSON constraints. Apply
   `deploy/gcp/canonical-wiki-grants.sql` as owner for the Runtime role. Historical grant
   scripts are immutable; do not rerun their retired-table grants against current schema.
4. Before reopening traffic, use the same target Runtime image and existing server-owned
   Ingest CLI config for each namespace. The config must point to the target database and
   object prefix (including any active deployment epoch). Example maintenance command:

   ```sh
   node --import tsx server/graph/ingest-cli.ts DATA_ROOT SERVER_CONFIG knowledge-repair OPTIONS_JSON
   ```

   The config's `namespace` selects scope. `OPTIONS_JSON` is a file containing
   `{"apply":false,"after":"","limit":128}`; omit it for dry-run defaults. Inspect counts
   first, then use `apply:true`, follow `next` cursors until null and repeat dry-run from
   the start. Roots commit independently with CAS, so the command is safely rerunnable.
   It performs no LLM calls, copies no old Markdown, and retains historical merge artifacts.
   Roots without fully proven live consolidated projections use deterministic evidence
   rebuilds; `deterministic` reports their count and summary may be absent until a later
   ordinary merge. Existing valid consolidated projections are preserved.
5. **Promotion gate:** across every batch/namespace, `failed=0`, `redirectedProjections=0`, `redirectedPages=0`,
   `deterministic=0` and `valid=eligible` on the final dry-run; all cursors must be exhausted.
   The checker verifies live evidence/ACLs and that the active page includes the current
   projection revision. Zero eligible data requires migration/readiness verification only.
   Missing/stale projections remain unreadable; never enable a legacy fallback to pass.
6. Switch Runtime/Worker together, verify readiness/grants, then run isolated ingest with
   Dreaming off, optional merge dry-run/apply, alias/no-event/as-of retrieval, source revoke,
   Undo and Explorer checks. Record the actual commit/image, schema head, writer downtime,
   aggregate backfill/repair counts and smoke evidence. Open admission only after success.

Source update/revoke invalidates affected projections and page pointers atomically, then
runs deterministic repair after the short mutation transaction. Object staging and raw
source/ACL validation run outside SQL locks, matching existing storage constraints. If
repair fails, the mutation remains committed and knowledge stays closed; a count-only
`canonical_knowledge_repair` diagnostic directs operators to the same `knowledge-repair`
command. No extra background system or surviving-source LLM reingest is introduced.
Undo restores independent roots; undo a later dependent flattened merge first when an
older decision no longer owns its redirects. No synthetic text with revoked or split
sources is reused.

On migration/backfill/verification failure keep maintenance in place, diagnose the failed
root/cursor and rerun the same repair. Prefer a forward fix; any rollback requires the
normal backup/compatibility review and a consistent writer/reader pair. Never delete raw
Graph data or reopen old writers against incomplete new projections to unblock promotion.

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

## Agentic Graph retrieval and Runtime tools

Host and Runtime use a signed, run-bound Runtime tool catalog. Ordinary turns do not
run a retrieve Planner or prefetch. `/recall <standalone query>` is the only deterministic
prefetch entry; `graph_memory_search` uses the same Canonical Retrieval pipeline. Tool
results are native Session snapshots, subject to native compaction; later revocation
blocks new retrieval/retry responses but does not erase historical messages or summaries.

This change requires coordinated Host/Runtime images/configuration and an additive schema
migration. It does not authorize a deployment or a Graph reset. During the existing fenced
maintenance window, drain active runs/jobs, apply pending Runtime migrations (including
`025_runtime_tools.sql`), and apply `deploy/gcp/runtime-tools-grants.sql` as schema owner.
Only Runtime needs invocation receipt writes; Host does not receive Graph/database write
permissions. Cloud must use PostgreSQL receipts; the in-process receipt store is solely for
single-process local development. Receipts expire after 24 hours and are pruned in bounded
batches during admission; a crashed in-flight invocation returns timeout/unavailable rather than
executing twice. Per-run admission serializes across instances; prefetch consumes the same
three-search budget. Never change immutable historical migrations or published releases.

Configure `allowedRuntimeTools: ["graph_memory_search"]` explicitly on each approved static
Bot or native Runtime management template. Omission denies tool exposure/execution. Existing
managed Bots inherit the current trusted template on registry refresh; removal revokes new
invocations even if a Host still holds an old catalog. Graph namespace ACLs remain in force.
Configure the matching Host `server.runtime_tools_url` / `runtime_tools_audience`, or those
fields on its management `ProvisionTemplate`, using the Runtime internal invoke URL and
service audience shown in the current examples. The Host uses its Bot bearer plus existing
Cloud Run OIDC identity headers. Preserve the existing Host→Runtime invoker IAM grant and
Runtime service-account allowlist. Never expose this route to browser-origin requests or
pass tool endpoints/credentials through model arguments. The catalog is delivered only via
signed Runtime→Host run metadata; there is no public catalog endpoint.

Run the existing fenced `llm/control-upgrade` maintenance command against the target source
before starting the new managed images: it creates a validated new release and migrates
active/draft prompt overrides, dropping both `v4-planner` and `retrieve-planner`. Historical
release rows and fingerprints remain unchanged. Old releases remain inspectable through
the historical upgrade reader; incompatible historical execution fails closed. Drain old
pinned executions before activation; no running call is switched to latest. Rebuild Host
with the source-generated `hermes_agui/core/llm_task_contract.json`. Start the matching
Host/Runtime versions before reopening traffic; an old Host rejects the new metadata and
must not be used as an automatic fallback. Verify a normal turn produces zero retrieval
stages, an autonomous call produces a native tool result, and a subsequent turn/restarted
native service replays that result without another search. No production provider cache
or latency claim follows from the hermetic tests.
