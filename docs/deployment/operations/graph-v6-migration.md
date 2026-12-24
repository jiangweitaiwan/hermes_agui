# Graph Memory V6 schema and source preservation gate

Applies when the target requires Runtime migration 027 or V6 Event/Evidence semantics.
Use this within the existing deployment protocol and maintenance fence, not as a separate
orchestrator. Implementation or this document alone does not authorize production mutation.

## Read-only discovery

As an authorized reader, inspect the source-ledger head/checksums, effective Runtime grants,
Graph subject/event/evidence/claim counts, pending/running/review/failed Graph jobs and their
release pins, Active/Draft task compatibility, consumer images and trusted Host task artifact.
Do not download raw production candidates or print source text/credentials for this probe.
Confirm backup and restore coverage for DB records, immutable source objects and releases.

- **SATISFIED:** ledger 027 matches the target checksum; normalized tables, read projections,
  effective grants and consumers agree. Skip migration and retain existing data/pins.
- **REQUIRED:** the supported V5 ledger is verified, Graph tables are empty, and incompatible
  jobs have drained under their original release. A fenced schema-owner migration can proceed
  under deployment authorization, preserving raw sources and historical jobs/releases.
- **BLOCKED:** any existing V5 Graph memory or incompatible pending/running/review/failed job.
  Migration 027 intentionally raises before changing those records. Preserve all data and
  retain the former serving version. Request a reviewed lossless conversion or controlled
  re-ingest plan with provenance verification; do not run Graph reset, strip evidence, guess
  message IDs/roles/times, or bypass the guard. Cancellation alone does not constitute requeue.
- **UNKNOWN:** inaccessible inventory, incomplete backup, divergent ledger, unknown grants or
  uncertain pins. Stop dependent migration/promotion until the uncertainty is resolved.

An unattempted cancelled V5 job and a V5 job with an existing candidate have different
regeneration capabilities. Inventory these explicitly. Existing failed candidates can use
leased Inspector Regenerate after compatible release conversion; never silently unpin jobs.
A production data conversion/requeue plan is a separate reviewed operation, not implemented
by migration 027's empty-graph guard.

## Authorized mutation and order

1. Follow the existing protocol to fence incompatible execution and delivery. Drain compatible
   old work with its original binary/schema/release first. Re-run the read-only gate.
2. Execute the target migration through the normal schema-owner ledger runner. It is atomic
   with its ledger entry. On a guard failure, retain the prior consumer and do not promote.
3. Apply missing effective privileges from `deploy/gcp/graph-v6-grants.sql` as owner.
   Source and Evidence remain immutable; read DTO views need SELECT, not independent writers.
4. Under the same fence, apply the existing Runtime tools/release upgrade procedure. New
   executable configs contain no `graph_relations` role or Abstractor prompt task. The upgrade
   tool preserves old release rows and removes retired routes only from the new candidate;
   an actively referenced retired fallback blocks conversion rather than being guessed away.
5. Align Host task artifact, Runtime, Worker and frontend. The target has Parser schema 6,
   validator 6 and `v6-event-evidence-1` checkpoint identity. Earlier raw candidates require
   explicit regeneration; no V5 compiler or old checkpoint runs under the V6 contract.
6. Verify source ACLs, lease/CAS/revocation, canonical digest checks, a synthetic isolated
   ingest's single Parser call and counts, original Message citations, Graph/Inspector/LLM UI,
   Retrieve/Dreaming and post-publication embedding retry. Re-open only after readiness passes.

Keep active embedding provider, 1024 space and Event summary profile unchanged. No new
provider, index dimension, scheduler, Host completion API or Session admission policy is
activated by Part 1.

## Interruption and rollback

Before commit, migration/ledger transactions roll back together. Do not erase preserved
sources or historical releases to retry. After V6 publication, an old strict reader/schema
cannot safely consume V6 records; roll forward with a compatible binary or use the verified
backup/restore plan under separate authorization. A partial schema rollback or evidence
field stripping is not a supported rollback. Closed fences and failed readiness remain
visible until the existing deployment protocol completes recovery.
