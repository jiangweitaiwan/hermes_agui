# Graph Memory Architecture

This document is the single current architecture reference for Hermes AG-UI Graph Memory.
Historical V1–V5 design reports remain archival evidence only and are not operational specifications.

## 1. Overview

Graph Memory operates as a single pipeline with three focused flows:

1. **Ingest (Event-first Parser / Wiki-first storage)**: Source Admission → `ingest-parser` → `ingest-abstractor` → Canonical Knowledge Build → Wiki Render → Atomic Publication → Event Embedding (`EventVectorIndex`). No synchronous Subject Matcher is executed during ingest.
2. **Retrieve (Event-based Spreading Activation)**: Agent `graph_memory_search(query)` or explicit `/recall` → `retrieve-parser` → `KeywordMatcher` (names + canonical aliases, zero Subject embedding) → `EventExpander` (Event vector activation + bounded BFS) → Canonical Knowledge Lookup → `retrieve-storyteller` → Revalidation → 3-section `MemoryContext` v2.
3. **Dreaming (Asynchronous Canonical Merge)**: `WikiIdentityVectorIndex` → candidate pair discovery → `dreaming-verifier` → `dreaming-rewriter` → atomic redirect merge (`apply: true`) or proposal logging (`apply: false`).

## 2. Core Modules (`examples/copilotkit/server/`)

| Area | Modules | Responsibility |
|---|---|---|
| Ingest | `graph/compiler.ts`, `graph/ingest-parser.ts`, `graph/relation-abstractor.ts`, `graph/wiki-renderer.ts`, `graph/stage-runtime.ts`, `graph/ingest-actions.ts` | Single Wiki-first compiler, V5 schema/evidence validation, cross-subject event edge abstraction, deterministic Canonical Knowledge and Wiki rendering, Ingest Inspector checkpoints and review actions |
| Storage | `graph/graph-store.ts`, `graph/graph-sqlite-schema.ts`, `graph/wiki-store.ts`, `graph/postgres-wiki-store.ts`, `graph/ingest-queue.ts`, `graph/postgres-ingest-queue.ts`, `graph/revoke.ts`, `storage/graph-reset.ts` | Atomic SQLite/PostgreSQL publication, source version/lease fencing, revocation cascades, and controlled Graph-only reset |
| Retrieval | `graph/event-expander.ts`, `graph/keyword-matcher.ts`, `graph/query-parser.ts`, `graph/memory-net.ts`, `graph/graph-retrieval-store.ts`, `memory/storyteller.ts`, `memory/context-builder.ts`, `memory/retrieval-orchestrator.ts`, `memory/runtime-memory-manager.ts` | Direct standalone query parsing, alias-aware keyword seeding, event activation, bounded net expansion, storyteller synthesis with deterministic fallback, pre-emission revalidation, and 3-section Context assembly |
| Embeddings | `graph/embedding.ts`, `graph/event-embedding.ts`, `graph/wiki-identity-embedding.ts` | Shared encoder/cosine/fingerprint helpers; `EventVectorIndex` (Event Activation) and `WikiIdentityVectorIndex` (Dreaming) |
| Dreaming | `graph/dreaming-worker.ts`, `graph/dreaming-merger.ts`, `graph/evolution.ts` | Asynchronous canonical merge proposals, redirect flattening, and safe dry-run/apply execution |
| Explorer & Provenance | `graph/graph-browser.ts`, `graph/provenance-browser.ts`, `graph/browser.ts`, `graph/api.ts` | Read-only Explorer, Subject/Wiki/Event/Edge inspection, and metadata-only provenance browsing |

## 3. Pipeline Flows

### 3.1 Ingest (Wiki-first)

