# Deployment-contract changes (implementation workflow)

Use this when implementing a feature, not to deploy an already prepared commit.
[CODEX_DEPLOYMENT.md](../CODEX_DEPLOYMENT.md) is the stable deployment procedure;
do not append feature/version instructions to it.

## 1. Establish the last recorded baseline

Before editing deployment specifications, read [deployment report guidance](../deployments/README.md).
Choose the newest report by its internal timestamp for the affected environment and scope;
include the latest relevant report for other scopes when the newest is partial. Read later
failed/incomplete attempts too, if any. Record report paths, target SHA(s), known deployed
contracts and evidence limitations. No report is proof of current live state or approval.
If there is no usable report, explicitly record unknown and require fresh discovery before
dependent deployment. Do not read every historical upgrade note.

## 2. Determine deployment impact

Compare baseline, existing [Desired State](../../deploy/gcp/deployment.state.json) and
the proposed source change. Check topology, images/build inputs, config/env/secret references,
IAM, delivery, migrations/grants, task/release/checkpoint compatibility, model/index identity,
required maintenance, rollout order, frontend and verification. Distinguish already-deployed
changes from new requirements and preserve rules. An ordinary implementation with no deployment
contract impact needs no manifest or release note edit (image differences are discovered normally).

## 3. Update the current desired specification

For a deployment-contract change, update the manifest and affected source/templates/tests in
the same change. Replace superseded requirements rather than append an upgrade history.
Retain source-derived rules, immutable migrations, preservation and authorization boundaries.
Resolve documented baseline/desired discrepancies explicitly. Reported facts may inform the
desired target, but never grant new infrastructure, IAM, provider activation or data mutation
permission; unresolved actual-state disagreement blocks dependent deployment.

The manifest defines **what** is required. Its `operations` array is a concise index of
reusable exceptional conversions/readiness gates (`id`, applicability, probe summary,
phase, dependencies, runbook path, completion). No command sequences, prior-version
narratives or historical reports in this array. Put **how** in
[operation runbooks](operations/), split read-only discovery from authorized mutation,
and specify completion, skip, blocker, interruption and rollback conditions.
Keep an operation while supported source states may need it; no-op when already satisfied.
Remove it only when applicability is retired or replaced with equivalent supported checks.

## 4. Write a separate current release note

Create `docs/deployment/releases/YYYY-MM-DD-<change>.md`. Use a unique suffix if needed.
Update the manifest's single repo-relative `releaseNote` to this file. Old notes remain
historical context; deployers do not read the chain. If another contract-changing release
is committed before deployment, write a new note covering **all** outstanding contract
differences from the latest recorded baseline, not just the last commit. Keep exact current
requirements in the manifest/source and procedures in runbooks.

Use this short structure:

- **Scope / source:** what changed and relevant target source or implementation report.
- **Recorded baseline:** report paths, recorded SHA, relevant observed facts and limitations.
- **Desired change:** manifest fields and affected resources/contracts, what remains unchanged.
- **Deployment implications:** which indexed operations may be needed, dependencies, risks,
  authorization and required acceptance evidence; link methods rather than duplicating commands.
- **Status:** repository verification vs. actual deployment; no manufactured live results.

Notes describe why and what applies to this version. They do not authorize action or prescribe
an upgrade chain. Never write a prospective note in `docs/deployments/`.

## 5. Review handoff

- Confirm manifest JSON parses; all image/feature/operation/dependency references and paths
  resolve and the current release note exists under `docs/deployment/releases/`.
- Check effective source/config/migration/test contracts and affected verification.
- Confirm `git diff -- docs/CODEX_DEPLOYMENT.md` is empty unless the **general** procedure
  changed. Justify such a change separately in review. Version-specific guidance does not
  belong there, even if it affects several releases.
- Confirm historical reports and old notes were not edited to imply new live results.
- Report contract impact (or none), baseline, note and verification to the reviewer.
  Deploying is a separate authorized task using the stable protocol and fresh live discovery.
