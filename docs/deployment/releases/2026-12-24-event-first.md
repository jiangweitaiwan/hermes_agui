# Deployment change note — Event-first Parser and summary indexing

## Scope / source

The target source change is `437f43a635fbb1f7afeb0880179cdc19eac6c490`.
See the [implementation report](../../GRAPH_MEMORY_EVENT_FIRST_PARSER_MVP_REPORT.md).
This note also reconciles the deployment specification with the last recorded embedding
activation. It is not a deployment report, approval or sequence of commands.

## Last recorded baseline

- [2026-12-21 application rollout](../../deployments/2026-12-21-2616ee8.json) at
  08:19:19 UTC, source `2616ee88eac765c923ab62f95bf65a5813b8c266`. Records Host
  ledger 009, Runtime ledger 026, existing canonical knowledge and Runtime tools
  compatibility, and a successful backend rollout. Vercel exact SHA and live chat/ingest
  smoke were not directly verified.
- [2026-12-21 embedding activation](../../deployments/2026-12-21-2616ee8-embedding-1024.json)
  at 09:19:42 UTC, same source SHA. This newer report records activation of
  self-hosted BAAI/bge-m3, vector(1024) Event and Wiki identity columns, a new Active
  Release, and matched consumers. Offline smoke and the full synthetic latency
  benchmark were not separately run. The reported 2048 max-batch-token server tuning is
  now represented in target Dockerfile; verify effective serving arguments and provenance.
- The previous manifest still called self-hosted embedding candidate-disabled with a
  2048-dimensional source baseline. The desired contract now preserves the existing
  1024 active space, subject to fresh verification. Do not initialize, roll back, create
  infrastructure or change IAM merely to reconcile this discrepancy. Inconsistent live
  identity/policy/schema is a blocker pending owner review; historical limitations are not PASS.

These reports establish the last *recorded* deployment, not the current live state.

## Current desired change

The Parser contract requires `events/wikis/narratives`, event-bound State narrative refs,
schema 2, validator 3 and checkpoint/stage identity `event-first-1`.
Host and all Runtime/Worker Graph consumers must match the source-derived task fingerprint.
Published old snapshots remain immutable; incompatible raw candidates require Regenerate,
compatible candidates may Revalidate. No new Graph table or SQL migration was added by
the Event-first implementation.

Event embeddings now use Parser-provided summary/time with the `event-summary-v1` profile.
The encoder identity, model dimension, Wiki identity and query template remain unchanged.
Do not reparse existing sources or delete prior index keys to satisfy the new profile.
Historical summaries remain legacy/unknown if new provenance cannot be established.

## Deployment implications

- Reconcile the current [desired manifest](../../../deploy/gcp/deployment.state.json) with
  fresh live inventory. Preserve the active embedding configuration and all release/run pins,
  approved Dreaming/provider settings and source evidence.
- Evaluate [release/task compatibility](../operations/runtime-tools-upgrade.md). A
  supported incompatible release must be converted under maintenance; verify exact target
  source policy, not historical assumptions. Do not republish a matching release.
- Evaluate [Event summary readiness](../operations/event-summary-readiness.md) for every
  intended private/shared namespace. Resolve independently required release conversion
  before dependent CLI/index calls; hold required maintenance until consumers are aligned.
  No automatic embedding-dimension cutover is part of Event-first.
- Respect current schema source guards: pending single-pipeline cleanup with retired
  nonempty vectors/compiler/state or self-loop edges is blocked for owner review; do not
  replay retired-table grant statements. Existing migration contracts remain authoritative.
- Apply relevant [Graph smoke](../smoke/graph-memory.md), source tests and live readiness;
  check rollback compatibility with current artifacts and keys, not just former image SHA.

## Status

Implementation report contains local/synthetic verification and explicit skipped/failed or
separately retried tests. No Event-first GCP deployment, production namespace coverage or
real LLM quality verification is claimed. This documentation refactor performs no GCP
writes and does not manufacture an application deployment result.
