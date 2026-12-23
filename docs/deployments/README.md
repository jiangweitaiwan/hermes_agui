# Actual deployment reports

Each timestamped JSON report records observed results from an actual authorized deployment.
These are immutable evidence, not Desired State, live inventory, operation instructions,
authorization or recovery checkpoints. Never add a prospective change note here.

## For implementation planning

Follow the [deployment change workflow](../deployment/CHANGE_WORKFLOW.md).
List reports for the affected project/region; use each report's internal timestamp (not
filename ordering alone). Inspect the newest relevant report and, if it covers only a
subsystem or operation, the latest report covering the other affected resources. Read
newer incomplete/failed attempts rather than silently discarding them. Capture relevant
target SHA(s), completed changes, preserved configuration, unresolved issues and explicit
evidence limitations. If the last recorded baseline is ambiguous, state that uncertainty.

For deployment, follow [CODEX_DEPLOYMENT.md](../CODEX_DEPLOYMENT.md) and query live state
again. Historical results cannot substitute for fresh probes. New actual results receive
a new timestamped report; never overwrite existing evidence.
