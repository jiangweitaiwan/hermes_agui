# Hermes AG-UI — Codex Deployment Protocol

## 1. Principles and scope

GitHub runs application CI; Codex performs an explicitly authorized deployment using native
GCP commands. Read Target → Discover → Compare → Plan → Test/Build → Apply → Verify → Report.
A healthy resource already satisfying desired state is SKIP: no build, revision/config/IAM
change, migration Job execution, release publication, repair or smoke write merely to replay
an upgrade. Preserve data, release/run pins, bot/thread/session settings and existing resources.

This document authorizes no production operation by itself. Routine steps within an already
authorized deployment need no repeated confirmation. Secret/IAM/infra changes, destructive
operations and embedding activation need their own explicit scope. No controller, condition
DSL, deployment journal, recovery state machine, generated credentials or GitHub CD is used.

## 2. Source of truth and state ownership

| Input | Authority and use |
|---|---|
| This protocol | Current general deployment procedure, updated in place |
| [Desired State](../deploy/gcp/deployment.state.json) + exact target source | Managed topology, compatibility/activation, required config and operation index |
| Observed State | Fresh GCP/DB/Vercel queries in this deployment, never copied into desired as an inventory |
| Indexed conditional operations | Detailed probes and necessary state conversion only |
| [Graph smoke](deployment/smoke/graph-memory.md) and target tests | Current affected functional verification |
| `docs/deployments/` | Immutable historical evidence only; never control/recovery inputs |
| Git history | Historical specifications; no historical upgrade chain is required |

Managed topology/config requirements are reconciled; preserved settings include numeric secret
pins, user config, scaling/IAM, delivery pauses and schedule policy unless a specific authorized
contract change requires otherwise. Unknown resources/fields are report-only, never deleted.
Missing desired activation is unresolved, not permission to choose a target. Private redacted
observations/plans may live in ignored `work/deployment/`; they are not an authoritative store.

## 3. Authentication and authorization

Use the environment OIDC GCP identity via ADC/gcloud: select `GCP` in `OIC_MANIFEST_PATH`
and preserve credential bindings. Verify the actual principal; do not assume a historical
service account. Never print tokens, credential files, DSNs, private evidence or secret values.
Use existing identities/roles; no service-account creation or login rotation for an image upgrade.

Read target environment values from Desired State (these exports select context, not proof
of existing resources):

```bash
export GCP_PROJECT=copilotkit-ag-ui GCP_REGION=asia-east1
export IMAGE_PREFIX=asia-east1-docker.pkg.dev/copilotkit-ag-ui/hermes
export BUILD_SOURCE_BUCKET=copilotkit-ag-ui-hermes-data
bash scripts/deploy/preflight.sh
```

Confirm required read-only inventory, registry reads, Cloud Build submission, Run service/job
updates/invocation, logging, Tasks/Scheduler and scoped secret access actually work. Do not
escalate IAM to bypass a denied probe. Resolve missing authorization before dependent writes.

## 4. Resolve target and test evidence

Resolve the authorized exact commit and latest requested branch with Git; confirm clean tree
and inspect applicable AGENTS.md. Read that commit's manifest, parsers, Dockerfiles, migrations,
grants, task contract and tests. Trusted Basic CI PASS for the exact source may be reused;
otherwise run `bash scripts/test.sh`. Follow current CI docs-only policy; JSON/specification
changes outside that policy do not become docs-only merely because no application logic changed.

Prepare an isolated PM environment and locked Node dependencies when needed:

```bash
export HERMES_HOME="$PWD/work/test-home" HERMES_RUNTIME_DIR="$PWD/work/test-tools"
python3 -m pm.build_env --source . --out "$PWD/work/test-env" \
  --extra agui --extra agui-cloud --group dev --group test
export HERMES_PYTHON="$PWD/work/test-env/bin/python"
(cd examples/copilotkit && npm ci --ignore-scripts --no-audit --no-fund)
```

