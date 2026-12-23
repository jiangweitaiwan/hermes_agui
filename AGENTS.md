# Hermes AG-UI — Contributor Guide

This repository extends Hermes Agent with a Python AG-UI Host and a TypeScript
CopilotKit Runtime, Graph Worker, LLM Management Console and Vercel frontend.
The upstream Hermes CLI/gateway/plugin code remains in the tree. Prefer small MVP
changes using existing entry points over new frameworks.

## Application map

- `hermes_agui/`: Python Host, durable sessions, completion/reconcile and storage migrations.
- `examples/copilotkit/server/`: Runtime/API, Graph ingestion/retrieval, registry and workers.
- `examples/copilotkit/frontend/`: frontend. `examples/copilotkit/tests/`: Node/PG/browser contracts.
- `tests/hermes_agui/`: Python application tests; `scripts/run_tests.sh` is the Python runner.
- `deploy/gcp/`: images, runtime examples and additive SQL grants.
- `docs/CODEX_DEPLOYMENT.md`: stable deployment entry point.

## Deployment and operational changes

Choose the workflow before editing or deploying:

- **Deploy:** start at `docs/CODEX_DEPLOYMENT.md`, then the exact target's
  `deploy/gcp/deployment.state.json` and its current `releaseNote`. Discover live state and
  load only applicable operation runbooks; perform only proven differences. Do not edit
  specs during a deployment to bypass drift or a gate.
- **Implement:** if infra, config, secret references, migrations, service dependencies, build
  inputs, compatibility or required readiness might change, follow
  `docs/deployment/CHANGE_WORKFLOW.md` before making deployment-contract edits. Inspect the
  latest applicable report(s) in `docs/deployments/`, compare with current desired/source,
  then update the manifest and templates/contracts and add a standalone version note in
  `docs/deployment/releases/` linked by `releaseNote` in the same change.
- Do not edit `docs/CODEX_DEPLOYMENT.md` for ordinary releases or feature-specific deployment
  guidance. It changes only when the reusable general procedure changes. Version rationale,
  source compatibility differences and known pending gates belong in the release note.
  Operation index entries are short applicability/probe/completion criteria plus a runbook
  reference; detailed commands belong in reusable `docs/deployment/operations/` runbooks.
  Ordinary app changes without contract impact need no deployment-document update.

Reports are immutable historical evidence, not live state, execution instructions or
authorization. Derive SQL/build/task details from target source and preserve unmanaged
settings/data. Before deploying verify exact target commit and live environment. Do not
introduce deployment orchestration or recovery state machines without explicit approval. Never reset production data or perform
destructive infrastructure changes without explicit authorization.
GitHub CI must not need production GCP credentials; CD runs through authorized Codex
operations. The independent deployment passed Phase 3; the legacy deployment orchestrator is removed.
Use `scripts/test.sh` for shared Basic CI and `scripts/acceptance.sh` for manual full acceptance.
GitHub skips the application gate only for verified documentation-only changes (ordinary
Markdown in `docs/`, `README.md`, `CONTRIBUTING.md`); manual runs, mixed changes and
unknown diffs always run the full Basic CI. Do not skip tests based on versioned filenames:
remove retired-only assertions alongside their implementation and preserve live behavior contracts.
Runtime job recovery, graph retries, DB leases and completion delivery are application
features: do not remove them as deployment orchestration.

## Working rules

- Read the area's AGENTS.md before editing; the routing table below covers upstream areas.
- Preserve per-conversation prompt caching, profile boundaries and pinned release contracts.
  Never mutate a published prompt/release or historical migration to force compatibility.
- Use additive migrations. Preserve Graph Memory, bot/thread/session data, source ACLs,
  provenance and immutable evidence. Use isolated namespaces for write/LLM smoke tests.
- Never log credentials, DSNs, tokens or raw production artifacts. Secrets stay in existing
  secret references; local scratch belongs in ignored `work/`.
- Provision Python through `pm.build_env` with isolated HERMES_HOME/HERMES_RUNTIME_DIR;
  never mutate project environments with raw pip/uv. Keep lockfiles and upper bounds.
- Run Python via `scripts/run_tests.sh`, with disposable local PostgreSQL for DB tests.
  Node: `npm ci --ignore-scripts --no-audit --no-fund`, `npm test`, `npm run build` in
  `examples/copilotkit`. Full acceptance includes PG/browser and dependency audits.
- Tests assert behavior, not source text. Never bypass an application failure to green CI.
- Keep core capability narrow; extend existing adapters/plugins/skills where appropriate.
  Do not import bundled plugins into core. Profile-aware paths use `get_hermes_home()`.
- Facades retain public imports; behavior belongs in focused sibling modules. Avoid dead
  configuration, redundant wrappers and swallowed errors. Document config/API changes.

## Routing Table

| Area | Read | Covers |
|---|---|---|
| `run_agent.py`, `agent/` | `agent/AGENTS.md` | turn phases, message-flow invariants, compression, model/aux resolution, i18n |
| `cli.py`, `hermes_cli/` | `hermes_cli/AGENTS.md` | CLI mixins, slash registry, config system, skins, `hermes update`, profiles / multiplex |
| `gateway/` | `gateway/AGENTS.md` | adapters, message guards, streaming, notifications, token locks, § Profile scope |
| `plugins/platforms/` new adapter | `gateway/platforms/ADDING_A_PLATFORM.md` | step-by-step adapter guide |
| `tools/`, `toolsets.py`, `model_tools.py` | `tools/AGENTS.md` | adding tools, registry, toolsets, delegation, session-scoped surface tools |
| `plugins/`, `hermes_cli/plugins*.py` | `plugins/AGENTS.md` | plugin kinds, native compat contract, in-tree policy, boundary lint |
| `plugin-catalog/` | `plugin-catalog/README.md` | catalog admission rules (mirrored in the developer guide; keep identical) |
| `tui_gateway/`, `ui-tui/` | `tui_gateway/AGENTS.md` | process model, JSON-RPC transport, slash flow |
| `skills/`, `optional-skills/`, `agent/curator*.py` | `skills/AGENTS.md` | frontmatter, authoring standards, curator |
| `cron/`, kanban | `cron/AGENTS.md` | scheduler invariants, job fields, kanban dispatcher |
| `tests/` | `tests/AGENTS.md` | runner, placement, OS markers, `wine2e`, banned test shapes |
| `pm/`, `pyproject.toml` | `pm/AGENTS.md` | pinning policy, PM-owned environments, release-age rule |
| `hermes_platform/` | `hermes_platform/AGENTS.md` | host facts, resolvers |
| `acp_adapter/` | `website/docs/developer-guide/acp-internals.md` | ACP server for editors |
| `providers/` | `providers/README.md` | `ProviderProfile` registry and ABC |

PR workflow: `CONTRIBUTING.md` (maintainers: the `hermes-agent-dev` skill, not shipped here).
