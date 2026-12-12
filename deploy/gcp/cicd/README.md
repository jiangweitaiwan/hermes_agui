# Migration integrity baseline

The former GitHub deployment pipeline, recovery journal, clean bootstrap and identity broker
have been removed after the successful independent deployment. Current operations:
[Codex Deployment Guide](../../../docs/CODEX_DEPLOYMENT.md).

`migration-baseline.json` is retained solely for `python3 -m scripts.ci.migration_gate`:
reviewed historical SQL/grant checksums cannot silently change; new migrations must append.
It does not authorize production DDL and is not a release manifest or recovery state.

Basic CI: `bash scripts/test.sh`. Manual full acceptance: `bash scripts/acceptance.sh`.
