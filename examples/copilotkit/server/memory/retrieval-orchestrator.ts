import type { createGraphMemory, GraphScope } from "../graph-memory";
import type { ContextAssembler } from "./assembler";
import type { MemoryContext } from "./types";
import type { ConversationTurn, MemoryPlanner } from "./planner";
import { V4Storyteller, deterministicEventFacts, type V4StoryResult } from "./storyteller";
import { assembleV4Context } from "./context-builder";

export interface V4Trace {
  mode: "v4";
  status: string;
  plannerDecision: "retrieve" | "skip" | "failed" | "none";
  reasonCode: string;
  querySubjectCount: number;
  matchedSeedCount: number;
  matchKinds: { exact: number; normalized_exact: number; partial: number };
  depthCandidates: number[];
  activatedEvents: Array<{ eventId: string; score: number; depth: number }>;
  truncationReasons: string[];
  subjectKnowledgeCount: number;
  missingProjectionCount: number;
  netEdgeCount: number;
  missingVectorEvents: number;
  durationMs: number;
  inputBytes: number;
  outputBytes: number;
}

const EMPTY_CONTEXT: MemoryContext = { version: 2, records: [] };

/**
 * V4 Orchestrator: Planner -> Parser -> Keyword Matcher -> Event Expander -> Wiki -> Storyteller -> Revalidate -> Context.
 * Never falls back to V2/V3 global edge search on skip, empty, or failure.
 */
export class V4Orchestrator {
  constructor(
    readonly graph: ReturnType<typeof createGraphMemory>,
    readonly planner?: MemoryPlanner,
    readonly storyteller = new V4Storyteller(),
    readonly deadlineMs = 8000,
    readonly observe?: (trace: V4Trace) => void,
  ) {
    if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 15000) {
      throw new Error("Invalid runtime deadline");
    }
  }

  async prepare(
    scope: GraphScope,
    message: string,
    history: ConversationTurn[],
    assembler: ContextAssembler,
  ): Promise<MemoryContext | undefined> {
    if (!this.graph.v4Enabled) return undefined;

    const start = performance.now();
    const inputBytes = Buffer.byteLength(message);
    const baseTrace = (): V4Trace => ({
      mode: "v4",
      status: "empty",
      plannerDecision: "none",
      reasonCode: "unknown",
      querySubjectCount: 0,
      matchedSeedCount: 0,
      matchKinds: { exact: 0, normalized_exact: 0, partial: 0 },
      depthCandidates: [],
      activatedEvents: [],
      truncationReasons: [],
      subjectKnowledgeCount: 0,
      missingProjectionCount: 0,
      netEdgeCount: 0,
      missingVectorEvents: 0,
      durationMs: 0,
      inputBytes,
      outputBytes: 0,
    });
    const finish = (partial: Partial<V4Trace>, context: MemoryContext): MemoryContext => {
      const trace: V4Trace = {
        ...baseTrace(),
        ...partial,
        durationMs: performance.now() - start,
        outputBytes: Buffer.byteLength(JSON.stringify(context)),
      };
      this.observe?.(trace);
      return context;
    };

    const signal = AbortSignal.timeout(this.deadlineMs);

    // 1. Planner
    let standaloneQuery = message;
    if (this.planner) {
      const planned = await this.planner.plan(message, history, signal);
      if (planned.status === "failed") {
        return finish({ status: "planner_failed", plannerDecision: "failed", reasonCode: `planner_${planned.reason}` }, EMPTY_CONTEXT);
      }
      if (!planned.result.retrieve) {
        return finish({ status: "planner_skip", plannerDecision: "skip", reasonCode: "planner_skip" }, EMPTY_CONTEXT);
      }
      standaloneQuery = planned.result.query;
    }

    // 2. Parser -> Keyword Matcher -> Event Expander -> Wiki Lookup
    const expanded = await this.graph.v4Query(scope, standaloneQuery, undefined, signal);
    if (expanded.status === "rejected") throw new Error(`Graph request rejected: ${expanded.reason}`);
    if (expanded.status === "disabled") return undefined;
    if (expanded.status === "empty") {
      return finish({
        status: "empty",
        plannerDecision: this.planner ? "retrieve" : "none",
        reasonCode: expanded.reason,
        truncationReasons: expanded.warnings,
      }, EMPTY_CONTEXT);
    }
    if (expanded.status !== "ok") {
      return finish({
        status: "unavailable",
        plannerDecision: this.planner ? "retrieve" : "none",
        reasonCode: "expander_unavailable",
      }, EMPTY_CONTEXT);
    }

    const net = expanded.net;
    const netSummary = (n: typeof net) => ({
      querySubjectCount: n.stats.querySubjectCount,
      matchedSeedCount: n.stats.matchedSeedCount,
      matchKinds: n.stats.matchKinds,
      depthCandidates: n.stats.depthCandidates,
      activatedEvents: n.events.map(e => ({ eventId: e.eventId, score: e.activationScore, depth: e.depth })),
      truncationReasons: n.truncationReasons,
      subjectKnowledgeCount: n.subjectKnowledge.length,
      missingProjectionCount: n.stats.missingProjections ?? 0,
      netEdgeCount: n.edges.length,
      missingVectorEvents: n.stats.missingVectorEvents,
    });

    if (!net.events.length && !net.subjectKnowledge.length) {
      return finish({
        ...netSummary(net),
        status: "empty",
        plannerDecision: this.planner ? "retrieve" : "none",
        reasonCode: "empty_net",
      }, EMPTY_CONTEXT);
    }

    // 3. Storyteller (automatically skipped when net.events.length === 0)
    const told = await this.storyteller.tell(standaloneQuery, net, signal);

    // 4. Final Revalidation before emitting context (§8)
    const refreshed = await this.graph.validateV4Net(scope, net, signal);
    if (refreshed.status === "rejected") throw new Error(`Graph request rejected: ${refreshed.reason}`);
    if (refreshed.status !== "ok" || signal.aborted) {
      return finish({
        ...netSummary(net),
        status: "revalidation_unavailable",
        plannerDecision: this.planner ? "retrieve" : "none",
        reasonCode: "revalidation_unavailable",
      }, EMPTY_CONTEXT);
    }

    // If the live Net changed during story generation, never emit the stale LLM story.
    const finalNet = refreshed.net;
    let finalStory: V4StoryResult = told;
    const netChanged = JSON.stringify(finalNet) !== JSON.stringify(net);
    if (netChanged) {
      finalStory = finalNet.events.length
        ? { status: "deterministic_fallback", story: deterministicEventFacts(finalNet), eventRefs: finalNet.events.map(e => e.ref), wikiRefs: [] }
        : { status: "skipped", story: "", eventRefs: [], wikiRefs: [] };
    }

    // 5. Dual-section Context Assembly
    const context = assembleV4Context(finalNet, finalStory, scope, assembler);
    return finish({
      ...netSummary(finalNet),
      status: `v4_${finalStory.status}`,
      plannerDecision: this.planner ? "retrieve" : "none",
      reasonCode: netChanged ? "revalidated_changed" : finalStory.status,
    }, context);
  }
}
