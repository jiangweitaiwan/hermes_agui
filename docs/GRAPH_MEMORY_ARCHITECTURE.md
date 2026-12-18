# Graph Memory Architecture

This document is the single current architecture reference for Hermes AG-UI Graph Memory.
Historical V1–V5 design reports remain archival evidence only and are not operational specifications.

## 1. Overview

Graph Memory operates as a single pipeline with three focused flows:

1. **Ingest (Wiki-first)**: Source Admission → `ingest-parser` → `ingest-abstractor` → Wiki Render → Atomic Publication → Event Embedding (`EventVectorIndex`). No synchronous Subject Matcher is executed during ingest.
2. **Retrieve (Event-based Spreading Activation)**: `retrieve-planner` → `retrieve-parser` → `KeywordMatcher` (names + canonical aliases, zero Subject embedding) → `EventExpander` (Event vector activation + bounded BFS) → `retrieve-storyteller` → Revalidation → 3-section `MemoryContext` v2.
3. **Dreaming (Asynchronous Canonical Merge)**: `WikiIdentityVectorIndex` → candidate pair discovery → `dreaming-verifier` → `dreaming-rewriter` → atomic redirect merge (`apply: true`) or proposal logging (`apply: false`).

## 2. Core Modules (`examples/copilotkit/server/`)

| Area | Modules | Responsibility |
|---|---|---|
| Ingest | `graph/compiler.ts`, `graph/ingest-parser.ts`, `graph/relation-abstractor.ts`, `graph/wiki-renderer.ts`, `graph/stage-runtime.ts`, `graph/ingest-actions.ts` | Single Wiki-first compiler, V5 schema/evidence validation, cross-subject event edge abstraction, deterministic Wiki rendering, Ingest Inspector checkpoints and review actions |
| Storage | `graph/graph-store.ts`, `graph/graph-sqlite-schema.ts`, `graph/wiki-store.ts`, `graph/postgres-wiki-store.ts`, `graph/ingest-queue.ts`, `graph/postgres-ingest-queue.ts`, `graph/revoke.ts`, `storage/graph-reset.ts` | Atomic SQLite/PostgreSQL publication, source version/lease fencing, revocation cascades, and controlled Graph-only reset |
| Retrieval | `graph/event-expander.ts`, `graph/keyword-matcher.ts`, `graph/query-parser.ts`, `graph/memory-net.ts`, `graph/graph-retrieval-store.ts`, `memory/planner.ts`, `memory/storyteller.ts`, `memory/context-builder.ts`, `memory/retrieval-orchestrator.ts`, `memory/runtime-memory-manager.ts` | Planner gating, query parsing, alias-aware keyword seeding, event activation, bounded net expansion, storyteller synthesis with deterministic fallback, pre-emission revalidation, and 3-section Context assembly |
| Embeddings | `graph/embedding.ts`, `graph/event-embedding.ts`, `graph/wiki-identity-embedding.ts` | Shared encoder/cosine/fingerprint helpers; `EventVectorIndex` (Event Activation) and `WikiIdentityVectorIndex` (Dreaming) |
| Dreaming | `graph/dreaming.ts`, `graph/evolution.ts` | Asynchronous canonical merge proposals, redirect flattening, and safe dry-run/apply execution |
| Explorer & Provenance | `graph/graph-browser.ts`, `graph/provenance-browser.ts`, `graph/browser.ts`, `graph/api.ts` | Read-only Explorer, Subject/Wiki/Event/Edge inspection, and metadata-only provenance browsing |

## 3. Pipeline Flows

### 3.1 Ingest (Wiki-first)

- **Source Admission**: Document uploads (`POST /api/graph/:botId/documents`) and Session completions (`SessionIngestor`) persist raw sources and enqueue an idempotent job (`graph_jobs` / `ingest_jobs`).
- **Parser (`ingest-parser`)**: Extracts `wikis` (subject identity, aliases, grounded attributes, grounded states) and `narratives` (time-anchored event narratives). Validated by `validateV5ParserCandidate()` against exact source spans.
- **Relation Abstractor (`ingest-abstractor`)**: Runs only when cross-subject narratives exist; produces strictly cross-subject event edges (`fact_kind = 'event'`, `state_slot_key IS NULL`, `from_subject_id <> to_subject_id`). Zero-edge events remain valid and are indexed for Event Activation.
- **Wiki Render & Publication**: `wiki-renderer.ts` renders deterministic Wiki markdown per subject; `graph-store.ts` atomically writes subjects, attributes, states, events, event memberships, event edges, evidence rows, and fact tokens.
- **Event Embedding**: `EventVectorIndex` indexes active event narratives into `graph_event_embeddings` asynchronously with bounded deadlines and retryable `embedding_status`. Dreaming being disabled never blocks Ingest completion.

### 3.2 Retrieve (Event-based Spreading Activation)

