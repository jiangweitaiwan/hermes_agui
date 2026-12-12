# CI/CD Simplification implementation report

## Phase status

- Phase 1 — Implemented: independent native GCP build/preflight path; no GitHub Run ID,
  release manifest, deployment journal, generated login or identity broker dependency.
- Phase 2 — Implemented: `docs/CODEX_DEPLOYMENT.md` is the operating guide; root AGENTS.md
  now describes this fork and requires deployment documentation maintenance.
- Phase 3 — **Deployed and tested**, 2026-12-12. Evidence:
  [immutable deployment record](deployments/2026-12-12-phase3.json).
- Phase 4 — Implemented and tested: shared Basic CI on push/PR/manual; manual full acceptance.
- Phase 5 — Implemented after successful Phase 3: legacy deployment framework removed;
  cleaned backend images rebuilt and actually deployed. Final evidence is below.

## Real deployment acceptance

Cloud Build `692ac468-a48d-4cc2-9aa2-2f5a6eaf0022` built tracked source
`74ba862a203b9b7cc300edb506108adba7f2be9f` and verified its manifest and image labels.

| Image | Digest |
|---|---|
| hermes-host | `sha256:5a4e33fcd02ffcc4a65bd60386cc971fb7016d0c7d98fab01e090101e12c1fda` |
| hermes-runtime | `sha256:6bc8915d348477f721d1226bde08e298944957fb1437a5f89e08fac6f1b8ae19` |

Revisions: Runtime `hermes-runtime-00026-buy`, Host `hermes-host-00018-lew`,
Worker `hermes-worker-00018-kud`. All received 100% traffic after candidate checks.
Completion, Reconcile and the existing migration Job received the matching images.
All non-image pod settings were compared with the saved live descriptions and preserved.

Host migration 009 and Runtime migration 020 already existed; no production migration,
backup restore, reset, credential rotation, IAM change or configuration publication occurred.
The old journal prefix contained no objects; no active GitHub workflow or Cloud Build was
controlling the environment. Both fences were open; roles could log in. Before promotion,
delivery was paused and no Host run/Graph job was running. Original queue/scheduler states
were restored. The existing pending application Graph job was preserved.

Actual smoke used one clearly named private test Bot. Document ingest accepted duplicated
sentences; all seven normalized quote positions selected the first exact occurrence. Inspector
retained Parser raw output, normalized data, issues and usage; Matcher was accepted with no
provider metadata or raw provider response. Publication and embedding completed. A real chat
turn then passed through the existing Completion Job into Session ingest; its 16 evidence rows
retained `assistant_unverified`. Twelve wiki vectors and eighteen edge vectors had dimension
2048. Cross-Bot evidence access returned 404. Canonical health returned 200 on all services;
unauthorized application requests were rejected. Completion and Reconcile executions succeeded.

Active Release remained `release-1a13689f-29b3-4898-9adb-aa7729203c57`; five releases and
one draft remained. Original four Bots and three threads were retained; the isolated smoke
added one Bot and one thread. No production Graph data was erased or regenerated.

The Vercel status on original latest main `6e6335e` was successful; it includes the latest
Graph Ingest frontend. `https://hermes-agui.vercel.app/` served 200, Firebase login worked,
and authenticated Bot/Graph reads were successful against the deployed Runtime. The user
confirmed main auto-deploys Vercel. No direct Vercel credentials were required.

## Final test results

- Python application: 163 passed across 38 files (157 application + 6 integrity).
- Node application: 347 passed, 9 conditional tests skipped.
- Real disposable PostgreSQL LLM contracts: 17 passed.
- Browser: 13 passed (LLM console 4, chat/routing 4, Memory Explorer 3, Graph V2 1,
  Inspector 1). Inspector also passed a regression assertion through its real API after
  fixing deterministic Matcher display to read normalizedOutput; the assertion failed
  before the fix. Frontend build includes TypeScript checking.
- Typecheck/frontend build and migration integrity passed.
- Repository check: 16 of 17 checks passed, including changed-code health. Existing no-tmp
  findings remain in `host-config.yaml` and historical verification artifacts.
- Security audits **failed** on existing dependencies: npm reported 54 high/7 critical
  advisories; Python reported `opentelemetry-api==1.45.1`, `GHSA-mf5v-w3w3-f6cg`.
  Dependency upgrades are outside this CI/CD change; the audit gates are retained.

Deployment preparation fixed real blockers: source archive permissions under umask 077,
proxy-sized streaming source uploads, stale additive-020 grant checksum, and Host startup
rejecting its source-owned compatible fingerprint list. Test fixtures were updated for the
2048-dimensional schema, Inspector's terminal/review contracts and isolated PostgreSQL
outboxes/Bot registries. No application test failure was converted into a false pass.

## Limits and not verified acceptance

- The exact Host allowlist rejects tag hostnames with 400. It was preserved; canonical Host
  health passed immediately after promotion. Runtime/Worker tag health passed before promotion.
- Existing Host event-driven completion is disabled; weekly schedules were preserved. The
  native Completion Job was explicitly executed to validate session delivery.
