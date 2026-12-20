import { WikiIdentityVectorIndex } from "./wiki-identity-embedding";
import { ControlStore } from "../llm/control-store";
import { repairCanonicalKnowledge } from "./canonical-wiki-repair";
import { CompilerTimeout, EmbeddingBudgets } from "./budgets";
import { withGraphRelease } from "../llm/execution-release";
import { ChatConfig, EncoderConfig, chatClient, embeddingClient } from "../llm/client";
import { V2RetrievalStore } from "./graph-retrieval-store";
import { EventVectorIndex } from "./event-embedding";
import { PostgresWikiStore } from "./postgres-wiki-store";
import { PostgresDocumentIngestor } from "./postgres-ingest-queue";
import { GcsGraphObjects } from "./objects";
import { GraphBrowser } from "./browser";
import { parseQuery } from "./browser-query";
import { SessionIngestor } from "./session-ingestor";
import { wikiHealth } from "./health";
import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { NamespaceSchema } from "./types";
import { WikiStore, safePath, namespaceKey } from "./wiki-store";
import { DocumentIngestor } from "./ingest-queue";
import { WikiCompiler, WORKER_SHUTDOWN } from "./compiler";
import { ControlSettings } from "../llm/control-contract";
import { managedIngest } from "../llm/control-ingest";

const Config = z.object({ namespace: NamespaceSchema, timeoutMs: CompilerTimeout, embeddingBudget: EmbeddingBudgets, embedding: EncoderConfig.optional(), compiler: ChatConfig.optional(), llmControl: ControlSettings.optional() }).strict();
function jsonFile(filename: string, limit: number) {
  const path = safePath(filename);
  if (!statSync(path).isFile() || statSync(path).size > limit) throw new Error("Invalid input file size");
  const text = readFileSync(path, "utf8");
  if (Buffer.byteLength(text) > limit) throw new Error("Input file size limit");
  return JSON.parse(text);
}
/** Local OS administrator boundary, same as the Part 1 CLI. Never an HTTP/model tool.
 * Deployment config owns scope; the untrusted upload JSON contains no ACL or filesystem path.
 */