Use disposable local pgvector PostgreSQL 17, user `hermes`, database `postgres`, loopback
port and an existing Unix socket directory under `/tmp/` or `/var/run/`
(the Python DB fixtures enforce these locations). Set `AGUI_LLM_TEST_ADMIN_URL`,
`HERMES_AGUI_TEST_DB_SOCKET`, `CI_EVIDENCE_DIR`. Never target Cloud SQL with tests.
`bash scripts/test.sh` is Basic CI; `bash scripts/acceptance.sh` is manual full acceptance
(including browser and dependency audits). Schema changes additionally need migration integrity
and disposable PG checks; major cross-component changes need affected integration/acceptance.
Use `scripts/run_tests.sh` for Python. The shared entry creates/drops its own
`agui_test_<uuid>` Node DB; the explicit local `postgres` connection remains administration-only
and URL query overrides are rejected. Old script aliases are application-only forwarders.
Skipped gates are not PASS.

## 5. Discover Observed State

Run preflight from the resolved target with explicit project/region. It is read-only and emits
selected metadata/secret **references**, not literal env. Privately inspect config content and
full native descriptions through approved access; never log secrets. Retain only redacted evidence.

| Scope | Required fresh evidence |
|---|---|
| Cloud Run | All services/revisions, actual serving digests and split traffic, candidate readiness, job templates/executions, service accounts, config mounts/env contracts/numeric pins, scaling/limits and IAM |
| Build/registry | Active/recent builds; selected Build source/status/substitutions/results, source identity, immutable digests and OCI revision/provenance |
| SQL | Both migration ledgers `name,sha256`, actual schema/constraints/indexes, effective table/function/role LOGIN privileges, Active Release/draft and task/model identity |
| Work/admission | Host admission/delivery fences, Runtime execution/job fences, active/pending/review jobs, leases, protected executions/pins, outbox/Tasks, queue/scheduler state/policy |
| Data | Aggregate bot/thread/graph/registry counts, namespace scope/ACL readiness and backup/PITR plus referenced object-generation recovery |
| Frontend | Connected Vercel project, deployed commit, public variables/backend URL, API compatibility |

For SQL use existing owner-approved bindings with read-only transactions, not migrator/apply:

```sql
BEGIN READ ONLY;
SELECT name,sha256 FROM hermes_agui_host_migrations.host ORDER BY name;
SELECT name,sha256 FROM hermes_agui_runtime_migrations.runtime ORDER BY name;
SELECT closed,deliveries_closed FROM hermes_agui_host.deployment_fence WHERE singleton;
SELECT closed,jobs_closed FROM hermes_agui_runtime.deployment_fence WHERE singleton;
SELECT a.scope,a.release_id,a.generation,r.release_fingerprint,r.task_fingerprint,r.model_fingerprint
FROM hermes_agui_runtime.llm_active_release a
JOIN hermes_agui_runtime.llm_releases r USING(scope,release_id);
COMMIT;
```

Query each DB separately when bindings differ. Check relation existence/permissions first;
absence/error/null is not a successful empty result. Compare tracked SQL filenames and SHA256
with ordered ledgers; unknown entries, gaps, null checksums or schema disagreement require
owner diagnosis. For schema/privileges use `to_regclass`, `pg_attribute`/`format_type`,
`pg_constraint`, `pg_indexes`, `has_schema_privilege`, `has_table_privilege` and
`has_function_privilege` for actual roles and source-defined objects. Inspect active jobs/runs
and ACL namespaces privately with bounded aggregate queries. Preflight alone cannot establish
DB, application readiness or config compatibility. Unknown fence owner/active operation blocks
writes; running queue/schedulers alone do not prove admission. Do not run competing deployers.

## 6. Resolve Desired State

Preserve the manifest's environment/images/services/jobs/database/configuration/delivery/frontend
mapping. Required secret resources do not dictate new versions: keep live numeric pins and
approved mounted config paths. Validate content against target Host/Runtime parsers and source
examples. Never treat examples as populated production config. Host jobs retain their one-shot
entrypoints and config mounts; Runtime/Worker retain production/require-existing-control and
worker flags, Tasks audience and token contracts. Inspect the migration Job's mounted owner
script, DSN references and image/tag assumptions independently before use.

