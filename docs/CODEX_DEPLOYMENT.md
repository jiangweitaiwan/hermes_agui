# Hermes AG-UI — Codex Deployment Guide

## 1. Deployment Principles

GitHub runs application CI; Codex performs an explicitly authorized deployment using native
GCP commands. Preserve data, registry releases, bot settings and existing infrastructure.
No deployment journal, GitHub Run ID, generated credentials or recovery operation is an
input to this procedure. Reports are evidence only. Never reset production data or delete
infrastructure without explicit authorization. Read this guide before each deployment.

## 2. Environment and GCP Topology

Verified read-only on 2026-12-12 (recheck live state before use):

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
Runtime and Worker use `hermes-runtime-config` version 10. Host uses
`hermes-host-config` version 6; existing host Jobs have version 5. Inspect mounts rather
than assuming every historical volume is active. Do not replace these configs with examples.

Current database references are version 2: `hermes-host-dsn`, `hermes-runtime-dsn`,
`hermes-llm-runtime-dsn`, `hermes-llm-admin-dsn`, `hermes-llm-reader-dsn`,
`hermes-llm-host-reader-dsn`. Shared version 1 references: `hermes-bot-credential-seed`,
`hermes-host-management-token`, `hermes-graph-completion-token`, `hermes-worker-token`,
`hermes-delegation-token`. Inspect actual consumer references before updating anything.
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
acceptance. The old script names forward to these application-only entry points. Tests must pass before
production deployment. Never point these tests at Cloud SQL. Full acceptance includes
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
4. Inspect old journal storage if present; resolve actual maintenance effects before writing.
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
`image@sha256:...` references. An existing digest may be reused only with verified source
commit provenance. No GitHub artifacts or release manifest are needed.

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

Use a dedicated test bot/thread/namespace for actual LLM/ingest writes. Follow the six
Graph Ingest scenarios in the root `CODEX_DEPLOYMENT.md` (Graph Memory Ingest Simplification
MVP). Preserve old artifacts; never relabel historical results or bulk regenerate production
memory. Record which scenarios were actually run and any unverified cases.

## 13. Rollback and Failure Handling

Test/preflight failure: stop before production writes. Build failure: inspect Cloud Build.
Migration failure: stop and inspect actual ledger/schema. Candidate/smoke failure: stop
traffic changes, inspect logs. Use native Run revision traffic rollback only after verifying
old code against current schema, config, pinned releases and task contracts. No automatic
schema downgrade, backup restore, or destructive cleanup. Prefer a forward fix after 020.
Reports use DEPLOYED, FAILED or NOT_COMPLETED and list limitations explicitly.

## 14. Fresh Installation

Not part of an image upgrade. Provision SQL/pgvector, registry, storage, dedicated application
roles and owner credentials, secrets, service IAM, Tasks and Scheduler from reviewed examples
in `deploy/gcp/`. Run both migrators and grants. Initialize managed Runtime first, then Host
and Worker. The old GitHub/clean bootstrap setup scripts and owner credential installers are removed.
Provision the reviewed native GCP resources and dedicated SQL roles explicitly; never run
historical reset/generation commands against an existing database. The retained event-driven
setup examples are optional configuration, not part of an image-only upgrade.

## 15. Version-specific Deployment Requirements

### Graph Memory Ingest Simplification MVP (12c02af, included in 6e6335e)

- Image-only upgrade of Host, Runtime/Worker and frontend; migration 020 must already exist.
- No new secrets, env/config, GCP resources, credential rotation, vector changes or backfill.
- Cloud Build schema validation uses the same pinned pgvector PG17 image as CI.
- Host startup accepts the source-owned compatible fingerprint list (configuration cannot
  supply that field). Host build includes current and previous explicit task fingerprints. Keep existing published
  releases and prompts pinned; deterministic Matcher does not call its deprecated provider.
- Parser/Relations, Inspector, assistant_unverified ACL, revalidation and checkpoint resume
  require the root deployment supplement's isolated smoke tests.
- Old Validator 1 / matcher checkpoints invalidate downstream work; retain raw artifacts.

### CI/CD simplification cleanup

- No schema, config, role, secret, provider, queue or scheduler changes are required.
- Old deployment-only CLI modules are removed from the Runtime image; application migration,
  registry upgrade, maintenance fences, epoch checks and completion/retry paths remain.
- Cloud Build now validates both real migration entry points in disposable pgvector PG17,
  without generating the removed preparation engine's schema catalog.
- Basic CI is `ci.yml` (push/PR/manual), full acceptance remains manual. Neither workflow
  authenticates to GCP. Deployment images continue to come from Codex/Cloud Build.

## 16. Deployment Change Log

- 2026-12-12: Independent Codex path and live topology inventory added. Reviewed additive
  migration-020 artifact/budget grants and refreshed their stale integrity checksum;
  historical migration SQL was not modified. Deployment acceptance is recorded separately
  in `CICD_SIMPLIFICATION_REPORT.md`; this guide is not a success assertion.

- 2026-12-12: Phase 3 independently deployed source `74ba862a203b9b7cc300edb506108adba7f2be9f`,
  Cloud Build `692ac468-a48d-4cc2-9aa2-2f5a6eaf0022`. Host/Runtime/Worker and all three
  existing Jobs updated by digest. No migrations, role changes or secret/config changes.
  Actual Doc + Session ingestion, embeddings, ACL, canonical health and background Jobs
  passed; see `deployments/2026-12-12-phase3.json`.

- 2026-12-12: Final cleanup backend source `397b8b4` deployed via Cloud Build
  `f6556f88-8765-42d7-91bc-8f3a226b088c`; see final report for digests/revisions.
  Temporary candidate tags removed. The old mounted maintenance script's smoke mode
  references the retired ingest-candidate tag: use canonical health/API checks above;
  retain its status/migration operations. Frontend-only Inspector normalizedOutput fix
  ships through Vercel on main; no additional GCP build or migration is required.