- **Source Admission**: Document uploads (`POST /api/graph/:botId/documents`) and Session completions (`SessionIngestor`) persist raw sources and enqueue an idempotent job (`graph_jobs` / `ingest_jobs`).
- **Parser (`ingest-parser`)**: Extracts required `events` (ref, descriptive title, complete summary), `wikis` (subject identity, aliases, attributes, event-scoped states) and `narratives` in one call. Concept-only sources may have no events or narratives. Each event needs a narrative; State → required narrativeRef → eventRef is the sole event linkage, and the owner must participate in that narrative. Event membership derives from narrative subjects.
- **Evidence resolver**: Validates the full unfiltered schema/refs/time first. Exact spans take precedence; a conservative deterministic presentation normalizer may recover a unique original UTF-16 span. Ambiguous repairs fail closed; session sources use exact matching only. Invalid Attribute/State quotes are individually excluded; invalid Wiki/Narrative quotes reject the Parser. Raw output remains immutable; authorized Inspector diagnostics retain original paths, category counts, repairs and exclusions as Accepted with warnings. No invalid offsets enter checkpoints or publication.
- **Event and State assembly**: Event title/summary come exclusively from the declared Parser draft; detailed constituent narratives remain in `Event.narrative` and evidence-bearing memberships. Event time aggregates member observations independently of array order; differing known times use uncertain observation bounds (`relative` precision), with unknown endpoints never fabricated. New States require eventId and preserve their own supported observation time or Narrative time; only a uniquely certain Event instant may supply a fallback. Ingest time is never observation time. State IDs and edge semantic dedup include Event identity, preserving separate occurrences.
- **Relation Abstractor (`ingest-abstractor`)**: Runs only when cross-subject narratives exist; produces strictly cross-subject event edges (`fact_kind = 'event'`, `state_slot_key IS NULL`, `from_subject_id <> to_subject_id`). Zero-edge events remain valid and are indexed for Event Activation.
- **Canonical Knowledge & Publication**: `canonical-wiki-knowledge.ts` builds one deterministic projection per canonical root in `graph_canonical_wiki_knowledge`; `wiki-renderer.ts` renders that projection, with its revision marker. `graph-store.ts` writes the projection, subjects, immutable evidence, events, memberships, edges, tokens and Dreaming outbox in the existing page/job publication transaction. SQLite and PostgreSQL use the same statement generator.
- **Event Embedding**: `EventVectorIndex` indexes active event summaries into `graph_event_embeddings` asynchronously with bounded deadlines and retryable `embedding_status`. Dreaming being disabled never blocks Ingest completion.

### 3.2 Retrieve (Event-based Spreading Activation)

1. **Agentic gate**: Ordinary runs expose only trusted, authorized Runtime tools; no retrieval or Planner LLM runs before the Agent. The Agent supplies a standalone `graph_memory_search({query})`; only literal `/recall <query>` opts into deterministic prefetch. Both share one bounded retrieval service and Run budget.
2. **Query Parser (`retrieve-parser`)**: Extracts grounded query `subjects`, `narratives`, and `temporal` intent.
3. **Keyword Seeding (`KeywordMatcher`)**: Matches query subjects against active subject canonical names and merged aliases (`exact > normalized_exact > partial`, CJK/Latin aware, short-token guarded) without Subject embeddings.
4. **Event Activation & Expansion (`EventExpander`)**: Scores candidate events connected to seed subjects via `EventVectorIndex`, activates events above threshold, expands up to configured depth/budget atomically, then performs one canonical projection lookup per subject (seed first, including no-event and identity-only subjects). Knowledge never changes event scores, propagation or IDs.
5. **Storyteller (`retrieve-storyteller`)**: Synthesizes `[Graph Memory — Event Story]` from activated events; skipped for Wiki-only/state-only/identity-only nets; falls back to clearly labeled deterministic event facts on invalid refs or timeout.
6. **Revalidation & 3-Section Context (`context-builder.ts`)**: Revalidates events and entire projection revision/fingerprint/member sets, source versions, exact quotes, ACLs and retained owners before assembling:
   - `[Graph Memory — Event Story]`
   - `[Graph Memory — Subject Attributes]`
   - `[Graph Memory — Subject States]`
   Tool retrieval is returned through the trusted Host proxy as a bounded, untrusted-reference `role: tool` result, persisted and replayed by native Hermes Session storage. Explicit prefetch alone uses the signed run-local `RuntimeMemoryMiddleware` envelope. Neither adds dynamic Graph data to the system prompt. See [Runtime tools](RUNTIME_TOOLS.md) for authorization, receipts, release pins, snapshot revocation and compaction limits.

