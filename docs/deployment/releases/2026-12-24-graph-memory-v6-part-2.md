# Graph Memory V6 Part 2 — Session Snapshot delivery

## Scope / source

Builds on Part 1 `codex/graph-memory-v6-part1`. See the
[Part 2 report](../../GRAPH_MEMORY_V6_PART_2_REPORT.md) and
[Part 1 report](../../GRAPH_MEMORY_V6_PART_1_REPORT.md). No production deployment,
real provider call, LLM release publication or production data change is included.

## Recorded baseline

The latest recorded application rollout is
[2026-12-21 08:19:19 UTC](../../deployments/2026-12-21-2616ee8.json), source
`2616ee88eac765c923ab62f95bf65a5813b8c266`, Runtime 026 and Host 009.
The later [09:19:42 embedding report](../../deployments/2026-12-21-2616ee8-embedding-1024.json)
records self-hosted BAAI/bge-m3, vector(1024) and an Active Release. These records do
not establish current live inventory; all dependent deployment requires fresh discovery.

## Desired change

Outstanding differences from that baseline include **both** Part 1's single V6 Parser,
normalized Event/Evidence storage, deterministic assembly/renderer and Event summary
index profile `event-summary-v1`, **and** this Part's complete-session admission contract.
Published LLM releases, pins, provider/encoder identity, dimensions and secret references
remain governed by the existing preservation policy. Checkpoint identity is now
`v6-session-snapshot-2`; incompatible checkpoints require regeneration under a compatible pin.

Host migration 010 adds the committed transcript/activity ledger and immutable outbox
snapshot payload; Runtime 028 adds candidate/active/superseded/revoked snapshot metadata,
active heads and a fenced canonical repair outbox. Candidates use separate immutable Source
IDs, so pending versions do not invalidate the serving source. Graph publication, previous
source tombstones, head advancement and job acceptance commit atomically. Shared copies
of superseded sources are withdrawn in the same transaction; other live source claims
are retained and deterministic canonical projections are repaired with durable retry.

`/internal/graph/completions` now requires contractVersion 2 with canonical ordered messages,
content hash, stable logical/thread scope and monotonic version. Native Run completion
records visible history but does not enqueue ingest. Existing completion/reconcile jobs
provide durable idle admission and delivery. Authenticated session finalize flushes short
sessions. Local Runtime/delegation streams no longer own a per-turn ingestion observer.

## Deployment implications

Use the indexed [V6 migration gate](../operations/graph-v6-migration.md) and
[session cutover](../operations/session-snapshot-cutover.md). Host 010 rejects undrained
legacy completion rows; nonempty V5 Graph remains a blocker. Drain old payloads with old
compatible consumers before synchronizing Host/Runtime/worker/jobs and reopening delivery.
Apply `session-snapshot-grants.sql`, preserve existing schedules and check their actual readiness.
The Host image now packages this additional grant file for its existing schema-owner grant command.
No new infrastructure, IAM, provider, scheduler topology or secret activation is requested.

Existing threads without a provable full transcript are explicitly `history_unavailable`;
existing Graph memories remain valid. A partial history cannot be relabeled a full snapshot.
Backfill requires a separately verified native export; this release does not invent historical
IDs/times, delete existing data, or authorize a reset. Check Parser context/output budgets
and representative source sizes before promotion. Oversized/sensitive snapshots remain
sanitized diagnostics rather than successful truncated knowledge.

## Status

Repository verification and known limitations are recorded in the Part 2 report.
Part 1's dependency-audit failures remain a release limitation unless new acceptance
results demonstrate otherwise. Deployment/real-provider/migration of live data is unverified.