Current compatibility is source-derived. Canonical projection-only knowledge and signed Runtime
tools require matched contracts/readiness. Actual Active Release and embedding identity come
from discovery. The manifest's 2048 baseline is the existing source compatibility expectation,
not an assertion about live schema or production inventory. BGE-M3/1024 is **candidate-disabled**;
candidate gates do not authorize activation or routine creation of candidate infrastructure.

Event-first Parser deployment requires a matched Host task contract and all Graph module
writers/readers (Runtime, Worker and actual scheduler/job images). The current Parser requires
`events/wikis/narratives` and event-bound State narrative refs; validator 3 and schema 2 are
incompatible with old Parser checkpoints/releases. Publish a new compatible release through
the existing control path; never mutate pinned historical snapshots. Old Parser candidates
need Regenerate, while compatible candidates can Revalidate without another model call.

Before switching Retrieve to `event-summary-v1`, use the existing maintenance fence/leases
and inventory every private/shared namespace, Event/source counts, active encoder fingerprint,
old/new keys, pending and historical embedding retry jobs and available capacity. Run the
existing `event-vectors` and `event-readiness` CLI per authorized namespace with its actual
encoder/dimension. Scans use bounded 4096-row keyset pages and 32-vector batches. Record
eligible/ready/missing/stale/failed per namespace, plus legacy-summary coverage classified
from publication/source artifact versions (absence of new provenance remains legacy/unknown).
Legacy backfill embeds existing summary text; it does not create a complete Event-first summary.
Do not reparse sources, delete old vectors or reset data as part of ordinary reindexing.
Open new Retrieve only when ready=eligible and missing=stale=0 throughout the intended scope,
failed work is resolved, and all serving readers/writers use the same profile and release.
Otherwise keep maintenance and report the incomplete namespace coverage. Rollback requires
old code/key coverage AND artifact/new-publication compatibility, not only changing a suffix.
No production deployment or coverage is implied by repository test results.

Keep Dreaming `enabled`/`apply`, provider tuning and published prompt/release pins. Managed
OpenRouter is conditional on approved config: use its dedicated `credentialSecret` resource and
capabilities; only management Runtime needs secretVersionAdder, approved consumers need
secretAccessor. IAM changes require authorization. No ambient-key fallback or new identity
framework. The source uses a 60-second process credential cache; validation/version reads go
directly to Secret Manager and in-flight runs may retain pinned credentials. See scoped
[LLM operations](llm-management-console-operations.md). Unresolved target choice is BLOCKED.

## 7. Compare and plan

Compare each managed resource against fresh actual state, keeping preserve/report-only fields.
Before production writes present target SHA, observed/desired evidence, resource-level
BUILD/REUSE/UPDATE/SKIP/MIGRATE/OPERATION/BLOCKED, reasons, test scope and acceptance gates,
operation decisions/order, dependencies, maintenance, extra authorization and unknowns.
This may be a short Markdown table or private working JSON, not a new permanent schema.

| Classification | Minimal action |
|---|---|
| NO_OP | All desired/healthy: SKIP builds, revisions, migration invocation, publication and delivery/IAM/secret changes; read-only verification/report only |
| FRONTEND_ONLY | Verify Vercel SHA/API; skip GCP only with full embedded asset/input compatibility evidence |
| HOST_ONLY | Update differing Host/Completion/Reconcile; prove Runtime compatibility |
| RUNTIME_ONLY | Update differing Runtime/Worker/migration Job image; prove Host compatibility; do not execute Job |
| BACKEND_FULL | Update only differing backend resources |
| CONFIG_CHANGE | Only differing managed configuration and affected consumers |
| SCHEMA_CHANGE | Only pending SQL/missing grants and compatible dependent rollout |
| INFRA_CHANGE | Only explicitly authorized resources |

Types may combine. Operation status is SATISFIED (proven postconditions → skip), REQUIRED
(supported difference → plan authorized procedure), BLOCKED (known failed prerequisite) or
UNKNOWN (insufficient evidence). UNKNOWN/BLOCKED forbid related mutation/promotion; stop the
whole deployment when shared dependencies cannot be excluded. Read only the manifest's probe
summary for satisfied operations. Load full runbooks for REQUIRED or blocker clarification;
never load historical reports/upgrade chains as control inputs.

