# Current Graph Memory verification

Use the exact target source and actual approved active embedding space. This is the current
functional contract, not a sequence of historical upgrade tests. Run only affected scenarios
and necessary cross-component checks. No-op deployments need read-only verification, not new
production sessions. Use isolated test bot/thread/namespace and authorized write/provider scope;
never alter production knowledge or fabricate historical LLM artifacts. Preserve evidence/ACLs,
release pins, jobs and audit. Real provider/IAM results cannot be inferred from mocks.

## Setup and evidence

Record source/image identity, active model/space fingerprint, schema/privilege readiness,
namespace and release compatibility privately. Do not assume a dimension from old defaults or deployment reports;
verify the desired and actual active space. Use current source tests via `npm test` / `npm run build` in `examples/copilotkit`,
Python via `scripts/run_tests.sh`, and the protocol's disposable PG Basic CI/acceptance entry
points. Some suites gate PG cases on local test bindings; skipped PG/browser/provider checks
remain NOT_COMPLETED. For live tests inspect authenticated APIs/Inspector and bounded aggregate
SQL/log metadata, never print raw source/artifacts/tokens. Capture expected vs observed status
for each affected row below; a missing necessary assertion is NOT_COMPLETED.

## Ingest, Inspector and indexing

| Scenario | Observable acceptance | Existing contract coverage under `examples/copilotkit/tests/` |
|---|---|---|
| Document ingest | Alice/FeatureHub/Redis evidence with repeated `FeatureHub 使用 Redis。` accepts quotes at first valid position; normalized/nonliteral identity is permitted. Parser → deterministic subject matching → Relations/Abstractor → atomic Publish → independent Embedding completes. | `graph-v5-ingest.test.ts`, `graph-ingest-reliability.test.ts` |
| Session ingest/completion | Isolated chat/session completes through authorized completion delivery; assistant-only knowledge remains `assistant_unverified` on Edge/Evidence, cannot leak across Bot/namespace. Verify terminal completion, not just Job ACK. | `graph-v5-e2e-retrieval.test.ts`, Host session/completion tests |
| Inspector | Raw Output, Normalized JSON, Issues, finish reason and Token Usage stay inspectable under ACL. Deterministic subject matcher has zero LLM attempts/tokens; active generation is Parser/Relations. Old jobs without stage details display unavailable, never synthesized history. | `ingest-inspector-api.test.ts`, `browser/ingest-inspector.spec.ts` |
| Review and evidence | Invalid output/token exhaustion preserves diagnostic artifact/budget; no unsafe automatic review retry. Revalidate a genuine compatible Parser artifact with repeated quote, no synthetic raw input: retain the raw artifact and record the target validator's diagnostics. Incompatible old artifacts require Regenerate; invalid corrections/source drift/lease conflicts reject. | `graph-ingest-reliability.test.ts` |
| Resume vs regenerate | Compatible checkpoints reuse prior work; incompatible Parser/validator/stage identities and dependent checkpoints cannot be reused. Relations/provider/publication failure resumes safely. Resume keeps persisted release; explicit leased Regenerate may select Active Release only for unpublished terminal jobs. Published/revoked/concurrent changes reject. | `graph-ingest-reliability.test.ts`, `ingest-inspector-api.test.ts` |
| Publication/index retry | Graph/Wiki writes and completion record commit together. Completed job never recompiles/republishes on ordinary resume. Retry Embedding uses separate lease, bounded 25-second passes/32-object batches and fills only missing fingerprints; reconciliation completes large work. Check model/dimension/content identity and both Event/Wiki Identity readiness. | `canonical-wiki-knowledge.test.ts`, `graph-ingest-reliability.test.ts`, `llm-embedding-durable.test.ts` |

Matcher is deterministic; deprecated registry role/config is retained for immutable release
compatibility and shown inactive. Do not test for a Matcher LLM failure or restore that provider.
A newly validated prompt release is a separate authorized change, never automatic deployment
publication. Source token/reasoning rules remain: optional supported OpenRouter reasoning with
`exclude:true`, supported Vertex custom thinking budget/disabled behavior, no unsupported effort
mapping/native overrides, budgets within output limits, terminal provider rejection without silent
clamping. Reasoning traces/credentials are not stored. Verify affected mappings in
`graph-ingest-reliability.test.ts`; do not impose historical suggested budgets on live config.

