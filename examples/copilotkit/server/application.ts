import { RuntimeTools } from "./tools/runtime-tools";
import { LocalToolReceipts, PostgresToolReceipts, type ToolReceipts } from "./tools/receipts";
import type { ControlStore } from "./llm/control-store";
import { WikiGraphProvider } from "./graph/provider";
import { namespaceKey } from "./graph/wiki-store";
import { deploymentEpoch } from "./storage/epoch";
import { PostgresWikiStore } from "./graph/postgres-wiki-store";
import { V4Orchestrator } from "./memory/retrieval-orchestrator";
import type { PrepareManagedRun } from "./llm/run-pinning";
import { ContextAssembler } from "./memory/assembler";
import { validateComposition } from "./application-config";
import { configureGraphAuthority } from "./graph/access";
import { createCompletionApi } from "./graph/completion-api";
import { createGraphApi } from "./graph/api";
import { MemoryEvolution, type EvolutionOptions } from "./graph/evolution";
import type { Namespace } from "./graph/types";
import { RuntimeMemoryManager } from "./memory/runtime-memory-manager";
import { RuntimeMemoryMiddleware } from "./memory/middleware";
import { prepareRunInput } from "./memory/pipeline";
import { createGraphMemory, type GraphMemoryOptions } from "./graph-memory";
import { DelegationCoordinator, type DelegationSettings } from "./delegation";
import { createRuntimeHandler, type RuntimeSettings, type RuntimeThreads } from "./runtime";
import { createBotManagement, type BotManagementSettings } from "./bots/application";
import type { ThreadMappings } from "./storage/thread-mappings";
import { sameOrigin } from "./bots/api";

export interface ApplicationOptions {
  managedRun?: PrepareManagedRun;
  releases?: ControlStore;
  delegation?: DelegationSettings; graph?: GraphMemoryOptions; management?: BotManagementSettings; evolution?: EvolutionOptions;
  threadMappings?: ThreadMappings; graphCompletionToken?: string; evolutionTimer?: boolean;
}

