# CI/CD Simplification implementation report

## Phase status

- Phase 1 — Implemented: independent native GCP build/preflight path; no GitHub Run ID,
  release manifest, deployment journal, generated login or identity broker dependency.
- Phase 2 — Implemented: `docs/CODEX_DEPLOYMENT.md` is the operating guide; root AGENTS.md
  now describes this fork and requires deployment documentation maintenance.
- Phase 3 — **Deployed and tested**, 2026-12-12. Evidence:
  [immutable deployment record](deployments/2026-12-12-phase3.json).
- Phase 4 / Phase 5 — Pending at this checkpoint. Legacy code has not yet been removed.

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

## Test results at the Phase 3 checkpoint

- Python application: 157 passed across 37 files.
- Node application: 368 passed, 9 conditional tests skipped.
- Real disposable PostgreSQL LLM contracts: 17 passed.
- LLM console browser: 4 passed; Graph V2 browser: 1 passed; Memory Explorer: 3 passed.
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

## Limits and unfinished acceptance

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
consume them as control state. GCP cleanup inventory and final code/workflow counts follow
once Phase 4/5 are complete.
