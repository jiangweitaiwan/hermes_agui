import type { GraphScope } from "../graph-memory";
import { ContextAssembler } from "./assembler";
import { V4Orchestrator } from "./retrieval-orchestrator";
import type { ConversationTurn } from "./planner";
import type { MemoryContext } from "./types";

const EMPTY_CONTEXT: MemoryContext = { version: 2, records: [] };

export class RuntimeMemoryManager {
  constructor(
    readonly orchestrator: V4Orchestrator,
    readonly assembler = new ContextAssembler(),
  ) {}
  async prepare(scope: GraphScope, query: string, history: ConversationTurn[] = []): Promise<MemoryContext> {
    return (await this.orchestrator.prepare(scope, query, history, this.assembler)) ?? EMPTY_CONTEXT;
  }
}
