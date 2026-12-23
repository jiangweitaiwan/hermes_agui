# Embedding 1024 candidate validation and conditional cutover

## Purpose and activation boundary

Separate candidate verification from activation of the database-wide embedding space.
The desired manifest preserves the existing active space. The reported deployment baseline
is context, not live evidence. Discover and verify the actual active identity/dimension;
if it disagrees with the expected contract, block affected promotion for owner resolution.
No routine reconciliation may create a candidate service, change IAM or activate 1024
without the corresponding explicit authorization. Passing candidate tests alone is not
activation approval. The procedure below is available only within an approved scope.

## Applicability, decision and skip

| Status | Read-only evidence / decision |
|---|---|
| SATISFIED | Verified existing approved active space agrees with current desired/source contract; no new activation requested. Or an explicitly approved target already has matching serving digest/model identity, policy, columns/constraints/indexes, Active Release, both index identities and complete readiness. Skip initializer/publication/DDL, even if vectors now exist. |
| REQUIRED | Explicit activation target and approval exist, identity/schema differ, and **all** candidate, empty-space, recovery, configuration and drain preconditions below are proven. |
| BLOCKED | Vectors/jobs or incompatible executions remain, draft conflicts, IAM/offline/benchmark failure, unsupported source state or missing authorization. Do not clear data or publish. |
| UNKNOWN | Any missing probe/access, null identity, unverified model/image, serving split, incomplete namespace inventory or recovery evidence. No cutover/promotion. |

Check the completed-target branch first. Empty vectors/jobs are a prerequisite for a
**new** cutover, not a reason to reject or reinitialize a correctly active nonempty space.
Migration 026 being present is not proof of activation.

## Read-only probes

Run protocol discovery first, including ledgers/checksums, schema/grants, serving traffic
and private config pins. With target dependencies, candidate Runtime config in a private
file and the existing admin binding, from `examples/copilotkit`:

```sh
node --import tsx server/llm/control-cli.ts init-1024 "$RUNTIME_CONFIG"
```

Without `--apply` this calls `embedding_preflight_1024()` after read-only readiness checks.
It reports counts, columns, indexes, constraints, job states/leases, historical pins,
active identity, draft conflicts, fences and point-in-time advisory-lock availability.
It acquires a transaction-scoped probe lock but does not change data/schema/releases.
Absent migration/function/access is UNKNOWN or a pending schema prerequisite, never success.
Compare the report with target `model-manifest.json`, actual serving digest, config/policy
and Python contract privately. `event-readiness` and `identity-readiness` use the scoped
Ingest CLI shown in [canonical repair](canonical-wiki-repair.md), with the corresponding
command name and **no** write command. Exhaust inventory across namespaces; inspect
eligible/ready/missing/stale and failures. Retain only redacted aggregate evidence.

## Preconditions

Explicit candidate infrastructure/IAM authorization and separate activation approval;
verified backup/PITR and object-generation recovery; source-compatible ledger/schema/grants;
matching TS/Python target policy and numeric secret pins; ownership of maintenance controls;
closed Host admission/delivery and Runtime execution/job fences, paused relevant delivery,
no old readers/writers/leases, and verified candidate gates. Preserve non-embedding tuning,
source evidence, ACLs, releases, audit and historical pins. If these cannot be proven, stop.

## Source-defined procedure


The candidate target is `BAAI/bge-m3`, 1024 dense dimensions, CLS pooling, L2 normalization,
no truncation, served by TEI CPU 1.8. The immutable base image and model revision/file checksums
are in `deploy/embedding/Dockerfile` and `model-manifest.json`. The official pinned model supplies
`pytorch_model.bin`; TEI Candle supports this format. No conversion or runtime download is needed.
The two retained vector columns created by 021/022 are **jsonb** before cutover; the retired
019 columns were vector(2048). Do not infer the live column types from old deployment reports.
Migration 026 installs a fenced conversion capability and identity guard without changing
existing column types, policy, vectors or Active Release.

## Build and candidate verification

1. Submit `deploy/embedding/cloudbuild.yaml` from a clean archive of the exact committed target (as for the application build), with `_IMAGE` set to an
   Artifact Registry tag, then resolve and retain the resulting immutable image digest. Build
   downloads public weights at the fixed revision and verifies every file checksum. For example,
   `gcloud builds submit "$TRACKED_SOURCE_DIR" --project "$GCP_PROJECT" --config deploy/embedding/cloudbuild.yaml --substitutions "_IMAGE=$EMBEDDING_IMAGE_TAG"`.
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
   `roles/run.invoker`. Inspect the service IAM policy and flag public invocation grants as BLOCKED until an explicitly authorized IAM correction;
   do not change IAM as part of an image upgrade. Keep the dedicated TEI SA without SQL or Secret Manager access. Verify both allowed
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

## Preflight and cutover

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

## Rollback

Before activation, keep the old service/Active Release. After an empty activation with no
new vectors, keep the maintenance fence closed and require a separately reviewed and authorized
reverse schema/policy/identity migration plus compatible child release. No automatic reverse
DDL is provided or verified. Once 1024 vectors exist, pointer-only rollback is forbidden:
use a verified backup restoration or separately authorized derived-index rebuild preserving
non-vector data. Without an exercised recovery path, keep the fence closed and stop rollout.


## Interruption and verification

Before apply, rediscover and retain the existing release if any gate fails. Apply is one
transaction for schema/identity/release changes, but a lost response is **unknown**, not
permission to rerun: inspect columns/constraints, Active/Draft, audit and consumer pins.
If committed, complete only remaining compatible consumers/index readiness under fences;
if rolled back, resolve blockers before a separately justified apply. Mixed policy/schema
or unknown fence owner remains BLOCKED. Recheck serving IAM, immutable identity, both
index readiness reports and affected [Graph smoke](../smoke/graph-memory.md) before reopening
only controls deliberately changed and proven safe. Missing live evidence is NOT_COMPLETED.

Source: `server/llm/empty-dimension-init.ts`, `control-cli.ts`, migration
`026_self_hosted_embedding.sql`, `server/graph/ingest-cli.ts` under `examples/copilotkit/`,
and `deploy/embedding/`. No nonempty-space conversion or automatic reverse DDL is supported.