## 8. Test and build

Derive complete transitive inputs at target and candidate source commits from
`deploy/gcp/cloudbuild.llm-images.yaml`, Dockerfiles, COPY/ADD contexts, ignore rules, locks,
base identities, PM inputs, shared contracts and registry source. Host packages Node contracts;
Runtime directory changes may affect Host. Runtime embeds frontend assets: frontend-only GCP
skip requires verified embedded/API compatibility, otherwise Runtime is affected. Current
source task packaging is a single contract; derive its fingerprint rather than copying history.
Documentation outside effective build inputs needs no image build. Unknown equivalence or
registry provenance requires build, even if image tags look current.

Commit reviewed changes first. The existing build archives tracked HEAD, computes source
identity, preserves executable/read permissions under restrictive umask, and never submits the
operator working directory:

```bash
bash scripts/deploy/build.sh
```

Use one committed source for both application images; keep Build ID and immutable
`image@sha256:...`. Reuse a digest only with trusted Build source/provenance, complete input
equivalence and applicable test evidence; tags alone are insufficient. The existing dual-image
build stays intact, but building both never implies updating every resource. Candidate embedding
has its own indexed gates/build definition; it is not a default third image build.

## 9. Database migration and standard rollout

First `python3 -m scripts.ci.migration_gate` verifies repository SQL integrity; it does not
establish live compatibility. Compare pending source SQL with ledger/schema, establish
backup/PITR and object-generation recovery, then use necessary fences/drain/pause for schema,
checkpoint, task or mixed-worker incompatibility. No-traffic candidates are not side-effect fences.

For an authorized incompatible change, after recording original control values/ownership,
the schema owner can close the existing fences in the appropriate DBs:

```sql
-- Host DB, only when Host admission/delivery must stop:
BEGIN;
UPDATE hermes_agui_host.deployment_fence SET closed=true,deliveries_closed=true WHERE singleton;
COMMIT;
-- Runtime DB, only when execution/Graph delivery must stop:
BEGIN;
UPDATE hermes_agui_runtime.deployment_fence SET closed=true,jobs_closed=true WHERE singleton;
COMMIT;
```

These are **writes**, never discovery probes. If one DB/control fails, keep the successful
fence closed and diagnose; do not assume a cross-DB atomic transition. Verify active runs,
Graph/Dreaming jobs and writer/reader leases have drained, including completion/publication
and embedding retries. Where delivery must pause, native commands are:

```bash
gcloud tasks queues pause "$QUEUE" --project="$GCP_PROJECT" --location="$GCP_REGION"
gcloud scheduler jobs pause "$SCHEDULER" --project="$GCP_PROJECT" --location="$GCP_REGION"
```

Do not overwrite preexisting pauses or unknown owners. Plan exact safe restoration to recorded
prior states only after postconditions; never issue an unconditional resume/open sequence.

The existing schema-owner migration commands remain:

```bash
python -m hermes_agui.storage.migrate
# from examples/copilotkit:
node --import tsx server/storage/migrate-cli.ts
```

Run through reviewed existing owner bindings/maintenance Job after inspecting its actual command
and mounted script. Neither command is a read-only probe. They apply only pending source SQL
and preserve immutable history. No migration invocation when ledger/schema/grants already match.
Legacy ledger adoption/null checksum handling requires verified owner review through existing
migrator checks, never manual history fabrication or assuming a fresh DB.

**Supported source boundary:** pending single-pipeline cleanup SQL refuses retired nonempty
vectors, legacy compiler generations and state/self-loop edges. Read pending SQL guards and
probe actual data first. Such source states are BLOCKED / needs review, not authorization for
the reset tool mentioned in SQL. No non-destructive conversion is proven here. Preserve data;
request a separately reviewed migration strategy. Historical SQL/checksums are never edited.