### 3.3 Dreaming

- Runs asynchronously via `graph_dreaming_jobs` (disabled by default: `dreaming: { enabled: false, apply: false }`).
- Computes identity vectors in `graph_wiki_identity_embeddings`, finds high-similarity same-type subject pairs, verifies merge equivalence via `dreaming-verifier`, and rewrites canonical Wiki content via `dreaming-rewriter`.
- Rewriter receives the complete bounded cluster evidence snapshot; overflow rejects the merge. Exact-dedup representatives expand to all original claim IDs. Names and aliases must be source-backed. Summary depends conservatively on all supplied identities/aliases/attributes; this is reference validation, not sentence-level semantic verification. States are never rewritten.
- In dry-run (`apply: false`), only audit decisions change. Apply locks the namespace and sorted root pair and compares the pre-LLM evidence fingerprint (including state-only changes and membership) inside the existing page transaction. Decision, flat redirects, winner projection/page, loser projection/page withdrawal and identity vector invalidation commit together. No source evidence or event/edge is rewritten.
- Source revoke/update invalidates affected projections and active page pointers in the mutation transaction. Deterministic repair runs immediately after commit through the maintenance writer; failures remain closed, log a count and are retryable with `knowledge-repair`. There is no new background job system and no reingest of surviving sources merely to repair a Wiki.
- Undo invalidates affected pages/projections atomically, restores the previous loser cluster redirects, then repairs independent roots. Undo a later dependent merge first if flattening has replaced an earlier decision's redirect ownership.

## 4. LLM Task Contract & Embeddings

### 4.1 7 Functional Graph LLM Tasks

| Task ID | Role | Purpose |
|---|---|---|
| `ingest-parser` | `graph_parser` | Wiki-first extraction of subjects, attributes, states, and event narratives |
| `ingest-abstractor` | `graph_relations` | Cross-subject `action` / `association` event edge extraction |
| `retrieve-parser` | `graph_query` | Parse standalone query into subjects, narratives, and temporal intent |
| `retrieve-storyteller` | `graph_story` | Synthesize grounded Event Story with strict ref verification |
| `dreaming-verifier` | `graph_matcher` | Verify whether two candidate subjects represent the same entity |
| `dreaming-rewriter` | `graph_parser` | Consolidate merged subject identity/summary/attributes (States remain deterministic) |

Non-Graph roles `agent_primary` (native Hermes Agent) and `graph_embedding` (vector encoder) remain separate. `hermes_agui/core/llm_task_contract.json` pins the exact current `taskFingerprint` with `compatibleTaskFingerprints: []`.

### 4.2 2 Active Vector Indexes

| Table (PG / SQLite) | Owner | Purpose |
|---|---|---|
| `graph_event_embeddings` | `EventVectorIndex` | Event summary similarity for Event Activation |
| `graph_wiki_identity_embeddings` | `WikiIdentityVectorIndex` | Subject identity similarity for Dreaming candidate discovery |

Retired tables `graph_embeddings`, `graph_edge_embeddings`, and `graph_compiler_namespaces` are dropped by migration `023_graph_memory_cleanup.sql`.

