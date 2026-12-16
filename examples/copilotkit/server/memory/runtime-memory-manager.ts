import type { GraphScope } from "../graph-memory";
import { MemoryRetriever } from "./retriever";
import { ContextAssembler } from "./assembler";
import { V3Orchestrator } from "./v3-orchestrator";
import { V4Orchestrator } from "./v4-orchestrator";
import type { ConversationTurn } from "./planner";

export class RuntimeMemoryManager {
  constructor(
    readonly retriever: MemoryRetriever,
    readonly assembler = new ContextAssembler(),
    readonly v3 = new V3Orchestrator(retriever.graph),
    readonly v4 = new V4Orchestrator(retriever.graph),
  ) {}
  async prepare(scope: GraphScope, query: string, history: ConversationTurn[] = []) {
    const v4Context = await this.v4.prepare(scope, query, history, this.assembler);
    if (v4Context) return v4Context;
    const context = await this.v3.prepare(scope, query, this.assembler);
    if (context) return context;
    return this.assembler.assemble(await this.retriever.retrieve(scope, query));
  }
}
