# Self-hosted Embedding MVP — Implementation Report

## Scope and release status

Base: `b52baf57451d8b0ea0f2e7ab52907996417e97e2` (`main`, verified against origin before implementation).
This change implements the candidate provider and a controlled empty-space cutover capability.
**Production activation is blocked pending real service, IAM, model, performance and database preflight evidence.**
No production service, secret, Active Release, source evidence, vector, job or database was modified.
Implementation commit: `533b8fa3bf6f42ba0d4fc843e5cc36072666aaeb`. This report is committed separately.

| Part | Implementation | Verification / remaining gate |
|---|---|---|
| 1: TEI | Fixed CPU image, fixed official model revision/checksums, build-only downloader, offline final image, Cloud Build definition, private-service template, offline smoke and synthetic benchmark tools | Official CPU image pulled and CLI flags verified. Final model image build, offline inference, 3 cold starts and warm/mixed benchmark **not executed** |
| 2: Client / Registry | ADC ID token client cache; bounded transport/retries; endpoint/audience approval; normalized 1024 vectors; immutable semantic fingerprint; TS/Python schema and native-route rejection | Client, managed pin and bilingual Registry/Snapshot tests pass |
| 3: Management | Read-only IAM/artifact details; approved pre-cutover synthetic candidate probe; existing Validate/Publish gate preserved; validation probes active candidate without DB vectors | API candidate test passes; frontend builds; no live browser/service validation |
| 4: Cutover | Additive 026, read-only preflight, fenced atomic empty-space conversion/publication, both-index maintenance reindex and coverage output | Disposable PostgreSQL tests pass; no production cutover or nonempty migration performed |

## Artifact identity and important source findings

- TEI: `ghcr.io/huggingface/text-embeddings-inference:cpu-1.8@sha256:8de25e75ce39617f17f2f6c77d60a4f75b65e779ed5005420eb1400072a15c1c`.
- Model: `BAAI/bge-m3`, revision `5617a9f61b028005a4858fdac845db406aefb181`, model-card license MIT.
- Canonical model-manifest SHA256: `41d3d442219a085019b902104c03af35ea1d07755108af3d5bfc4d969333863f`.
- The pinned official repository supplies `pytorch_model.bin`, not `model.safetensors`.
  TEI 1.8 Candle source supports this file and RoBERTa/XLM-RoBERTa loading. Runtime output remains unverified.
- Dense/CLS, explicit normalize=true and truncate=false; 1024 dimensions, norm tolerance 0.001.
- Client bounds: 32 inputs, conservative 8190 UTF-8 bytes/input and 32768 aggregate bytes including special-token allowance.
  This tightens the existing 16KiB ceiling to conservatively enforce token/batch budgets without modifying source text.
- Serving `inferenceRevision` must be the **built final image digest**, not the TEI base-image digest.
  No final serving image digest exists from this session; no production endpoint is claimed.
- Source migrations 021/022 create the retained Event and Wiki Identity vectors as **jsonb**.
  Migration 019's vector(2048) columns belonged to retired tables dropped by 023. The old runbook's
  claim that retained tables already had vector(2048) was corrected using source evidence.

## Change inventory

- `deploy/embedding/`: Dockerfile, verified model manifest/downloader, Cloud Build, Cloud Run template,
  offline smoke runner and synthetic benchmark.
- `server/llm/providers/self-hosted.ts`: ID tokens, deadline, input/output validation, semantic identity.
- TS `config.ts` / Python `llm_registry.py`: embedding-only driver and parity validation.
- `client.ts`: existing managed pin and ObservedEncoder factory integration; no fallback to external embeddings.
- `self-hosted-validation.ts`, `control-api.ts`, `control-store.ts`, `LLMManagement.tsx`:
  synthetic capability validation, pre-cutover approved candidate probe and safe UI metadata/errors.
- `026_self_hosted_embedding.sql`: install-only migration, controlled schema conversion, retained identity guards,
  conservative job blockers and safe database-wide preflight.
- `empty-dimension-init.ts` / `control-cli.ts`: replace executable init-2048 path with init-1024;
  atomic conversion/child release/draft/audit; preserve unrelated model tuning and prompts.
- `ingest-cli.ts`: Wiki Identity coverage/reindex plus authorized fenced maintenance of both indexes;
  pin active release, preserve provenance and return partial failures with nonzero exit status.
- SQLite schema: validate array length against dimension. Local static encoders retain their existing
  per-space dimensions; the self-hosted Registry/Encoder enforces 1024 on both backends.
- Deployment desired state/runbook: distinguish candidate service/target space from unverified live state.
- Tests: self-hosted client/Registry/management/pins, Graph integration and PostgreSQL initialization/identity guards.

## Safety and migration behavior

Migration 026 does not convert or clear live vectors at migration-application time. Only the
`init-1024 --apply` maintenance path converts both empty retained tables to vector(1024), under
closed execution/job fences and embedding lock 92017012. Schema conversion, capability probe,
immutable child release, active pointer, draft and audit share a transaction; failed probe rolls back DDL.
Unpublished draft differences stop initialization. Non-embedding choices and timeouts are preserved.