async function work(queue: DocumentIngestor | PostgresDocumentIngestor, config: z.infer<typeof Config>, jobId?: string) {
  if (!config.compiler) throw new Error("Compiler configuration required");
  const worker = new WikiCompiler(queue, chatClient(config.compiler), config.timeoutMs);
  const controller = new AbortController(), cancel = () => controller.abort(WORKER_SHUTDOWN);
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  try { return { processedJobId: await (jobId ? worker.processJob(config.namespace, jobId, controller.signal) : worker.runNext(config.namespace, controller.signal)) ?? null }; }
  finally { process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel); }
}
async function rebuildEventVectors(store: WikiStore | PostgresWikiStore, config: z.infer<typeof Config>, dryRun = false, identity = false) {
  if (!config.embedding) throw new Error("Embedding config required");
  const route = config.llmControl?.mode === "managed" && "registry" in config.embedding ? { ...config.embedding, managed: true } : config.embedding;
  const events = identity ? new WikiIdentityVectorIndex(new V2RetrievalStore(store), embeddingClient(route), config.embeddingBudget) : new EventVectorIndex(new V2RetrievalStore(store), embeddingClient(route), config.embeddingBudget);
  if (!dryRun) {
    for (let batch = 0; batch < 40000; batch++) {
      const before = events.metrics.indexed;
      await events.update(config.namespace, new AbortController().signal);
      if (events.metrics.indexed === before) break;
    }
  }
  const readiness = await events.readiness(config.namespace);
  const partial=events.metrics.failures || readiness.missing || readiness.stale;
  if(partial && !dryRun)process.exitCode=1;
  return { status: partial ? "partial" : "ok", ...events.metrics, readiness };
}
export async function main(args: string[]) {
  const [root, configPath, command, value] = args;
  if (!root || !configPath) throw new Error("DATA_ROOT and SERVER_CONFIG required");
  const config = Config.parse(jsonFile(configPath, 16384));
  const backend = process.env.AGUI_STORAGE_BACKEND ?? "local";
  if (!["local", "gcp"].includes(backend)) throw new Error("Invalid storage backend");
  const store = backend === "gcp" ? new PostgresWikiStore(process.env.AGUI_RUNTIME_DATABASE_URL ?? "",
    new GcsGraphObjects(process.env.AGUI_GCS_BUCKET ?? "")) : new WikiStore(root);
  if (store instanceof PostgresWikiStore && store.objects instanceof GcsGraphObjects) await store.objects.ready();
  const queue = store instanceof PostgresWikiStore ? new PostgresDocumentIngestor(store) : new DocumentIngestor(store), ns = config.namespace;
  if (queue instanceof PostgresDocumentIngestor) { await queue.store.ready(); await queue.ready(); }
  const id = () => { if (!value) throw new Error("Scoped job/source ID required"); return value; };
  const actions: Record<string, () => unknown> = {
    enqueue: async () => ({ jobId: await queue.enqueue(ns, jsonFile(id(), 6291456)), status: "accepted" }),
    jobs: async () => Promise.all((await store.browserJobs(namespaceKey(ns))).map(async row => {
      const job = await queue.status(ns, row.id);
      return { id: job.id, sourceId: job.source, version: job.version, state: job.state, attempt: job.attempt, error: job.error };
    })),
    work: () => work(queue, config), process: () => work(queue, config, id()),
    health: async () => {
      if (queue instanceof DocumentIngestor) return wikiHealth(queue, ns);
      const browser = new GraphBrowser(queue.store, ns, parseQuery(new URL("http://localhost/?scope=" + ns.visibility), "health"), () => true);
      const result = await browser.health(); await browser.revalidate(); return result;
    },
    "knowledge-repair": async () => {
      const options = value ? z.object({apply:z.boolean().default(false),after:z.string().default(""),limit:z.number().int().min(1).max(512).default(128)}).strict().parse(jsonFile(value,16384)) : {apply:false};
      const report = await repairCanonicalKnowledge(new V2RetrievalStore(store),ns,options);
      if (report.failed) process.exitCode = 1;
      return report;
    },
    reindex: async () => {
      await store.reindex(ns);
      return { status: "ok" };
    },
    vectors: () => rebuildEventVectors(store, config, false),
    "event-vectors": () => rebuildEventVectors(store, config, false),
    "event-readiness": () => rebuildEventVectors(store, config, true),
    "identity-vectors": () => rebuildEventVectors(store, config, false, true),
    "identity-readiness": () => rebuildEventVectors(store, config, true, true),
    "maintenance-vectors": async () => {
      if(config.llmControl?.mode!=="managed" || !(store instanceof PostgresWikiStore))throw new Error("Managed PostgreSQL maintenance required");
      const admin=new ControlStore(process.env.AGUI_LLM_ADMIN_DATABASE_URL??"",config.llmControl);
      try{return await admin.transaction(async client=>{
        const permission=await client.query("SELECT has_function_privilege(current_user,'hermes_agui_runtime.initialize_empty_1024()','EXECUTE') AS allowed");
        if(!permission.rows[0]?.allowed)throw new Error("Maintenance authority required");
        const fence=await client.query("SELECT closed AND jobs_closed AS closed FROM hermes_agui_runtime.deployment_fence WHERE singleton FOR SHARE");
        if(!fence.rows[0]?.closed)throw new Error("Closed maintenance fence required");
        await client.query("SET LOCAL idle_in_transaction_session_timeout=0");
        await client.query("SELECT pg_advisory_xact_lock_shared(92017012)");
        return withGraphRelease(await admin.active(),async()=>({events:await rebuildEventVectors(store,config),wikiIdentity:await rebuildEventVectors(store,config,false,true)}));
      });}finally{await admin.close();}
    },
    share: async () => ({ status: "accepted", jobId: await new SessionIngestor(queue).share(ns, id()) }),
    rebuild: async () => { await queue.rebuild(ns); return { status: "queued" }; },
    status: async () => {
      const job = await queue.status(ns, id());
      return { id: job.id, sourceId: job.source, version: job.version, state: job.state, attempt: job.attempt, error: job.error };
    },
    cancel: async () => { await queue.cancel(ns, id()); return { status: "ok" }; },
    retry: async () => { await queue.retry(ns, id()); return { status: "ok" }; },
    delete: async () => { await queue.revoke(ns, id()); return { status: "ok" }; },
    revoke: async () => { await queue.revokeCopies(ns, id()); return { status: "ok" }; },
  };
  try {
    const releases=await managedIngest(queue,config.llmControl,config.compiler,config.embedding);
    try{
    if (!Object.hasOwn(actions, command)) throw new Error("Unknown graph management command");
    if(releases && ["vectors","event-vectors","event-readiness","identity-vectors","identity-readiness"].includes(command))return await withGraphRelease(await releases.active(),async()=>actions[command]());
    return await actions[command]();
    }finally{await releases?.close();}
  } finally { await store.close(); }
}
// No raw source, endpoint response, or secret is included in error output.
main(process.argv.slice(2)).then(result => console.log(JSON.stringify(result))).catch(() => {
  console.error("Graph ingest command failed; check server config, scoped IDs and input schema."); process.exitCode = 1;
});