Apply only missing effective privileges for current schema/consumers. Historical
`database-grants.sql` still mentions retired tables; do **not** replay it wholesale after cleanup.
Derive owner-reviewed GRANT statements for existing objects from current schema and callers;
retain Host grants, ingest artifact/call-budget privileges, LLM control and event-delivery
functions, canonical table and receipt grants as applicable. Host's optional
`AGUI_APPLY_DATABASE_GRANTS=true` path filters Host statements; it is not a Runtime grants tool.
Verify role LOGIN and effective privileges afterward. Migration does not imply data repair,
config activation or release publication; decide each separately via the index.
For pending event-membership/evidence schema, drain old writers and retain immutable evidence
grants, outbox/Tasks and ACLs; never guess historical multi-source membership, reingest history
or delete old keys to satisfy migration.

For compatible image-only differences use native commands with explicit context, keeping all
other settings:

```bash
gcloud run services update "$SERVICE" --image="$IMAGE_DIGEST" --project="$GCP_PROJECT" --region="$GCP_REGION" --no-traffic --tag=codex-candidate
# after readiness, compatibility and relevant health verification:
gcloud run services update-traffic "$SERVICE" --to-revisions="$REVISION=100" --project="$GCP_PROJECT" --region="$GCP_REGION"
# only when this Job's template image differs; execution is a separate decision:
gcloud run jobs update "$JOB" --image="$IMAGE_DIGEST" --project="$GCP_PROJECT" --region="$GCP_REGION"
```

Use resolved `image@sha256:...`, not a mutable tag. Compatible order: Runtime, verify existing
Active Release, then Host/Worker; update differing Completion/Reconcile/migration Job templates
only. Conditional operations can require matched consumers under maintenance before promotion.
Do not rewrite split traffic without authorized target intent. Runtime/Worker tagged health
uses canonical audience. Host's exact hostname allowlist rejects tagged hostnames with HTTP 400;
verify Ready/startup and expected rejection there, then canonical `/health` immediately after
promotion. Never broaden allowlists to pass a probe. Preserve scheduling/event-driven policy;
Host completion flag remains absent/disabled unless explicitly configured. Where session smoke
needs completion, invoke the existing completion Job only with authorization and verify terminal
success; no schedule change is required.

Vercel production frontend is separate from Cloud Run. Desired branch `main` auto-deploys:
verify the connected project, deployed exact commit, public variables/backend URL and API
compatibility. `npm run build` proves only local build. Missing access/linkage/evidence means
frontend deployment NOT_COMPLETED. Never add backend credentials to public Vite variables.

## 10. Conditional operations and dependency ordering

The manifest is the sole operation index; detailed probes/procedures/postconditions are in
its referenced runbooks. First inspect each index summary; do not replay operations because
of a version number, pending migration name or old report. Evaluate after prerequisite schema
probes; only REQUIRED or unresolved operations enter context. SATISFIED operations stay skipped.

Order required actions by actual dependencies: authorize/backup/fence/drain → pending schema
and current grants → necessary control/config conversion → canonical/index readiness → matched
consumers → functional verification → safe reopen. The index's phases are boundaries, not an
execution engine; empty `dependencies` means no unconditional operation-to-operation dependency.
If a readiness CLI requires a compatible managed release, resolve the independently required
release conversion first under fences and repeat discovery. An approved embedding activation
must precede final consumer policy/index verification; it never follows automatically from a
candidate service definition. Resolve combined-operation compatibility in the concrete plan;
unknown/shared dependency or incompatible mixed state stops promotion.

## 11. Rediscover and verify

Requery serving digests/traffic/Ready, actual config refs/pins, ledger/checksums/schema/grants,
release compatibility, operation postconditions, fences/leases/jobs and aggregate data counts.
Check real authenticated Runtime/Host `/health`, Host↔Runtime communication, SQL, registry,
bot/thread APIs, related background errors and frontend API compatibility. HTTP 200 alone is
insufficient. For necessary authorized Job invocation verify terminal conditions/errors;
updating a Job template or triggering it is not execution success. Compare queue/scheduler
state and any deliberately changed controls with preserved starting values.

Run affected [Graph smoke](deployment/smoke/graph-memory.md) and source tests plus necessary
cross-component regression. Use isolated bot/thread/namespace for authorized LLM/ingest writes;
no new production session for a no-op. Preserve historical artifacts and raw knowledge; clean
only explicitly authorized test data. Missing necessary live checks, mocks or skipped gates
are NOT_COMPLETED, never PASS. Real provider/IAM checks are separate from hermetic tests.

