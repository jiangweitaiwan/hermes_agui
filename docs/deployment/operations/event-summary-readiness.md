# Event summary index compatibility and readiness

## Purpose and decision

Reconcile Event index coverage with the exact target's summary profile, release and
encoder identity. This operation preserves raw evidence, ACLs, published releases,
historical summary text and prior vector keys. It is not an embedding-model activation.

| Status | Read-only evidence / decision |
|---|---|
| SATISFIED | Target task/release and consumers are compatible; all intended private/shared namespaces have target-profile coverage, ready=eligible, missing=stale=failed=0. Skip backfill and release publication. |
| REQUIRED | The target profile or coverage differs, source state is supported, and authorized maintenance, compatible release and recovery prerequisites are available. |
| BLOCKED | Incompatible or unsupported release/pins, failed index work, unknown fence ownership, insufficient capacity/recovery or missing write authorization. No promotion. |
| UNKNOWN | Incomplete namespace/source/coverage inventory, access failure, unknown encoder/key identity or unverified consumers. No dependent mutation/promotion. |

## Read-only probes

1. Compare target Parser schema/validator/checkpoint identity and source-generated Host
   task contract with serving consumers and the live Active Release. Inspect pins,
   active Graph work and publication/embedding retries. See
   [release compatibility](runtime-tools-upgrade.md); resolve independently required
   release conversion under maintenance before target index CLI access, if necessary.
2. Inventory all authorized private/shared namespaces, eligible Event/source counts,
   active model/encoder fingerprint and dimension, target and historical vector profiles,
   pending/historical retries, leases and available capacity. Inspect publication/source
   artifact provenance to classify legacy summaries; missing new provenance stays
   legacy/unknown. The readiness field `legacyNarrative` alone cannot prove summary
   provenance.
3. Run the target CLI in `examples/copilotkit` with the strict, private per-namespace
   Ingest config described by [canonical repair](canonical-wiki-repair.md), not the whole
   Runtime config, and existing approved DB/storage/control bindings:

   ```sh
   node --import tsx server/graph/ingest-cli.ts "$DATA_ROOT" "$INGEST_CONFIG" event-readiness
   ```

   This is read-only. The target's index uses bounded 4096-row keyset pages and 32-vector
   batches; consult current implementation rather than increasing limits. Record complete
   eligible/ready/missing/stale/failed counts and identity per namespace; a missing or
   inaccessible namespace or unfinished scan is UNKNOWN. Do not infer empty data.

## Preconditions and authorized apply

- Use protocol backup/PITR and object-generation recovery, known fence ownership, authorized
  maintenance and a verified compatible source/target release. Fence Graph ingestion
  **and retrieval** and all actual readers/writers, not just service traffic; pause relevant
  delivery, drain running jobs/leases and retries. Preserve starting control states.
- Deploy/build matching Host task artifact and all Graph consumers (Runtime, Worker,
  scheduler/job images where applicable). Keep incompatible consumers and retrieval
  unavailable under maintenance; establish independently required release compatibility
  before running target index writes. Do not alter immutable old checkpoints or releases.
- Only if coverage requires it, run existing idempotent backfill with the same scoped config
  and active encoder/dimension. This command writes derived vectors and requires authority:

  ```sh
  node --import tsx server/graph/ingest-cli.ts "$DATA_ROOT" "$INGEST_CONFIG" event-vectors
  ```

  Apply per affected namespace, preserve source/revoke checks and bounded work. Embedding
  existing summary text does not create a complete Event-first summary. Do not run Parser
  or Abstractor, delete older keys, change model identity or reset the database.
- Verify affected PostgreSQL guards, promotion compatibility, and scoped Graph smoke.

## Completion, interruption and rollback

Requery every intended namespace and require ready=eligible, missing=stale=failed=0,
correct encoder/profile, a matching compatible release and all serving reader/writer
contracts. Record legacy-summary limitations explicitly. If any gate remains unknown or
incomplete, do not open new Retrieve; keep required maintenance and report the blocker.
When already complete, skip backfill (including empty eligible namespaces).

On interruption rediscover actual profile/coverage and release; do not restart the entire
conversion or republish a compatible release. Rollback requires verified old code, full
old-key coverage AND compatibility with current/new publication artifacts and task pins.
A suffix or image change alone is not a safe rollback. If unsupported, keep maintenance
and prefer an authorized forward fix.

Source: `examples/copilotkit/server/graph/event-embedding.ts`,
`ingest-cli.ts`, target Parser schema/checkpoint/task contract and
`examples/copilotkit/tests/graph-event-first.test.ts`.
