# Runtime-managed Graph memory tools

Runtime owns tool schema, trusted Bot permissions, Graph ACLs, retrieval and pinned
LLM releases. Hermes accepts an HMAC signed per-run catalog in `runtimeTools`, bound
to Bot/principal/project/canonical thread/run, original release and a short admission
expiry. Browser `tools`, context and arbitrary forwardedProps remain unsupported.

Set `allowedRuntimeTools: ["graph_memory_search"]` only in trusted Runtime static Bot
or management template configuration. The Host needs `runtime_tools_url` and, on
Cloud Run, `runtime_tools_audience` in its ServerConfig or management template.
The URL is server configuration; it never comes from the catalog or tool arguments.
The invocation uses per-Bot bearer and existing service OIDC headers. Runtime verifies
an active native parent through `/bots/{bot_id}/runtime-tools/parent` before and after
dispatch. New invocations and receipt replays recheck current permissions/provenance.

The only MVP tool is `graph_memory_search({query})`: nonblank standalone query, at most
2048 characters and 4096 UTF-8 bytes; no extra arguments. Runtime dispatches the existing
Query Parser → keyword matching → Event Expander → Storyteller/fallback → final
revalidation → canonical three-section ContextAssembler. No rewrite/Planner LLM is used.
Responses distinguish ok, empty, invalid_request, denied, timeout, cancelled,
unavailable and limit_exceeded. Context stays within the existing 4096-byte/20-record
assembler budget and complete JSON responses stay within 8192 bytes before the Host's
untrusted reference-data wrapper. No graph vectors, raw documents or credentials are
returned.

A Run admits at most three searches, including `/recall <query>` prefetch. Receipt key
includes principal/project/Bot/canonical thread/run/toolCallId; argument reuse conflicts
fail closed. PostgreSQL admission locks the run row and commits the receipt before
external execution. Concurrent retries wait for its result; crashed owners are not
executed again. Receipts are run-specific, expire after 24 hours, and are pruned in bounded
batches. Single-process development uses bounded local receipts. They do not replace
native Session history or create a cross-session knowledge cache.

Ordinary language, including “上次”, “之前” and “繼續”, never triggers prefetch. The native
Agent decides when to call the tool and resolves query references itself. `/recall`
requires an explicit complete query, preserves the original user message, and injects
only a signed run-local reference envelope. It shares retrieval and budget with tools;
its context does not become a fabricated tool call/result pair.

The Host registers generic proxy handlers in an execution-owned native tool overlay,
transmits context explicitly to isolated workers, and rebuilds cached agents when the
catalog changes. The authorized Runtime toolset remains directly visible in native tool
assembly instead of becoming a deferred plugin catalog. Normal native assistant tool calls/results are persisted/replayed by
Hermes, including after restart when the frontend sends only the new user message.
Completion ingestion continues to include only user and assistant answers. Results
are untrusted historical snapshots, with provenance and retrieval time; native
compaction may summarize or remove them. Later revocation does not erase previously
obtained Session messages, answers or summaries. Strict historical erasure and real
provider prompt-cache/latency measurements remain outside this MVP.

For schema grants, maintenance release migration and coordinated restart, follow
[the deployment protocol](CODEX_DEPLOYMENT.md) and select the necessary operation
from its Desired State index; already compatible releases skip upgrade/publication.