The MVP conservatively blocks all non-cancelled Graph jobs, including completed jobs with possible
embedding retries; Dreaming pending/running/failed jobs also block. Existing release pins are never rewritten.
Historical incompatible graph executions fail the existing active-space check. No bulk job reconcile,
dual-space migration, automatic reverse DDL, destructive reset, vector padding or source rewrite is provided.
`maintenance-vectors` uses existing index implementations and requires the admin binding and both fences;
its lock ordering follows deployment serialization before shared embedding execution.

## Local validation

All PostgreSQL work used a disposable localhost pgvector database, never Cloud SQL.

- `npm run build`: passed; final rerun status is recorded in the validation addendum below.
- TypeScript `tsc --noEmit`: passed after client, management, migration and maintenance changes.
- Self-hosted tests: **19 passed**, including full Python/TS Snapshot/fingerprint parity,
  native-route rejection, no token acquisition after abort, token deadline, 401/403 no retry,
  bounded 429/503 retry, invalid vectors, pinned execution and approved pre-cutover candidate probe.
- Graph integration: **1 passed**; Event indexing, narrative query and Wiki Identity share the
  self-hosted fingerprint and 1024 output; service failure preserves existing index readiness.
- PostgreSQL dimension/initialization: **2 passed** (historical 019 behavior plus new target).
  New target verifies closed fence, probe failure rollback to jsonb, both vector(1024) columns,
  idempotent initialization, preflight, actual valid Event insert, foreign fingerprint rejection,
  nonempty preservation and timeout-only identity compatibility. The capability network is mocked in DB tests.
- Python targeted Registry/Managed Release via `scripts/run_tests.sh`: **17 passed** across 2 files.
- Migration integrity gate: passed; historical SQL/grants unchanged and new migration appends as 026.
- First broad Node run: 231 passed, 52 skipped, 2 timeout failures under concurrent setup/build load.
  Both failing files then passed in a single-worker targeted rerun (3 tests). No test timeout was edited.
  Final broad run and final build results appear in the addendum below.
- No real browser, GCS, Cloud IAM or model-backed acceptance result is asserted.

## Live preflight, coverage and performance

| Evidence | Result |
|---|---|
| Production Event / Wiki vector counts, typmods, indexes/constraints | Not queried |
| Production Graph/Dreaming jobs, leases, Cloud Tasks/outbox, admission | Not queried |
| Active release / draft / numeric config secret pins / migration ledger | Not queried |
| PITR / restore checkpoint / rollback exercise | Not verified |
| Eligible/ready/missing/stale/failed source coverage across namespaces | Not queried |
| Allowed/denied IAM callers, wrong audience | Not tested live |
| Final model image / offline startup / loaded model identity | Not built/tested |
| Three cold starts / readiness budget | Not measured |
| Warm 30-request p50/p95, batches 8/16/32, mixed-load contention | Not measured |
| CPU / memory / queue / instance count / cost | Not measured |

The environment has a roughly 8GiB writable filesystem and rootless Docker's vfs driver.
Pulling TEI plus the PostgreSQL test image exhausted storage (`no space left on device`). The TEI
image pulled for CLI inspection was removed to finish PostgreSQL validation. Packaging the weights
and exercising the final image requires a larger build/test machine; the Cloud Build definition
requests a 100GiB worker disk. No production deployment was attempted as a substitute for local evidence.

Resource values (4 CPU, 8GiB, min=1/max=2, concurrency=4, request billing, startup boost) are initial
settings, not measured capacity. min=1 has idle cost and does not guarantee zero cold starts.
Keep the current Active Release until actual warm p95 meets 80% of the retrieve outer deadline,
no deadline failures occur, cold starts fit the startup probe budget, IAM/offline checks pass,
and real database preflight plus tested rollback prerequisites permit cutover.

The runbook documents build, candidate approval/probe, fence/drain, dry-run/apply, both-index
maintenance and rollback gates. A post-write rollback requires a verified backup or separately
authorized derived-index rebuild; pointer-only reversal to 2048 is forbidden.

## Final validation addendum

- Final `npm run build`: passed (Vite build 1m19s, existing bundle-size warnings only).
- Final `tsc --noEmit`: passed, including the maintenance lock-order change and new tests.
- Final PostgreSQL run after preflight index/constraint/lease metadata additions: 2/2 passed.
- Final broad single-worker Node run: **234 passed, 52 skipped, 1 timeout** in the CLI subprocess
  scenario while a frontend build was also running. This is not reported as a wholly green suite.
- That CLI file was then run alone, with its original unchanged 60-second timeout: **1/1 passed**,
  approximately 20.4 seconds. The earlier Graph E2E timeout also passed on isolated rerun.
- The added three-pipeline self-hosted Graph test ran separately: **1/1 passed**.
- Self-hosted Client/Registry/Management file: **19/19 passed**.
- Python Registry/Managed Release: **17/17 passed** through the required runner.
- Migration integrity, JSON/YAML parsing, Python helper syntax and `git diff --check`: passed.

Git delivery does not remove the production readiness gates listed above. Live GCP/Cloud SQL
preflight, real IAM, final image build/offline inference, cold/warm/mixed-load benchmarks and
rollback verification remain unexecuted. No real p50/p95, cost, coverage or active release is invented.
