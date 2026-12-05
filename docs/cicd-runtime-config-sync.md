# CI/CD Runtime Config synchronization

Clean Bootstrap now selects the Runtime Config Secret from the existing
Preparation Job mount at `/etc/hermes/runtime.json`. Unmounted volumes are not
sources. Ambiguous mounts or a different Candidate Secret source block deployment.
The deployment resolves `latest` to an ENABLED numeric Secret version once and
CAS saves `{name, version}` in the operation Journal's `runtime_config` field.
The original `DEPLOYMENT_CONFIG`, intent and credential receipt are unchanged.

After Generation credential preparation (including receipt-based Recovery), and
before `reset-preflight`, the existing Preparation update mechanism replaces only
the mounted file's Secret item version. It records the expected normalized
Template hash and a hash including the image before mutation, then compares the
complete returned Template with the derived expected Template. All unrelated
fields remain subject to verification. Runtime and Worker Candidate updates use
the same Journal pin through the existing binding options and expected Templates.
The Job keeps that version for `reset-preflight`, `isolate` and `seal`.

For legacy Recovery operation `46551794400`, this change carries the explicit
operator authorization to correct version `1` to ENABLED version `8`; it records
`runtime_config_correction` without altering the original intent or receipt.
Other legacy operations without a pin fail closed and require their own explicit
authorization. Once a pin exists, repeated Recovery never resolves `latest` again.
Existing receipt recovery continues to reuse the Generation identity, DB roles
and Secret versions, without running credential generation again.

This is a code change, not a production Recovery execution. Deploy through the
existing deploy-only/Image Reuse workflow with the same Recovery operation and
original deployment configuration. Do not delete the Journal or recreate credentials.
The changed CI Python, Python CI tests and documentation paths are allowed by
`scripts/ci/reuse_build.py`; no Runtime TypeScript or image build input changes
are required. The normal reuse source/artifact/policy validation still applies.