Artifact pruning remains an explicit maintenance action, not a smoke prerequisite or new
scheduler. Only if authorized, from `examples/copilotkit` with existing maintenance bindings:

```sh
GRAPH_INGEST_ARTIFACT_RETENTION_DAYS=30 node --import tsx scripts/prune-ingest-artifacts.ts
```

It prunes expired completed raw/non-checkpoint terminal failures, retaining active/review
candidates, accepted recoverable checkpoints, publication records and call counters; no vectors
are removed. Review source retention policy before use; artifacts are sensitive source data.

## Canonical knowledge, retrieval, Dreaming and ACL

- Apply the [Event summary readiness operation](../operations/event-summary-readiness.md) when target profile/coverage requires it. Verify Parser Events and event-bound State refs, normalized quote and attribute-level exclusions, and Event summary index coverage using `graph-event-first.test.ts` plus scoped live checks. Legacy summary backfill is not re-parsing.

- Require all namespace gates in the indexed canonical operation; satisfied namespaces skip
  repair. Test initial ingest, semantic merge, one canonical context, alias/no-event/as-of
  retrieval, Explorer and Undo. Missing/stale projection fails closed, never a raw-claim or
  legacy Markdown fallback. `canonical-wiki-knowledge.test.ts` covers bounded idempotent
  repair, active page revision, transaction failure and evidence/ACL revalidation.
- Revoke/update an **isolated test** source: invalidation commits, deterministic repair
  validates live evidence/ACL outside SQL locks; revoked/split synthetic knowledge is not
  reused. A failed repair leaves knowledge closed with count-only diagnostic. Undo dependent
  flattened merges in ownership order. Preserve original raw evidence and merge artifacts.
- Check Event and Wiki Identity coverage/identity against the active release via scoped
  `event-readiness` / `identity-readiness` CLI (strict server-owned config as described in
  the canonical operation). Missing/stale/failed counts must be explained and resolved for
  affected promotion; candidate synthetic vectors are not active index coverage.
- Dreaming remains the current verifier/rewriter merge pipeline, conditional on existing
  `enabled`/`apply` values (defaults false). Do not enable it to satisfy deployment smoke.
  For affected behavior use authorized isolated merge dry-run/apply and verify consolidation,
  identity/evidence/ACL validity and Undo. Source contracts are in
  `server/graph/dreaming-*.ts` and `tests/graph-v5-dreaming-merge.test.ts`.

## Agentic retrieval and native tool replay

1. Normal turn must produce zero retrieval Planner/prefetch stages. There is no retired auto
   planner. Literal `/recall <standalone query>` alone deterministically prefetches; it shares
   the three-search budget with native `graph_memory_search`. Both use current Canonical
   Retrieval. Retrieval still has Query Parser, deterministic matching/expansion and
   **Storyteller** output: Storyteller is current, not a retired ingest stage.
2. An approved trusted template explicitly allows `graph_memory_search`; a signed run-bound
   catalog exposes it to matching Host. Verify untrusted catalog, omitted grant, wrong Bot/
   namespace/parent, invalid arguments and revoked grant fail closed. Browser origins cannot
   invoke the internal route; no model-supplied endpoint/credential is accepted.
3. Execute one native tool call, then a subsequent turn/restarted native service: the native
   Session result snapshot replays without another search. Concurrent duplicate calls share
   durable PostgreSQL receipts; conflicting arguments reject. Scope/ACL/provenance is
   revalidated before receipt replay; timeout/unavailable is not an empty result and crashed
   in-flight calls never execute twice. Search/prefetch budgets serialize across instances.
4. Later revocation blocks new retrieval/retry responses; it does not erase historical native
   messages or compaction summaries. Results obey native compaction; do not promise historical
   message erasure. Verify with `graph-retrieval.test.ts`, `runtime-tools.test.ts`,
   `runtime-tools-postgres.test.ts` and Host runtime-tool/session tests.

## Completion criteria

Require actual observed functional outcomes plus authenticated health, matching serving image/
config/release/task contracts and no related background failures. Host/Runtime, LLM management,
SQL, frontend, Job terminal conditions and delivery restoration are checked by the protocol.
Log PASS only for executed successful assertions; keep static/hermetic results separate from
live verification. Record NOT_COMPLETED and blockers for necessary inaccessible live checks.