/** Shared server-owned composition for interactive, managed and delegated runs. */
export function createApplication(initialBots: Record<string, RuntimeSettings>, options: ApplicationOptions = {}) {
  validateComposition(initialBots, options);
  const bots = { ...initialBots };
  const allow = { ...options.delegation?.allow };
  const management = options.management ? createBotManagement(options.management, bots, allow) : undefined;
  const graph = createGraphMemory({ ...options.graph, authorize: (scope, operation) => {
    if (options.graph && !options.graph.authorize(scope, operation)) return false;
    if (management) {
      const bot = management.manager.options.registry.get(scope.botId);
      return bot?.record.status === "active" && !bot.record.deletedAt &&
        bot.runtime.memory?.principal === scope.principal && bot.record.projectId === scope.projectId;
    }
    const bot = bots[scope.botId];
    return Object.hasOwn(bots, scope.botId) && (bot.memory
      ? bot.memory.principal === scope.principal && bot.memory.projectId === scope.projectId
      : scope.principal === "local-owner");
  } });
  const retained = (ns: Namespace, id: string) => {
    const stored = management?.manager.options.registry.get(id);
    const bot = management ? stored?.runtime : bots[id];
    const ownerAllowed = !management || !!options.management?.users.some(user => user.ownerId === stored?.record.ownerId &&
      user.principal === ns.principal && user.projectId === ns.projectId);
    if (options.management?.postgres) return !!stored && !stored.record.deletedAt && ownerAllowed &&
      stored.principal === ns.principal && stored.record.projectId === ns.projectId &&
      (!options.graph || options.graph.authorize({ principal: ns.principal, projectId: ns.projectId, botId: id }, "write"));
    return !!bot?.memory && !stored?.record.deletedAt && ownerAllowed &&
      bot.memory.principal === ns.principal && bot.memory.projectId === ns.projectId &&
      (!options.graph || options.graph.authorize({ principal: ns.principal, projectId: ns.projectId, botId: id }, "write"));
  };
  configureGraphAuthority(options, management, retained);
  const evolution = options.evolution ? new MemoryEvolution(options.evolution, ns => {
    const ids = ns.visibility === "project_shared" ? Object.keys(bots) : [ns.botId];
    return ids.some(id => !!bots[id] && retained(ns, id));
  }, retained, async () => { await management?.manager.sync(); }, ns => !options.management?.postgres ||
    options.management.users.some(user => user.principal === ns.principal && user.projectId === ns.projectId)) : undefined;
  if (options.graphCompletionToken !== undefined && !evolution) {
    throw new Error("Graph completions require Graph evolution");
  }
  const receiveCompletion = options.graphCompletionToken !== undefined
    ? createCompletionApi(evolution!.sessions, options.graphCompletionToken, async () => {
      const store=evolution!.options.provider.store;
      return store instanceof PostgresWikiStore ? deploymentEpoch(store.pool) : null;
    }) : undefined;
  const streamIngestion = receiveCompletion ? undefined : evolution?.sessions;
  if (management && evolution) management.manager.options.onChange = () => { void Promise.resolve(evolution.reconcile()).catch(() => { evolution.metrics.errors++; }); };
  const memory = new RuntimeMemoryMiddleware(
    new RuntimeMemoryManager(
      new V4Orchestrator(
        graph,
        options.graph?.v4Storyteller ?? options.graph?.provider?.v4Storyteller,
        options.graph?.provider?.runtimeDeadlineMs,
      ),
      new ContextAssembler(),
    ),
    graph.scope,
  );
  const provider = options.graph?.provider;
  const receipts: ToolReceipts = provider instanceof WikiGraphProvider && provider.store instanceof PostgresWikiStore
    ? new PostgresToolReceipts(provider.store.pool) : new LocalToolReceipts();
  const runtimeTools = new RuntimeTools(bots, memory.manager, graph.scope, receipts,
    options.releases && (id => options.releases!.resolve(id)), async (run, result) => {
      if (!result.context?.records.length) return true;
      if (!(provider instanceof WikiGraphProvider) || result.context.version !== 2) return false;
      if (options.graph && !options.graph.authorize(run, "query")) return false;
      for (const record of result.context.records) {
        const ns = { principal: run.principal, projectId: run.projectId, botId: run.botId, visibility: record.visibility };
        for (const source of record.sources) {
          if ((record.visibility === "bot_private" && source.botId !== run.botId) || !retained(ns, source.botId) ||
              (management && management.manager.options.registry.get(source.botId)?.record.status !== "active") ||
              !await provider.store.sourceValid(namespaceKey(ns), source)) return false;
        }
      }
      return true;
    });
  memory.tools = runtimeTools;
  const threads: RuntimeThreads | undefined = options.threadMappings && {
    store: options.threadMappings,
    scope: (botId, settings) => {
      const stored = management?.manager.options.registry.get(botId);
      const owner = options.management?.users.find(user => user.ownerId === stored?.record.ownerId &&
        user.projectId === stored?.record.projectId);
      const scope = management ? owner : settings.threadScope ?? settings.memory;
      if (!scope?.principal || !scope.projectId) throw new Error("Missing trusted scope for Runtime thread mapping");
      return { botId, principal: scope.principal, projectId: scope.projectId };
    },
  };
  const managedRun: PrepareManagedRun | undefined = options.managedRun && ((id, settings, input, prepare) => {
    const stored = management?.manager.options.registry.get(id);
    if (!stored || !stored.principal) throw new Error("Managed run requires a trusted registry binding");
    return options.managedRun!(id, settings, input, prepare,
      { principal: stored.principal, harness: stored.record.harness });
  });
  const runtime = createRuntimeHandler(bots, memory, management ? { allowed: (request, id) => {
    const identity = management.auth.authenticate(request);
    if (!identity) return false;
    try { return management.manager.owned(id, identity).record.status === "active"; } catch { return false; }
  } } : undefined, streamIngestion, threads,managedRun);
  const refresh = (handler: (request: Request) => Promise<Response>) => async (request: Request) => {
    try { await management?.manager.sync(); }
    catch { return new Response("Bot registry unavailable", { status: 503 }); }
    return handler(request);
  };
  const delegation = options.delegation ? new DelegationCoordinator(bots, { ...options.delegation, allow },
    (id, input) => managedRun ? managedRun(id,bots[id],input,value=>prepareRunInput(id,bots[id],value,memory))
      : prepareRunInput(id, bots[id], input, memory), streamIngestion, threads) : undefined;
  const dispatchRuntime = refresh(runtime);
  return {
    runtime: async (request: Request) => {
      if (management && (!management.auth.authenticate(request) || !sameOrigin(request))) {
        return Promise.resolve(new Response("Authentication required", { status: 401 }));
      }
      return dispatchRuntime(request);
    },
    runtimeTools: { handle: refresh(request => runtimeTools.handle(request)) },
    graph, management, evolution, graphCompletion: receiveCompletion && refresh(receiveCompletion),
    graphApi: createGraphApi({ management, session: async(ns,sources)=> {
      const sessions=sources.flatMap(source=>"kind" in source ? []:[source]);
      const mapped=await options.threadMappings?.browserThreads?.(ns,sessions) ?? sessions.map(()=>undefined);
      let index=0;return sources.map(source=>"kind" in source ? undefined:mapped[index++]);
    }, provider: options.graph?.provider, evolution, retained: (ns, id) => retained(ns, id) &&
      (!options.graph || options.graph.authorize({ principal: ns.principal, projectId: ns.projectId, botId: id }, "query")) }),
    ready: (management ? management.restore() : Promise.resolve()).then(async () => { await receipts.ready?.(); await evolution?.ready(); if (options.evolutionTimer !== false) evolution?.start(); }),
    close: () => {
      if (!evolution) return Promise.resolve(management?.close());
      return evolution.close().then(() => management?.close());
    },
    delegation: delegation && { handle: refresh(request => delegation.handle(request)) },
  };
}