1. **Planner (`retrieve-planner`)**: Evaluates the current user message and recent turns. On skip (`retrieve: false`) or failure/timeout, fails open with an empty `MemoryContext` v2 (no legacy fallback).
2. **Query Parser (`retrieve-parser`)**: Extracts grounded query `subjects`, `narratives`, and `temporal` intent.
3. **Keyword Seeding (`KeywordMatcher`)**: Matches query subjects against active subject canonical names and merged aliases (`exact > normalized_exact > partial`, CJK/Latin aware, short-token guarded) without Subject embeddings.
4. **Event Activation & Expansion (`EventExpander`)**: Scores candidate events connected to seed subjects via `EventVectorIndex`, activates events above threshold, expands up to configured depth/budget atomically, and attaches structured Wiki attributes/states (including identity-only subjects).
5. **Storyteller (`retrieve-storyteller`)**: Synthesizes `[Graph Memory — Event Story]` from activated events; skipped for Wiki-only/state-only/identity-only nets; falls back to clearly labeled deterministic event facts on invalid refs or timeout.
6. **Revalidation & 3-Section Context (`context-builder.ts`)**: Revalidates every event, attribute (including identity-only entries), and state against live ACLs and non-revoked sources before assembling:
   - `[Graph Memory — Event Story]`
   - `[Graph Memory — Subject Attributes]`
   - `[Graph Memory — Subject States]`
   Delivered via HMAC-signed `RuntimeMemoryMiddleware` envelope without mutating native conversation history or system prompt caching.

### 3.3 Dreaming

- Runs asynchronously via `graph_dreaming_jobs` (disabled by default: `dreaming: { enabled: false, apply: false }`).
- Computes identity vectors in `graph_wiki_identity_embeddings`, finds high-similarity same-type subject pairs, verifies merge equivalence via `dreaming-verifier`, and rewrites canonical Wiki content via `dreaming-rewriter`.
- In dry-run (`apply: false`), records decisions in `graph_merge_decisions` without altering active subjects. In apply mode (`apply: true`), writes `graph_subject_redirects` (flattening chains) and updates canonical views; revoking a source recomputes affected states and invalidates stale redirects.

## 4. LLM Task Contract & Embeddings

### 4.1 7 Functional Graph LLM Tasks

| Task ID | Role | Purpose |
|---|---|---|
| `ingest-parser` | `graph_parser` | Wiki-first extraction of subjects, attributes, states, and event narratives |
| `ingest-abstractor` | `graph_relations` | Cross-subject `action` / `association` event edge extraction |
| `retrieve-planner` | `graph_query` | Decide whether to retrieve and rewrite standalone query |
| `retrieve-parser` | `graph_query` | Parse standalone query into subjects, narratives, and temporal intent |
| `retrieve-storyteller` | `graph_story` | Synthesize grounded Event Story with strict ref verification |
| `dreaming-verifier` | `graph_matcher` | Verify whether two candidate subjects represent the same entity |
| `dreaming-rewriter` | `graph_parser` | Consolidate merged subject Wiki attributes/states |

Non-Graph roles `agent_primary` (native Hermes Agent) and `graph_embedding` (vector encoder) remain separate. `hermes_agui/core/llm_task_contract.json` pins the exact current `taskFingerprint` with `compatibleTaskFingerprints: []`.

### 4.2 2 Active Vector Indexes

| Table (PG / SQLite) | Owner | Purpose |
|---|---|---|
| `graph_event_embeddings` | `EventVectorIndex` | Event narrative similarity for Event Activation |
| `graph_wiki_identity_embeddings` | `WikiIdentityVectorIndex` | Subject identity similarity for Dreaming candidate discovery |

Retired tables `graph_embeddings`, `graph_edge_embeddings`, and `graph_compiler_namespaces` are dropped by migration `023_graph_memory_cleanup.sql`.

## 5. Database Schema & Ownership Boundaries

- **Graph derived tables** (cleared by controlled Graph-only reset): `graph_pages`, `graph_page_revisions`, `graph_page_links`, `graph_page_sources`, `graph_subjects`, `graph_subject_aliases`, `graph_subject_attributes`, `graph_subject_states`, `graph_subject_state_evidence`, `graph_events`, `graph_event_memberships`, `graph_fact_edges`, `graph_fact_evidence`, `graph_event_edge_evidence`, `graph_fact_tokens` (retained for Explorer lexical search), `graph_event_embeddings`, `graph_wiki_identity_embeddings`, `graph_merge_decisions`, `graph_subject_redirects`, `graph_dreaming_jobs`, `graph_ingest_stage_artifacts`, `graph_ingest_keys`, `graph_jobs`, `task_deliveries`.
- **Preserved source & non-Graph tables** (never deleted by Graph-only reset): `graph_sources`, `graph_source_owners`, `graph_source_versions`, `bot_registry`, `thread_mappings`, `llm_*` control/release/prompt/audit tables, `deployment_epoch`, `deployment_fence`, and migration ledgers.

## 6. Jobs, Inspector & Security Invariants

- **Ingest Inspector stages**: `source_admission` → `parser` → `relation_abstractor` → `wiki_merge` (Wiki Render) → `publication` → `embedding` (`subject_matcher` removed).
- **ACL & Provenance**: Every query, Explorer read, and provenance read enforces `(principal, projectId, botId, visibility)` ownership boundaries. Revoking a source removes derived facts/states/embeddings and invalidates in-flight publication via source version fencing and pre-emission revalidation.
- **Configuration**: `graph.evolution.graphCompilerVersion`, `graph.retrievalMode`, and `graph.v4` are rejected at config parse time (`z.never()`). Retrieval tuning lives strictly under `graph.retrieval`.
