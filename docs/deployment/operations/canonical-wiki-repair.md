# Canonical Wiki readiness and repair

## Purpose and target postconditions

Target Runtime/Worker use projection-only canonical readers/writers. Require current
ledger/schema, effective `canonical-wiki-grants.sql` privileges, valid canonical projections
and active page revisions in every required namespace before promotion. Preserve source,
session, LLM, audit, evidence, ACLs and historical merge artifacts; no Graph reset or legacy
reader fallback. This does not change provider, vector space, Host envelope or LLM tasks.

## Applicability, decision and skip

| Status | Read-only evidence / decision |
|---|---|
| SATISFIED | Source-ledger schema and grants verified; complete namespace inventory, every dry-run cursor exhausted, each batch has `failed=0`, `redirectedProjections=0`, `redirectedPages=0`, `deterministic=0`, `valid=eligible`. Skip repair. Zero eligible data needs schema/grants/readiness only. |
| REQUIRED | Target requires canonical knowledge and complete dry-run shows missing/stale projections/pages, with supported source and authorized maintenance available. Pending schema/grants are prerequisites, not permission to repair immediately. |
| BLOCKED | Failed evidence/ACL validation, unsupported legacy source, active old writers, unknown fence owner, or no repair authorization/recovery. Keep knowledge closed. |
| UNKNOWN | Missing DB/GCS permission, schema, namespaces, cursor batches or readiness output. No promotion or inferred empty data. |

## Read-only probes

Use protocol ledger and privilege queries first. Migration `024_canonical_wiki_knowledge.sql`
must be present with its source checksum and actual table/FK/digest/JSON constraints.
Inspect aggregate Subjects/Redirects/active Wiki counts and effective SELECT/INSERT/UPDATE/DELETE
for the Runtime role on `graph_canonical_wiki_knowledge`. Enumerate namespaces from
`graph_namespaces` and owning config, including private Bot scope and active object prefixes;
an inaccessible or incomplete namespace inventory is UNKNOWN.

From `examples/copilotkit`, with target Runtime dependencies and server-owned scoped Ingest
config (the strict schema in `server/graph/ingest-cli.ts`, **not** the whole Runtime config):

```sh
node --import tsx server/graph/ingest-cli.ts "$DATA_ROOT" "$INGEST_CONFIG" knowledge-repair "$OPTIONS_JSON"
```

`INGEST_CONFIG` sets exact `namespace`, timeout/budgets and, for managed operation, managed
compiler/embedding registry routes and `llmControl`; use the existing Runtime database,
control-reader binding, storage backend and GCS bucket access. Do not print these bindings.
Use a private JSON options file `{"apply":false,"after":"","limit":128}` (omitting the
file uses dry-run defaults). This path performs no LLM calls or publication. Capture aggregate
counts privately; failures may identify private roots. Follow each `next` with `after` until
null. Keep per-batch gates, not just the last page or a sum that hides a failed batch.
If target CLI cannot load the current control contract, resolve the independently REQUIRED
Runtime tools upgrade under fences before retrying this probe; do not treat the error as
canonical readiness or bypass release verification.

## Preconditions

Explicit authorization for scoped repair, verified backup/PITR and matching object-generation
recovery; correct target DB/namespace/object prefix (including active deployment epoch);
supported ledger/schema and current grants; compatible managed release; no unexplained
fences/operations. For reader/writer conversion stop Graph ingress **and retrieval**, pause
relevant delivery, close protocol admission/consumer fences and drain running readers,
writers, publication/embedding work and leases. Closing admission alone does not drain them.
Keep Dreaming's existing `enabled`/`apply` settings (defaults false).

## Procedure

1. Compare source SQL and actual ledger/schema; apply only pending migrations through the
   existing schema-owner Runtime migrator and current effective grants via the protocol.
   Apply `deploy/gcp/canonical-wiki-grants.sql` as owner only if privileges are missing.
   Do not rerun retired-table grants or rebuild an already compatible Host without input drift.
2. Run the dry-run above for every namespace and classify each result. If satisfied, skip
   all repair writes. Otherwise resolve blockers and maintain the verified fences/drain.
3. For REQUIRED namespaces, use the same command/config with `apply:true`; follow all `next`
   cursors. Roots commit independently with CAS. Preserve valid consolidated projections;
   deterministic evidence rebuild is used where fully proven live consolidation is absent.
   It copies no old Markdown, performs no LLM calls and retains merge artifacts; summaries
   may remain absent until an ordinary future merge.
4. Restart dry-run from `after:""` and exhaust every cursor in every namespace. Promotion
   requires **all** gates in SATISFIED above. The final dry-run's `deterministic=0` proves
   no remaining missing projection; nonzero deterministic rebuilds during apply are not
   themselves a reason to invent historical LLM results.
5. Promote only matched projection-only Runtime/Worker, verify readiness and grants, then
   affected [Graph smoke](../smoke/graph-memory.md). Reopen only delivery/admission deliberately
   changed by this deployment and proven safe. Retain counts, commit/image/schema identity,
   writer downtime and actual smoke status, without raw evidence.

## Postconditions and interruption / failure / rollback

Requery actual ledger/schema/grants and rerun full dry-run, including current source/ACL
validation and active page projection revision. Missing/stale projections remain unreadable.
Before apply: resolve prerequisite failures without writes. During partial apply or lost
response: rediscover; CAS-root commits allow bounded repeat of **remaining** repair, then
repeat full dry-run. Completed readiness skips apply on restart. Unknown state/fence owner
blocks promotion; never infer completion from a previous report.

Source update/revoke commits invalidation atomically, then attempts deterministic repair
outside the short mutation transaction; failure leaves the source mutation committed and
knowledge closed. A count-only `canonical_knowledge_repair` diagnostic points here. Do not
reingest surviving sources through an LLM. Undo restores independent roots; undo a later
dependent flattened merge first if the older decision no longer owns redirects. Never reuse
synthetic text depending on revoked/split sources.

On failure keep maintenance, diagnose failed roots/cursors and forward-fix. An old writer/new
reader pair is not a rollback. Any rollback needs verified schema/config/release compatibility
and consistent readers/writers plus recovery review; never delete raw Graph data to promote.

Source: `server/graph/canonical-wiki-repair.ts`, `canonical-wiki-knowledge.ts`,
`wiki-renderer.ts`, `ingest-cli.ts`, `tests/canonical-wiki-knowledge.test.ts` under
`examples/copilotkit/`, and `deploy/gcp/canonical-wiki-grants.sql`.
