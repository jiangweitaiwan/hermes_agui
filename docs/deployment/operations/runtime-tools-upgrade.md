# Runtime tools and release compatibility reconciliation

## Purpose and target postconditions

Use the target source's signed run-bound catalog and task contract with a verified compatible
Active Release/draft, matched Host/Runtime configuration and PostgreSQL invocation receipts.
Only upgrade an incompatible release; a compatible release is preserved. Config-only drift
requires the scoped config fix, not publication. Do not switch running pinned calls to latest,
rewrite old prompts/releases/fingerprints or use an unverified old Host as fallback.

## Applicability, decision and skip

| Status | Read-only evidence / decision |
|---|---|
| SATISFIED | Target verifier accepts Active Release; draft candidate validates; source-ledger schema/effective receipt grants, matching Host/task artifacts and trusted templates/endpoint/audience verified; incompatible work drained. Skip upgrade/publication; preserve pins. |
| REQUIRED | Proven supported historical release incompatibility or trusted config drift, with maintenance, authorization and compatibility prerequisites available. Execute only the differing substep. |
| BLOCKED | Snapshot integrity failure, unsupported historical shape/key, conflicting overrides, incompatible live execution, missing authorization or unexplained fences. No publish/promotion. |
| UNKNOWN | Missing DB/config/IAM/schema access or unverified consumers/pins. Stop dependent changes; do not call upgrade as a probe. |

## Read-only probes

1. Use protocol discovery for current ledger/schema and effective grants. Migration
   `025_runtime_tools.sql` adds receipts. `deploy/gcp/runtime-tools-grants.sql` grants Runtime
   SELECT/INSERT/DELETE on `runtime_tool_runs` and SELECT/INSERT/UPDATE on
   `runtime_tool_receipts`. Host receives no Graph write permission. Check actual privileges
   and Cloud PostgreSQL receipt backend; an in-memory store is local single-process only.
2. Compare actual active release with **target** policy via the following read-only check,
   from `examples/copilotkit`, using private `RUNTIME_CONFIG` and existing approved admin DSN
   bound as `AGUI_LLM_ADMIN_DATABASE_URL`. Only booleans/fingerprints may leave private storage:

   ```sh
   node --import tsx --input-type=module - <<'JS'
   import {readFileSync} from 'node:fs';
   import {ControlSettings, candidate, deployedTaskContract} from './server/llm/control-contract.ts';
   import {ControlStore} from './server/llm/control-store.ts';
   const input=JSON.parse(readFileSync(process.env.RUNTIME_CONFIG,'utf8'));
   const policy=ControlSettings.parse(input.llmControl);
   const store=new ControlStore(process.env.AGUI_LLM_ADMIN_DATABASE_URL,policy);
   try {
     await store.ready();
     const release=await store.active(); // invokes target verifySnapshot; does not pin/publish
     const draft=await store.pool.query('SELECT config,prompts FROM hermes_agui_runtime.llm_drafts WHERE scope=$1',[policy.scope]);
     if(draft.rows.length!==1) throw new Error('Draft unavailable');
     candidate(draft.rows[0].config,policy,draft.rows[0].prompts);
     console.log(JSON.stringify({activeCompatible:true,draftCompatible:true,
       taskFingerprint:deployedTaskContract().taskFingerprint}));
   } catch { console.error('Compatibility unresolved: inspect privately; no upgrade authorized by this probe'); process.exitCode=1; }
   finally { await store.close(); }
   JS
   ```

   Export `RUNTIME_CONFIG` as a private filename before this command. Failure alone does not
   distinguish corruption, unavailable access, bad policy and supported incompatibility.
   With approved read access, inspect the joined `llm_active_release` / `llm_releases` row and
   `llm_drafts` privately. The target `historical(row)` and `migratePromptOverrides()` in
   `control-upgrade.ts` validate supported historical integrity/shape and key conversion;
   compare `candidate(raw.llm, policy, migrated.prompts)` to the persisted fingerprint and
   validate the migrated draft too. These pure functions perform no writes. Failures are
   BLOCKED/UNKNOWN, not authorization to force an upgrade. Never log snapshots/prompts/DSNs.
3. Compare target `deployedTaskContract()` with packaged
   `hermes_agui/core/llm_task_contract.json`, actual image provenance and mounted consumer
   policies. The current source exposes a **single current** task fingerprint, no previous
   executable fingerprint. Do not restore the obsolete dual-contract rule.