- No eligible historical needs_review Parser artifact existed in the inspected baseline.
  Historical revalidation and injected provider/publication faults were tested locally,
  not executed against unrelated production jobs.
- Branch protection inspection returned GitHub HTTP 403; required-check settings are unverified.
- Full acceptance cannot be described as green while dependency audits remain failing.

## Maintenance

Update `docs/CODEX_DEPLOYMENT.md` in the same change as deployment-affecting code, config,
migrations or compatibility. Deployment reports record evidence; future deployments do not
consume them as control state. The final inventory below records the completed cleanup.


## Final deployment after cleanup — Deployed and tested

Cloud Build `f6556f88-8765-42d7-91bc-8f3a226b088c` successfully built backend source
`397b8b4bd382734e2f45869a321394af8b57c279`, whose GitHub push and PR Basic CI both passed.
Subsequent commits change tests, CI documentation and frontend only; frontend is independently
published by the existing Vercel main integration. Frontend fix `ede6693` uses the existing
normalizedOutput API contract and requires no backend config or migration.

| Image | Digest | Serving revision |
|---|---|---|
| Host | `sha256:29331109798882a33649f41a0e8270b44893351ca122204fa25cc36ae4f2e279` | `hermes-host-00020-qid` |
| Runtime | `sha256:22e50cd751fe9c3ffc8fb8ce17475561958ec5d7bd715a0f882682f4939f32a2` | `hermes-runtime-00028-siv` |
| Worker (same Runtime image) | `sha256:22e50cd751fe9c3ffc8fb8ce17475561958ec5d7bd715a0f882682f4939f32a2` | `hermes-worker-00020-nep` |

All receive 100% traffic. Completion, Reconcile and migration Jobs use matching digests.
Non-image pod specs and functional annotations were compared and preserved. Canonical health
returned 200 on all three services. Native Completion and Reconcile executions succeeded.
Final DB verification confirmed both smoke jobs completed with embeddings, 16 assistant_unverified
Session evidence rows, 12 wiki vectors and 18 edge vectors, all dimension 2048; original
Bots/threads, five releases, one draft and Active Release remained intact. Both fences are open.
Document and Session reads succeeded; cross-Bot access returned 404. No migration was necessary.

## New flow and retained tools

1. GitHub runs `scripts/test.sh`: Python, Node, PostgreSQL contracts and frontend build.
2. Optional manual `scripts/acceptance.sh` adds browser suites and both real dependency audits.
3. Codex reads the operating guide, inventories live state, runs native preflight/build,
   inspects immutable digests, pauses delivery/drains, updates Cloud Run and Jobs by digest,
   checks canonical health/data and restores original delivery state.
4. Main independently deploys frontend through the existing Vercel integration.

The only deployment helpers are preflight.sh (12 lines) and build.sh (28 lines). They wrap
native gcloud operations and source provenance, without durable deployment control state.
Cloud Build, image definitions, additive SQL, migration checksums, real migration entrypoints,
registry upgrade/import, runtime leases/epoch/fences, graph retries and completion delivery
remain because they build or run the application safely. Compatibility test wrappers call the
shared test scripts. Historical records are evidence, never required deployment input.

## Deleted code, workflows and scale

Phase 5 commit `397b8b4` deletes 62 legacy files (8,473 lines in deleted files), including
23 Python deployment modules and launcher, credential broker/preparation/recovery/schema-catalog
TypeScript modules, their dedicated tests, old setup/redirect scripts and obsolete configs.
Its Git diff is the exact deletion inventory. Historical migration SQL was not changed.
Deployment-only executable source removed totals 4,759 lines; the two native helpers total
40 lines. These counts exclude retained generic Cloud Build/image definitions and application
migration/recovery code. Workflow count changed from three to two: removed llm-ci/llm-images
orchestration is replaced by ci.yml and manual llm-acceptance.yml. Neither grants GCP/OIDC access.

## GCP cleanup inventory

- Removed temporary ingest-candidate/codex-candidate traffic tags from all three services.
- Retained old revisions for native rollback; retained Cloud SQL, data bucket, Artifact Registry,
  application service account, secrets, migration Job, application queues and schedulers.
- No deployed broker service or broker service account was found. No journal objects were found
  under the inspected legacy prefix. No IAM bindings, identity pools, credentials or resources
  in the differently named historical project were deleted.
- Queue delivery returned to RUNNING; all three original schedules returned to ENABLED with
  their existing weekly timing/timezone. No scheduling or completion policy was changed.
- The synthetic private smoke Bot is retained with its evidence for review and is disabled
  after final frontend verification; production Bots are untouched.

## Remaining gates

Basic CI passes; full acceptance is not green because both dependency audits genuinely fail
as listed above. Fixing existing dependency advisories is separate work. Existing repository
no-tmp findings and inability to read branch protection remain explicitly unverified/limited.
Final main CI and Vercel publication checks are attached to PR #11; they are independent of
the already completed native GCP deployment. No deployment approval is pending.
