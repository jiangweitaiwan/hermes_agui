# Graph Memory V6 Part 1 — release handoff

## Scope / source

Implementation is based on `f201e7a05c9b643d02e3e7a4a1ee0256dd89821e`.
See [Part 1 report](../../GRAPH_MEMORY_V6_PART_1_REPORT.md).
This release replaces the executable V5 ingest path with one Event-first V6 Parser,
deterministic Graph Assembly and normalized Evidence storage. Part 2 Session Snapshot
admission/replacement is not included. No production deployment was performed.

## Recorded baseline

The last recorded application rollout is
[2026-12-21 08:19:19 UTC](../../deployments/2026-12-21-2616ee8.json), source
`2616ee88eac765c923ab62f95bf65a5813b8c266`: Runtime ledger 026, Host ledger 009,
canonical knowledge/tool compatibility and backend rollout. Its production LLM smoke
and exact Vercel SHA were not verified. The later
[embedding activation at 09:19:42 UTC](../../deployments/2026-12-21-2616ee8-embedding-1024.json)
records BAAI/bge-m3 vector(1024) and an Active Release; its offline smoke and full latency
benchmark were not run. These records do not establish current production inventory.

## Desired change

The manifest points here and indexes `graph-v6-migration`; no infrastructure, IAM,
secret reference, provider, scheduler or embedding dimension activation is introduced.
Pending differences from that recorded baseline include Event summary indexing with
`event-summary-v1`, now combined with Parser schema 6, validator 6 and checkpoint identity
`v6-event-evidence-1`. Every Host/Runtime/Worker consumer must match the new source-derived
task contract. Published snapshots/releases and historical attempts remain immutable.

Migration `027_graph_memory_v6.sql` creates `graph_evidence`, `graph_event_evidence`,
`graph_event_subjects`, attribute/state claim records and claim Evidence references.
Fact Edges are rebuildable Event Fact projections with unique `(ns,event_id,fact_ref)`.
Hydration views supply existing read DTOs without persisting extra quotes. Old Edge
Evidence tables, redundant Membership storage and old state/enum projection columns
are retired only after the migration's data/job guards pass. Matching SQLite semantics
are supplied by the same V6 storage builder. Apply missing privileges from
`deploy/gcp/graph-v6-grants.sql`; do not replay retired-table statements from old grant files.

New Turn Sources persist a validated Message boundary map in existing Session Evidence
JSON. Source content, idempotency and old completion redelivery remain compatible;
historical sources are not assigned invented IDs or timestamps. Quotes with explicit
Message IDs can normalize conservative presentation differences; unsupported or ambiguous
spans fail closed. Attribution comes from the exact Message role. Legacy sources remain
exact-only and cannot prove a user role from substring membership.

Active stages are `source_admission → parser → graph_assembly → wiki_renderer → publication
→ embedding`. `ingest-abstractor`, `graph_relations`, narratives and State narrativeRef are
absent from the executable contract. Historical artifacts/releases remain reviewable;
Wiki Merge has a read-only display mapping. The manager upgrade creates a new candidate
without retired routes/overrides; it does not rewrite historical releases or silently
change old job pins. A retired route used as another role's fallback blocks conversion.

## Deployment implications

Follow the indexed [V6 migration gate](../operations/graph-v6-migration.md), then existing
release/tools, canonical knowledge and Event summary readiness procedures as applicable.

- **Existing V5 Graph data blocks migration.** This release does not guess a lossless
  conversion or delete memories. Preserve the old serving version and obtain a reviewed
  conversion/re-ingest plan with backups and provenance verification. The local migration
  test proves rollback/preservation, not production conversion.
- Drain incompatible pending/running/review/failed jobs under their original release or
  prepare an explicitly reviewed requeue/regeneration plan. Migration and manager upgrade
  reject unfinished incompatible work; cancellation is not automatically equivalent to requeue.
- Use the normal closed maintenance fence for schema/grants, release conversion and aligned
  Host/Runtime/Worker/frontend promotion. New configs no longer contain the Abstractor route.
  Revalidate only V6-compatible raw candidates; older schemas require explicit Regenerate.
- Keep active BAAI/bge-m3/1024 settings, secret pins, original sources and release/run pins.
  Verify fresh live identity/readiness; historical reports do not authorize a cutover.
- Old strict readers cannot consume new Evidence/Event records. After V6 publication,
  roll forward with compatible binaries or use an authorized verified restore; do not strip
  Evidence fields or partially revert schema as a rollback shortcut.

## Status

Local synthetic SQLite/PostgreSQL, Host, browser and release-control evidence is recorded
in the report. No real provider-quality claim, GCP write, production DB query, release
publication or Vercel deployment is implied. Production data compatibility remains an
explicit deployment gate, and Part 2 has not started.