Event vectors use exactly `queryEmbeddingTextV3(event.summary, event.time)` and the
`event-summary-v1` text-profile suffix. Encoder fingerprint/model/dimension and Query Parser
remain unchanged. Detailed narratives still supply activated context/Storyteller evidence.
Old keys are never read by the new Expander. Backfill uses keyset pages of at most 4096 rows
and vector batches of at most 32; readiness aggregates all pages. A legacy summary reindex
is not a new Parser summary: identify provenance through source/publication artifacts, never
through text equality. Historical summaries/data are preserved. Incompatible Parser candidates
require explicit Regenerate; stage identity includes the new schema, validator and prompt hash.

## 5. Database Schema & Ownership Boundaries

- `graph_canonical_wiki_knowledge` is an additive projection table (migration 024): `(ns, canonical_subject_id)` primary key, revision, evidence fingerprint, JSON/JSONB data, updated time and subject FK. Original attributes/states and sources remain immutable. State IDs in the projection index authoritative live State evidence; temporal resolver materializes latest/history/uncertain views.
- Reset/count manifests in `storage/graph-reset.ts` are authoritative and include the projection before subjects. Raw sources, sessions, bot/thread mappings, LLM releases, audit and migration ledgers are preserved; a reset still requires separate authorization.

### Canonical read contract

`V4MemoryNet.subjectKnowledge` is the only logical subject knowledge collection. It carries opaque Wiki and attribute refs, revision/fingerprint, grounded name/identity/aliases/summary, consolidated attributes with all claim/evidence refs, temporal State views and provenance refs. `subjects` remains topology, and events/edges/activationPaths retain their existing meaning. The former Markdown section and raw attribute/state parallel Net collections are removed.

The reader resolves current roots and verifies fingerprint/member sets against all current live source versions. It checks source hash, quote span/hash, namespace, bot ownership and retained/registry ACLs, then rechecks the snapshot and projection revision after asynchronous reads. An indivisible projection with any inaccessible dependency is omitted entirely. Missing/stale rows never trigger a read-time rebuild, Markdown parse or raw-claim Context fallback.

Storyteller background and the Context Assembler consume the same Net revision. Storyteller is skipped without Events; knowledge still reaches Context. Invalid story refs/timeouts use deterministic Event facts. Changed final Nets invalidate a previously generated story. Net (64KiB), knowledge (16 subjects, 256 records per subject; snapshots at most 20 sources / 256KiB), Storyteller (64KiB), source grouping and Context byte/record budgets remain enforced; oversized knowledge is omitted with a diagnostic reason and complete provenance is never sliced to fit. Trace exposes `subjectKnowledgeCount` and `missingProjectionCount`.

Explorer resolves redirected Wiki IDs to the root and verifies that the active page was rendered from the same projection revision. Historical Markdown is audit history, not a second retrieval source.

### Backfill / repair

The existing admin Ingest CLI exposes `knowledge-repair`; it defaults to dry-run, accepts a namespace from the server config and bounded JSON options `{apply, after, limit}`. It validates live evidence, deterministically builds missing/stale projections and matching pages, and commits each root under fingerprint/page CAS. Reports contain counts, failed subject IDs and a continuation cursor. Existing valid consolidated projections are preserved. Historical Rewriter artifacts lacking complete proof are not reused; their roots are counted as deterministic rebuilds. The deployment runbook defines maintenance and promotion gates.

## 6. Jobs, Inspector & Security Invariants

- **Ingest Inspector stages**: `source_admission` → `parser` → `relation_abstractor` → `wiki_merge` (Wiki Render) → `publication` → `embedding` (`subject_matcher` removed).
- **ACL & Provenance**: Every query, Explorer read, and provenance read enforces `(principal, projectId, botId, visibility)` ownership boundaries. Revoking a source removes derived projections/page pointers and invalidates embeddings while retaining immutable evidence and invalidates in-flight publication via source version fencing and pre-emission revalidation.
- **Configuration**: `graph.evolution.graphCompilerVersion`, `graph.retrievalMode`, and `graph.v4` are rejected at config parse time (`z.never()`). Retrieval tuning lives strictly under `graph.retrieval`.
