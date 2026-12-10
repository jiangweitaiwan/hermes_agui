import { CompilerTimeout } from "./budgets";
import { withGraphRelease } from "../llm/execution-release";
import { ChatConfig, chatClient } from "../llm/client";
import { backfillEdgeLexical } from "./edge-embedding";
import { z } from "zod";
import { WikiCompiler, WORKER_SHUTDOWN, type CompilerLLM } from "./compiler";
import { WikiStore } from "./wiki-store";
import { PostgresWikiStore } from "./postgres-wiki-store";
import { PostgresDocumentIngestor } from "./postgres-ingest-queue";
import type { IngestStore } from "./ingest-store";
import { DocumentIngestor } from "./ingest-queue";
import { WikiGraphProvider } from "./provider";
import { SessionIngestor } from "./session-ingestor";
import { NamespaceSchema, type Namespace } from "./types";

export interface EvolutionOptions { provider: WikiGraphProvider<WikiStore | PostgresWikiStore>; compiler: CompilerLLM; pollMs?: number; timeoutMs?: number; graphCompilerVersion?: "v1" | "v2" }
export function loadEvolution(provider: unknown, config: unknown): EvolutionOptions | undefined {
  if (!config || (config as any).enabled === false) return undefined;
  const value = z.object({ enabled: z.literal(true), graphCompilerVersion: z.enum(["v1","v2"]).default("v1"), pollMs: z.number().int().min(100).max(60000).default(1000),
    compiler: ChatConfig, timeoutMs: CompilerTimeout,
  }).strict().parse(config);
  if (!(provider instanceof WikiGraphProvider)) return undefined; // unavailable store stays fail soft
  return { provider, compiler: chatClient(value.compiler), pollMs: value.pollMs, timeoutMs: value.timeoutMs, graphCompilerVersion: value.graphCompilerVersion };
}
export class MemoryEvolution {
  readonly queue: DocumentIngestor | PostgresDocumentIngestor;
  readonly sessions: SessionIngestor<IngestStore>;
  readonly worker: WikiCompiler;
  readonly controller = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  readonly metrics = { ticks: 0, errors: 0, compiled: 0 };
  constructor(readonly options: EvolutionOptions, readonly authorized: (ns: Namespace) => boolean,
    readonly retained: (ns: Namespace, botId: string) => boolean, readonly refreshAcl: () => Promise<void> = async () => {}, readonly ownsNamespace: (ns: Namespace) => boolean = () => true) {
    if (!Number.isInteger(options.pollMs ?? 1000) || (options.pollMs ?? 1000) < 100) throw new Error("Invalid worker interval");
    this.queue = options.provider.store instanceof WikiStore ? new DocumentIngestor(options.provider.store)
      : new PostgresDocumentIngestor(options.provider.store);
    this.sessions = new SessionIngestor(this.queue, authorized);
    this.worker = new WikiCompiler(this.queue, options.compiler,CompilerTimeout.parse(options.timeoutMs),options.graphCompilerVersion);
    if (this.queue instanceof DocumentIngestor) this.queue.store.transaction(() => this.backfillOwnership(this.queue as DocumentIngestor));
    options.provider.beforeQuery = async () => { await this.refreshAcl(); await this.reconcile(); };
  }
  private backfillOwnership(queue: DocumentIngestor) {
    const store = queue.store;
    store.backfillOwners();
    for (const row of store.db.prepare(`SELECT DISTINCT s.ns,s.id,n.metadata FROM document_sources s
      JOIN namespaces n ON n.id=s.ns WHERE NOT EXISTS (SELECT 1 FROM source_owners o WHERE o.ns=s.ns AND o.source=s.id)`).all()) {
      const ns = NamespaceSchema.parse(JSON.parse(String(row.metadata)));
      store.db.prepare("INSERT OR IGNORE INTO source_owners VALUES (?,?,?)").run(row.ns, row.id, ns.botId);
      for (const page of store.db.prepare("SELECT page FROM pages WHERE ns=?").all(row.ns)) {
        for (const source of store.read(store.active(String(row.ns), String(page.page))!).sources) {
          if ("kind" in source && source.sourceId === row.id) store.db.prepare("INSERT OR IGNORE INTO source_owners VALUES (?,?,?)").run(row.ns, row.id, source.botId);
        }
      }
    }
  }
  reconcile(): void | Promise<void> {
    if (this.queue instanceof PostgresDocumentIngestor) return this.reconcileDurable(this.queue);
    const queue = this.queue, store = queue.store;
    for (const row of store.db.prepare(`SELECT DISTINCT o.ns,o.source,o.bot,n.metadata FROM source_owners o
      JOIN namespaces n ON n.id=o.ns JOIN document_sources s ON s.ns=o.ns AND s.id=o.source WHERE s.deleted=0`).all()) {
      const ns = NamespaceSchema.parse(JSON.parse(String(row.metadata)));
      if (!this.retained(ns, String(row.bot))) queue.revoke(ns, String(row.source));
    }
    for (const row of store.db.prepare("SELECT o.*,n.metadata FROM page_owners o JOIN namespaces n ON n.id=o.ns").all()) {
      const ns = NamespaceSchema.parse(JSON.parse(String(row.metadata)));
      if (!this.retained(ns, String(row.bot))) store.transaction(() => queue.withdraw(String(row.ns), String(row.page)));
    }
  }
  private async reconcileDurable(queue: PostgresDocumentIngestor) {
    await this.refreshAcl();
    for (const row of await queue.ownerships()) {
      const ns = NamespaceSchema.parse(row.metadata);
      if (!this.ownsNamespace(ns) || this.retained(ns, row.bot)) continue;
      if (row.source) await queue.revoke(ns, row.source);
      if (row.page) await queue.withdraw(ns, row.page);
    }
  }
  async ready() {
    if (this.queue instanceof PostgresDocumentIngestor) await this.queue.ready();
    await this.reconcile();
  }
  start() {
    if (this.timer || this.running || this.controller.signal.aborted) return;
    this.schedule();
  }
  private schedule() {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.running = this.tick().catch(() => { this.metrics.errors++; }).finally(() => {
        this.running = undefined;
        if (!this.controller.signal.aborted) this.schedule();
      });
    }, this.options.pollMs ?? 1000);
    this.timer.unref();
  }
  private async indexVectors(ns:Namespace,signal:AbortSignal){
    const index=async()=>{
      await backfillEdgeLexical(this.options.provider.facts,ns);
      await this.options.provider.edgeVectors?.update(ns,signal);
      await this.options.provider.retrieval?.vectors?.update(ns,signal);
    };
    const releases=this.queue instanceof PostgresDocumentIngestor?this.queue.releases:undefined;
    if(releases)return withGraphRelease(await releases.active(),index);
    return index();
  }
  async processJob(id: string, signal = this.controller.signal) {
    if (!(this.queue instanceof PostgresDocumentIngestor)) throw new Error("Durable job storage required");
    await this.refreshAcl(); await this.reconcile();
    const ns = await this.queue.namespaceForJob(id);
    if (!this.ownsNamespace(ns) || !this.authorized(ns)) throw new Error("Job authorization denied");
    await this.worker.processJob(ns, id, signal);
    await this.indexVectors(ns,signal);
    return this.queue.status(ns, id);
  }
  async tick() {
    this.metrics.ticks++; await this.refreshAcl(); await this.reconcile();
    const namespaces = this.queue instanceof PostgresDocumentIngestor ? await this.queue.namespaces()
      : this.queue.store.db.prepare("SELECT metadata FROM namespaces ORDER BY id").all().map(row => NamespaceSchema.parse(JSON.parse(String(row.metadata))));
    for (const ns of namespaces) {
      this.controller.signal.throwIfAborted();
      // Shared jobs are explicitly administrator-authorized. Session origins are checked above.
      if (!this.ownsNamespace(ns) || !this.authorized(ns)) continue;
      const id = await this.worker.runNext(ns, this.controller.signal);
      if (id) {
        if ((await this.queue.status(ns, id)).state === "completed") this.metrics.compiled++;
        else this.metrics.errors++;
      }
      await this.indexVectors(ns,this.controller.signal);
    }
  }
  async close() {
    clearTimeout(this.timer); this.controller.abort(WORKER_SHUTDOWN);
    await this.running;
    this.options.provider.beforeQuery = undefined;
  }
  /** Revoke source and every explicitly shared copy of its session provenance. */
  revoke(ns: Namespace, source: string) { this.queue.revokeCopies(ns, source); }
}
