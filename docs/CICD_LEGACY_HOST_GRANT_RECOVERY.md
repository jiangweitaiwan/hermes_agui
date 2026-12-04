# Operation 46551794400: legacy Host actAs grant recovery

Base: `267cf4f879cbe7553a8c7858799f8b4844768fe6`.

`legacy_host_grant.effective_grants()` derives a subtractive view only for clean
Recovery operation `46551794400`. It excludes exactly one grant:

```json
{"kind":"iam.serviceAccounts","resource":"hermes-host@copilotkit-agui.iam.gserviceaccount.com","role":"roles/iam.serviceAccountUser"}
```

Both Journal snapshots must match the operation intent and the full, unchanged
DEPLOYMENT_CONFIG hash; both must carry the same original Credential Receipt.
`verified_receipt()` independently reads the credential object and checks its
operation, config hash, six role names, Secret names and numeric versions before
Recovery uses the view. Missing/incomplete receipts cannot fall back to generation
creation for this exception. Any config or other grant change still fails the
original hash checks. Preparation template, pending lease and image/manifest
verification remain unchanged. No workflow input, migration framework or resource
is added.

Generation grant application and Authority Boundary use the same helper. The
separate HTTP Identity Broker grants only its existing fixed, conditioned SQL and
Tasks roles; it never grants `iam.serviceAccountUser` and needs no contract change.
The resumed credential path does not call either grant writer. It reads the old
Host SA policy and blocks if the Generation member still has the unwanted role,
including conditional bindings. It performs no IAM removal. The report records
`legacy_host_grant_correction` and `authority_boundary.task_accounts`,
`reserved_accounts`, and `conflicts`, including conflicts before blocking.

The base already contained temporary early returns in effective IAM denial
checks. These are removed: only an explicit DENIED response passes. Unknown,
permission errors or inherited effective access block deployment. Existing
troubleshooter permission gaps must be resolved by the operator; do not bypass
checks or expand deployment authority to make Recovery pass.

## Tasks producer evidence and outstanding live checks

Graph: `CloudTasksDelivery.enqueue()` takes `settings.serviceAccount` from the
runtime graph Tasks configuration and writes it to `httpRequest.oidcToken.serviceAccountEmail`.
Completion: `load_completion_tasks()` reads `AGUI_COMPLETION_TASKS_SERVICE_ACCOUNT`;
`CompletionTasks.enqueue()` writes that value to the same OIDC field. Neither
producer substitutes the Cloud Run execution SA. Tests exercise the emitted
requests with `hermes-tasks@copilotkit-agui.iam.gserviceaccount.com`.

The formal deployment config example now grants actAs only on hermes-tasks; the
Host environment example specifies hermes-tasks. Existing Graph runtime examples
already specify hermes-tasks (with a project placeholder).

The user confirmed through Cloud Shell that both live OIDC identities are
`hermes-tasks@copilotkit-agui.iam.gserviceaccount.com`. Codex used no GCP access.
For future verification, every Graph producer's pinned runtime config must have
`tasks.serviceAccount = hermes-tasks@copilotkit-agui.iam.gserviceaccount.com`, and
every Completion producer must have
`AGUI_COMPLETION_TASKS_SERVICE_ACCOUNT=hermes-tasks@copilotkit-agui.iam.gserviceaccount.com`.
If a mounted config or environment must change, stop and assess its existing
hash/template verification; this patch does not authorize template drift.

## Operator steps (Cloud Shell; Codex performs none)

1. Inspect the old Host SA policy and remove only the known Generation member:

   ```sh
   gcloud iam service-accounts get-iam-policy hermes-host@copilotkit-agui.iam.gserviceaccount.com --project=copilotkit-agui --format=json
   gcloud iam service-accounts remove-iam-policy-binding hermes-host@copilotkit-agui.iam.gserviceaccount.com --project=copilotkit-agui --member=serviceAccount:hermes-app-46551794400@copilotkit-agui.iam.gserviceaccount.com --role=roles/iam.serviceAccountUser --condition=None
   ```

   The removal command is for the confirmed unconditional binding. If inspection
   shows a condition, remove only the binding with that exact condition instead.
   Read back the policy to confirm absence. Preserve the expected binding on
   hermes-tasks and all other members/roles. Check effective actAs denial on the
   old Host as well; inherited grants must not leave access in place.

2. Confirm the Tasks producer values described above. Do not create SAs or other
   GCP resources, rotate credentials, rebuild images or delete Journal objects.

3. Keep the **original** DEPLOYMENT_CONFIG for this Recovery, including the legacy
   grant. Editing it now correctly causes a hash mismatch. The effective view
   excludes the grant without modifying the authenticated source.

4. Run the repaired workflow from a ref allowed by the existing WIF policy
   (currently main), with the existing independent `llm-deploy` reviewer:

   | Existing input | Value |
   | --- | --- |
   | deployment_mode | `clean-bootstrap` |
   | recovery_operation | `46551794400` |
   | source_run_id | empty (resolve the Journal's effective verified artifact) |
   | old_credential_version_override | empty (receipt already exists) |
   | confirm_reset | `RECOVER 46551794400 copilotkit-agui/hermes` |
   | deploy | `true` |

   Do not use a new source artifact or rerun an old workflow revision lacking
   this repair. Existing artifact-expiry, approvals and integrity checks still
   apply. Recovery itself retains its existing database-reset/deploy semantics;
   this patch only repairs the authority grant view.

5. For subsequent new operations, update the actual GitHub deployment variable
   by removing only the exact legacy grant, preserving every other setting.
   Keep an authenticated backup of the Recovery config. The GitHub variable API
   returned HTTP 403 in this session, so the remote variable was **not updated**.
   After Recovery, the committed active state's config hash still identifies the
   original config. A corrected desired config will require the existing explicit
   adoption review (`Desired configuration changed; explicit adoption review
   required`); this patch does not silently rewrite the active state, Journal or
   Receipt. Do not edit their hashes manually. New operations receive no exception.

## Validation

The Recovery Boundary regression was reproduced against the original
`267cf4f` CleanRollout implementation: it failed with the reported identity
intersection. With the repair, 231 Python tests passed across ten files covering
Recovery, Credential Receipts, Journal/config integrity, preparation templates,
image reuse and Completion tasks. Graph OIDC request and Identity Broker tests:
3 passed; 1 existing PostgreSQL-dependent test skipped without a test database.
No live GCP test was performed.

Tests used the canonical `scripts/run_tests.sh` with a PM-built dev/test +
`agui-cloud` environment. This Cloud filesystem makes `/var/tmp` read-only; the
runner's scratch directory was temporarily redirected to the writable system temporary directory for local tests
and the runner file restored byte-for-byte afterwards. This is not a shipped
runner change.

Repository static checks: 16 of 17 passed. The remaining `no-tmp` failure
contains eight pre-existing findings in unchanged config, documentation and
historical verification artifacts; no new file is listed. Code health reports
zero blocking or advisory findings. `git diff --check` passes.