## 12. Failure handling and interruption

Test/preflight failure stops before writes; build failure requires Build diagnosis. Migration
failure requires actual ledger/schema inspection, not history repair. Candidate/smoke failure
stops promotion; keep required maintenance. Only restore controls this deployment demonstrably
changed and that are proven safe; preserve preexisting pauses. With unknown ownership stop.
Owner-reviewed maintenance uses the existing Host `closed,deliveries_closed` and Runtime
`closed,jobs_closed` fence rows; application roles cannot open them. Pause affected queue and
schedulers via native commands only within scope, and drain actual work before incompatible
writes. A closed admission fence does not stop all in-flight readers/writers.

After interruption reread target/desired and rediscover live state; never resume from a report
or journal. Proven matching builds → REUSE; healthy updated Runtime → SKIP; differing compatible
Worker → UPDATE; matching ledger/schema/grants → SKIP migration; incomplete projection readiness
→ required repair. Unknown fence/ledger/probe or partial incompatible cutover → BLOCKED until
diagnosed with relevant read-only probes. Never blindly resume delivery or repeat publication.

Native revision rollback is allowed only with verified old code against **current** schema,
config, release/pins, tools and task contracts. Prefer forward fix after additive changes.
No automatic schema downgrade, destructive cleanup or DB/object restore. Nonempty 1024 vectors
forbid pointer-only embedding rollback; follow the indexed operation's recovery limits.

## 13. Deployment reports

For an **actual** deployment create a new timestamped JSON in `docs/deployments/`; never overwrite
history or fabricate a live report for specification work. Status: DEPLOYED, NO_CHANGE, FAILED
or NOT_COMPLETED. Include targetSha/time/types, built/reused immutable digests and provenance/test
evidence, observed/desired resource actions, updatedResources, migration/config/operation
results/order, skipReasons, revisions/traffic/ledger checksums, preserved controls, CI/health/
smoke status and limitations. No credentials, DSNs, raw artifacts or secret values. The next
deployment uses fresh discovery, not this report as an upgrade/recovery input.

## 14. Fresh installation

Separate explicit scope from image upgrade. Provision SQL/pgvector, registry, storage, dedicated
application roles and owner bindings, secrets, service IAM, Tasks/Scheduler from reviewed
`deploy/gcp/` examples; validate actual target context and capacity. Run both migrators and
current effective grants. Initialize empty managed control on Runtime first; Host/Worker readers
start only after verified compatible Active Release. In an explicitly authorized **empty**
control plane, the source initialization command from `examples/copilotkit` is:

```bash
node --import tsx server/llm/control-cli.ts bootstrap "$RUNTIME_CONFIG" --apply
```

Use reviewed private config/admin bindings; this is a write, not an image-upgrade probe. Existing releases/drafts are untouched.
Optional event-driven examples are not default image-upgrade actions. Do not run removed GitHub
bootstrap/credential installers or historical reset/generation tools against existing databases.

## 15. Specification maintenance

| Change | Update in place |
|---|---|
| Ordinary app feature without deployment contract impact | No deployment spec update |
| Additive schema | New immutable SQL and current migration/grants/tests; no historical chapter |
| Managed topology/config/secret refs | Desired State and relevant templates |
| Special state conversion | Independent operation and manifest reference/probe |
| Current architecture/validation | Compatibility and affected smoke; remove obsolete rules |
| General procedure | This protocol's existing section |
| Actual deployment | New historical evidence report |

Derive SQL inventories/build inputs/task fingerprints/model identities from target source,
not duplicated constants. Keep operations while supported older source states need conversion;
completed postconditions skip them. Remove operations/references only when functionality is
retired, generic procedure replaces them or older sources are explicitly unsupported. Unknown
source completion cannot justify removal. Check consumers and links when changing manifest
schema (v2 is declarative human/Codex input, not a runtime state manager). Never append version
upgrade sections, maintain a second manual current-state authority or substitute reports for
live discovery. Check every architecture refactor for obsolete compatibility/smoke rules.
