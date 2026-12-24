# Session Snapshot contract 2 cutover

Apply within the normal deployment protocol. This runbook grants no production mutation
permission. Preserve original profiles, sources, events, artifacts, releases and all valid
memory. Do not reset Graph or rewrite old messages or published LLM releases.

## Discovery and decisions

Read the actual Host/Runtime ledgers and checksums, effective grants, serving versions,
completion scheduler configuration, pending/leased/failed Host outbox rows, unfinished
Graph jobs and release pins. Inspect counts and sanitized statuses only. Verify DB/object
backup and restore coverage. Existing V5 installations must first satisfy the separate
[Graph V6 gate](graph-v6-migration.md); its nonempty-data blocker still applies.

- **SATISFIED:** Host 010 / Runtime 028 match the target, Host/worker advertise `sessionSnapshot: 2` and Runtime validates contract 2, grants include the ledger/head/repair tables, and existing durable
  reconcile and completion schedules run successfully. Skip migration/cutover work.
- **REQUIRED:** supported ledgers, verified backups, drained legacy completion outbox and
  incompatible Graph work, and authorized maintenance window. Proceed with the existing
  migration commands and rollout protocol.
- **BLOCKED:** incompatible undrained work, nonempty V5 Graph, missing backup or full-history
  export, unsupported consumers, failed readiness, or missing durable scheduler. Preserve
  service/data and resolve that specific blocker. Host 010 rejects undrained legacy rows.
- **UNKNOWN:** discovery or backup evidence unavailable. Stop dependent promotion.

## Authorized change

1. Stop new native admission; keep compatible old consumers long enough to drain the old
   per-turn Host outbox and Graph jobs under their original pins. Inspect failed/review work;
   do not cancel it merely to pass a drain check. Seal delivery using existing fences.
2. Run the existing schema-owner Host/Runtime migration commands. New migrations are
   `010_session_snapshots.sql` and `028_session_snapshots.sql`; historical files stay intact.
   Apply Host/Runtime additions in `session-snapshot-grants.sql`. Do not replay retired-table grants.
3. Align Host, Runtime, worker and completion/reconcile jobs before reopening delivery.
   `/internal/graph/completions` accepts **only contractVersion 2**, with the existing
   bearer credential and deployment epoch fence. Incompatible old payloads receive 400;
   a deployment cannot silently acknowledge them as successfully ingested.
4. Retain the existing durable `hermes-reconcile` schedule and `hermes-completion` schedule.
   Reconcile now evaluates due sessions and notifies the existing completion queue; completion
   drain also evaluates due sessions before delivery. No per-session scheduler jobs or
   process timer are required. Verify each invocation, including restart recovery.
5. Host defaults: `AGUI_SESSION_IDLE_SECONDS=1800`, `AGUI_SESSION_MIN_TURNS=1`,
   `AGUI_SESSION_MIN_BYTES=1`. These can be overridden on Host admission workers; keep
   consistent values on completion/reconcile jobs and Host finalize service. A complete
   snapshot has a 256 KiB canonical-message limit and 4096-message limit. Verify the actual
   selected Parser model context and output budget using isolated representative fixtures
   before promotion. Provider context/output rejection remains a failed/review job, never
   a truncated successful snapshot. Do not raise limits to hide provider failures.
6. Authorized callers can flush a short session through authenticated
   `POST /bots/{bot_id}/sessions/{thread_id}/finalize`. It returns admission state, immutable
   snapshot version/count/reason and outbox ID. Inspect `session_activity.diagnostic` for
   `too_large`, `sensitive`, duplicate IDs or unavailable history; it contains no raw text.
   Quarantined sessions do not starve the due queue. Finalize explicitly retries diagnostics.
7. Read original snapshot metadata and message count in the existing source-admission stage;
   use the existing job/publication/embedding inspector for downstream status. Validate
   multi-turn references, single Parser, deduplication, failed V2 retaining V1, successful V2
   invalidating V1 and its shares, revoke fencing pending candidates, and cross-source
   canonical claims. Canonical repair work is durable and retried by Graph reconciliation;
   readers fail closed until its projection is repaired.

## Existing sessions and rollback

The Host transcript ledger starts with this version. It stores only successful completed
visible user/assistant messages projected by the Host, with their original message IDs.
It survives replay retention and native compression/resume tip changes. It never reads client
history, reasoning, tool payloads or compressed LLM context as full conversation history.
Unknown original message times stay absent; `capturedAt` is never an event reference time.

An older thread with completed runs absent from this ledger is **history_unavailable**.
Its existing Graph memory stays valid. It cannot be relabeled as a complete snapshot or
silently ingest just the new suffix. Recovery requires a separately verified full native
history export/backfill with trusted IDs, order and evidence; if unavailable, keep that
thread blocked and use a fresh logical conversation. No destructive migration is authorized.

Each immutable candidate has a distinct Source ID, Source version 1, and a separate monotonic
logical snapshot version. Publication atomically advances the head and tombstones prior
source liveness, recording its `superseded` snapshot state. Original objects/evidence remain
archival. Failed candidates leave the previous source live. Ordinary Document version
semantics are unchanged. A revoked head cannot accept a new candidate.

Before schema commit, normal migration transactions roll back. After cutover, older consumers
cannot process contract 2 or its new tables safely; keep fences closed and roll forward with
a compatible binary, or use the verified backup under separately authorized restore. Do not
partially remove pointers/tombstones, replay superseded work, or downgrade only one consumer.
