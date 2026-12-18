import { chatClient, embeddingClient } from "../llm/client";
import { MemoryPlanner } from "../memory/planner";
import { V4Storyteller } from "../memory/storyteller";
import { RetrievalConfig } from "./query-config";
import { QueryParser } from "./query-parser";
import { EventExpander } from "./event-expander";
import { V2RetrievalStore } from "./graph-retrieval-store";
import { EventVectorIndex } from "./event-embedding";
import type { Encoder } from "./embedding";
import type { EmbeddingBudgetValues } from "./budgets";
import type { GraphEntry, GraphMemoryPort, GraphQuery, GraphQueryResult, GraphScope, GraphWriteResult } from "../graph-memory";
import { PostgresWikiStore } from "./postgres-wiki-store";
import { GcsGraphObjects } from "./objects";
import { WikiStore } from "./wiki-store";
import { WikiRetriever } from "./retriever";
import type { WikiOptions } from "./types";

export class WikiGraphProvider<T extends WikiStore | PostgresWikiStore = WikiStore> implements GraphMemoryPort {
  readonly retriever: WikiRetriever;
  readonly facts: V2RetrievalStore;
  readonly eventVectors?: EventVectorIndex;
  v4?: EventExpander;
  planner?: MemoryPlanner;
  v4Storyteller?: V4Storyteller;
  runtimeDeadlineMs?: number;
  beforeQuery?: () => void | Promise<void>;
  readonly metrics = { queries: 0, hits: 0, errors: 0, totalMs: 0, lastMs: 0 };
  constructor(
    readonly store: T,
    timeoutMs = 2000,
    options: { encoder?: Encoder; embeddingBudget?: EmbeddingBudgetValues } = {},
  ) {
    this.retriever = new WikiRetriever(store, timeoutMs);
    this.facts = new V2RetrievalStore(store);
    this.eventVectors = options.encoder ? new EventVectorIndex(this.facts, options.encoder, options.embeddingBudget) : undefined;
  }
  async query(_scope: GraphScope, _query: GraphQuery, _signal: AbortSignal): Promise<GraphQueryResult> {
    return { status: "disabled" };
  }
  async write(_scope: GraphScope, _entry: GraphEntry, _signal: AbortSignal): Promise<GraphWriteResult> {
    return { status: "disabled" };
  }
  close() { return this.store.close(); }
}

function configureRetrieval<T extends WikiStore | PostgresWikiStore>(
  provider: WikiGraphProvider<T>,
  config: ReturnType<typeof RetrievalConfig.parse>,
) {
  provider.runtimeDeadlineMs = config.runtimeDeadlineMs;
  if (!config.queryParser) return;
  const plannerCfg = config.planner ?? config.queryParser;
  provider.planner = new MemoryPlanner(chatClient(plannerCfg), "registry" in plannerCfg ? null : plannerCfg.timeoutMs);
  provider.v4Storyteller = config.storyteller
    ? new V4Storyteller(chatClient(config.storyteller), "registry" in config.storyteller ? null : config.storyteller.timeoutMs)
    : new V4Storyteller();
  provider.v4 = new EventExpander(
    provider.facts,
    provider.retriever,
    new QueryParser(chatClient(config.queryParser), "registry" in config.queryParser ? null : config.queryParser.timeoutMs),
    provider.eventVectors,
    config.retrieval,
    () => provider.beforeQuery?.(),
  );
}

export function loadWiki(options?: WikiOptions): (GraphMemoryPort & { close(): void }) | undefined {
  if (!options?.enabled) return undefined;
  if (!options.dataRoot) throw new Error("Wiki dataRoot required");
  const config = RetrievalConfig.parse(options);
  const timeout = options.timeoutMs ?? 2000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30000) throw new Error("Invalid wiki timeout");
  let store: WikiStore | undefined;
  try {
    store = new WikiStore(options.dataRoot, options);
    store.cleanup();
    const encoder = options.embedding ? embeddingClient(options.embedding) : undefined;
    const provider = new WikiGraphProvider(store, timeout, { encoder, embeddingBudget: config.embeddingBudget });
    configureRetrieval(provider, config);
    return provider;
  } catch {
    store?.close();
    return { query: async () => ({ status: "unavailable" }), write: async () => ({ status: "disabled" }), close() {} };
  }
}

/** Cloud startup is fail-fast and never opens wiki.sqlite or an application-local Markdown root. */
export async function loadDurableWiki(options?: WikiOptions) {
  if (!options?.enabled) return undefined;
  const config = RetrievalConfig.parse(options);
  const timeout = options.timeoutMs ?? 2000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30000) throw new Error("Invalid wiki timeout");
  const objects = new GcsGraphObjects(process.env.AGUI_GCS_BUCKET ?? "");
  await objects.ready();
  const store = new PostgresWikiStore(process.env.AGUI_RUNTIME_DATABASE_URL ?? "", objects, options);
  try {
    await store.ready();
    const encoder = options.embedding ? embeddingClient(options.embedding) : undefined;
    const provider = new WikiGraphProvider(store, timeout, { encoder, embeddingBudget: config.embeddingBudget });
    configureRetrieval(provider, config);
    return provider;
  } catch (error) { await store.close(); throw error; }
}