4. Read `llm_run_pins`, Host running runs and Runtime jobs/leases with owner-approved aggregate
   queries; verify no incompatible execution remains. Historical pins are not automatically
   deleted. Inspect every approved static Bot/native management template's
   `allowedRuntimeTools`, Host `server.runtime_tools_url` / `runtime_tools_audience` (or
   management `ProvisionTemplate` fields), Runtime service audience/invoker allowlist and
   existing Host→Runtime invoker IAM. Missing inventory is UNKNOWN.

`node --import tsx server/llm/control-cli.ts upgrade "$RUNTIME_CONFIG"` without `--apply`
only hashes/validates a **local** candidate. It does not inspect live Active/Draft or fences;
never use that output as live compatibility evidence.

## Preconditions

Authorized release/config conversion; verified backup/PITR and object generations; source
ledger/schema/grants; supported historical shape and conflict-free active/draft overrides;
known fence ownership; both Runtime execution/job fences closed, Host admission/delivery
closed, affected queue/schedulers paused and active incompatible runs/jobs drained. Verify
pin compatibility rather than deleting pins. Preserve separate admin, executor and reader
capabilities and numeric secret pins. No-traffic revisions do not fence side effects.

## Procedure

1. Under protocol maintenance, run only pending Runtime migrations via the existing
   schema-owner migrator. Apply missing effective `runtime-tools-grants.sql` privileges as
   owner. Do not repeat migrations or create Host Graph write grants.
2. For proven incompatible supported releases only, from target source and private config:

   ```sh
   node --import tsx server/llm/control-cli.ts upgrade "$RUNTIME_CONFIG" --apply
   ```

   This is the actual source CLI for `control-upgrade.ts` (there is no separate
   `llm/control-upgrade` shell command). It serializes insert + Active pointer + draft + audit
   in a transaction, checks closed Runtime fences, migrates supported prompt keys and removes
   retired planners, preserving unpublished tuning and historical rows. Conflicting/unknown
   keys abort. An empty control plane needs explicit fresh-install bootstrap authorization;
   it is not an inferred image-upgrade action.
3. Recheck target verifier and draft. A compatible release skips step 2 even if config or
   schema needs a fix. Configure `allowedRuntimeTools: ["graph_memory_search"]` only where
   explicitly approved; omission denies exposure/execution. Managed Bots inherit the trusted
   template on registry refresh; removal revokes new invocations despite old Host catalogs.
   Preserve namespace ACLs. Use the Runtime internal invoke URL and canonical service audience
   from target examples for matching Host fields. Keep Bot bearer + Cloud Run OIDC headers,
   service-account allowlist and existing invoker grant; IAM changes need separate authorization.
   Never pass endpoints/credentials through model arguments or expose the route to browser origins.
4. Build/reuse Host with the source-generated task artifact and matched Runtime/Worker inputs.
   Promote compatible consumers under fences; verify authenticated communication, real receipt
   persistence and affected [Graph smoke](../smoke/graph-memory.md) before reopening.

## Verification, interruption / failure / rollback

Rerun the read-only verifier, schema/grants/config/pin comparison and serving-digest checks.
A normal turn has zero retrieve planner/prefetch; native tool execution and subsequent
turn/restart replay do not search again. Receipts expire after 24 hours with bounded pruning
on admission; crashed in-flight calls fail timeout/unavailable instead of double execution.
Per-run cross-instance admission shares the three-search budget, including `/recall` prefetch.

Before apply, a failed gate means no publication. After a timeout/partial rollout, rediscover
Active/Draft/audit and serving consumers: committed upgrade means skip publication and complete
only compatible remaining consumers; failed transaction leaves prior state. Unknown outcome or
unknown fence owner blocks promotion. `CURRENT` is not a substitute for full postconditions.
Historical releases remain inspectable through the upgrade reader but fail closed for incompatible
execution. Rollback requires verified old code/schema/policy/tool/task compatibility; do not
restore a pointer to an incompatible release or assume old Host understands signed metadata.
Prefer forward fix while maintaining fences. Provider cache/latency needs real evidence;
hermetic tests prove neither production IAM nor provider behavior.

Source: `server/llm/control-cli.ts`, `control-upgrade.ts`, `control-contract.ts`,
`server/tools/runtime-tools.ts` and `tests/runtime-tools*.test.ts` under `examples/copilotkit/`;
Host configuration and `deploy/gcp/{host,runtime}.managed.example.*`.
