# Cloud Run deployment package

Current deployment: [Codex Deployment Guide](../../docs/CODEX_DEPLOYMENT.md).
GitHub runs `scripts/test.sh`; authorized Codex operations build tracked source in Cloud Build
and update existing Cloud Run resources by immutable digest. Full acceptance is manual.

Desired topology/contracts: [deployment.state.json](deployment.state.json).
The examples below support fresh installation and contract review; they are not live config.
For implementation changes follow [Deployment change workflow](../../docs/deployment/CHANGE_WORKFLOW.md)
and inspect the latest [deployment reports](../../docs/deployments/README.md) before editing
the manifest. Its `releaseNote` points to the version-specific explanation; its operation
index points to reusable methods. The protocol loads only applicable operations. Current
[Graph smoke](../../docs/deployment/smoke/graph-memory.md) defines affected verification.
Historical reports and examples are never live state or execution instructions.

| Artifact | Consumer |
|---|---|
| `host.example.yaml` | Host `--bots-config` parser |
| `runtime.example.json` | Runtime and Worker `AGUI_BOTS_CONFIG` / bootstrap |
| `host.env.example` | Host and Host one-shot jobs |
| `runtime.env.example` / `worker.env.example` | Node Runtime / Worker |
| `frontend.env.example` | Vercel Vite build; public values only |
| `database-grants.sql` | Schema owner, after required source migrations |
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
For a legacy database without a ledger, stop and inspect existing schema with its owner;
use the existing migrators' legacy-history checks only after verification, never assume a fresh DB.

Runtime commits a job and delivery row before best-effort Tasks enqueue. Scheduler retries pending or expired jobs;
DB claim tokens and fencing decide publication. Task creation ACK loss can produce duplicates. Terminal failed/cancelled
jobs are acknowledged because their reason is persisted. An administrator can inspect a failed job and reset its
state/attempt/availability for a deliberate retry; do not replay external tool side effects automatically.
Scheduler must invoke Worker reconciliation and the independent Host completion/reconcile jobs. No reliability
claim depends on post-response timers or SIGTERM delivery. The compiler stops before the configured task deadline;
long work needs chunking or a separate Jobs design.

Never print environment dumps, tokens, service credentials, prompt bodies or connection URLs in logs. Restrict log
access and inspect redacted job/run status. The SDK and provider transports must not be put in verbose wire-log mode.

For managed LLM initialization, scoped reindex and provider operations consult
[LLM management operations](../../docs/llm-management-console-operations.md) under the current runbook's
compatibility and authorization rules. Runtime initializes an empty control plane first;
Host/Worker readers start only after an active compatible release exists. Preserve releases,
pins, drafts, provenance and all existing source evidence. Never run historical setup as an upgrade.
