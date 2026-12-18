import type { GraphMemoryPort, GraphHit, GraphScope, GraphQuery } from "../graph-memory";
import type { V4MemoryNet } from "../graph/memory-net";
import { MemoryPlanner } from "./planner";
import { V4Storyteller } from "./storyteller";

/** Read-only fixture provider; never learns or writes conversation data. */
export class FakeGraphProvider implements GraphMemoryPort {
  readonly planner = new MemoryPlanner({ json: async (_s, data: any) => ({ retrieve: true, query: String(data?.currentMessage ?? "query") }) });
  readonly v4Storyteller = new V4Storyteller();
  constructor(readonly hits: GraphHit[]) {}
  private allowed(scope: GraphScope) {
    return this.hits.filter(hit => hit.principal === scope.principal &&
      hit.projectId === scope.projectId && (hit.visibility === "project_shared" || hit.source.botId === scope.botId));
  }
  async query(scope: GraphScope, request: GraphQuery) {
    return { status: "ok" as const, hits: this.allowed(scope).slice(0, request.limit) };
  }
  readonly v4 = {
    query: async (scope: GraphScope, query: string): Promise<{ status: "ok"; net: V4MemoryNet }> => {
      const allowed = this.allowed(scope);
      const provenance = allowed.map((h, i) => ({
        ref: `src:${i}`,
        source: h.source,
        visibility: h.visibility,
        namespace: { principal: h.principal, projectId: h.projectId, botId: h.source.botId, visibility: h.visibility },
      }));
      const wikiAttributes = allowed.map((h, i) => ({
        ref: h.recordId,
        attributeId: h.recordId,
        subjectId: `sub:${i}`,
        subjectName: h.recordId,
        kind: "background",
        text: h.content,
        isSeed: true,
        namespace: { principal: h.principal, projectId: h.projectId, botId: h.source.botId, visibility: h.visibility },
        evidenceRefs: [`src:${i}`],
      }));
      const net: V4MemoryNet = {
        query: { subjects: [], narratives: [], temporal: { kind: "unspecified" } },
        temporal: { kind: "unspecified" },
        seeds: [],
        subjects: [],
        events: [],
        edges: [],
        wikiSections: [],
        wikiAttributes,
        wikiStates: [],
        provenance,
        activationPaths: [],
        truncated: false,
        truncationReasons: [],
        stats: {
          querySubjectCount: 0,
          matchedSeedCount: wikiAttributes.length,
          matchKinds: { exact: wikiAttributes.length, normalized_exact: 0, partial: 0 },
          depthCandidates: [],
          missingVectorEvents: 0,
        },
      };
      return { status: "ok", net };
    },
    validateNet: async (scope: GraphScope, net: V4MemoryNet): Promise<{ status: "ok"; net: V4MemoryNet }> => {
      const allowed = new Set(this.allowed(scope).map(h => h.recordId));
      return {
        status: "ok",
        net: { ...net, wikiAttributes: (net.wikiAttributes ?? []).filter(a => allowed.has(a.ref)) },
      };
    },
  };
  async write() { return { status: "disabled" as const }; }
}
