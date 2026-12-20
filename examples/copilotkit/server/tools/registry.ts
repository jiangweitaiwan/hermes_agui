import { z } from "zod";
import type { GraphScope } from "../graph-memory";
import type { MemoryContext } from "../memory/types";
export interface TrustedRunContext extends GraphScope {
  toolCallId: string; releaseId: string | null; releaseFingerprint: string | null; signal: AbortSignal;
}
export interface ToolResult {
  status: "ok" | "empty" | "invalid_request" | "denied" | "timeout" | "cancelled" | "unavailable" | "limit_exceeded";
  retrievedAt?: string; query?: string; context?: MemoryContext;
}
export interface RuntimeTool {
  name: string; description: string; parameters: Record<string, unknown>;
  args: z.ZodTypeAny;
  execute(args: any, context: TrustedRunContext): Promise<ToolResult>;
}
export class RuntimeToolRegistry {
  private tools = new Map<string, RuntimeTool>();
  constructor(tools: RuntimeTool[], nativeNames: string[] = ["message_bot"]) {
    for (const tool of tools) {
      if (!/^[a-z][a-z0-9_]{0,63}$/.test(tool.name) || this.tools.has(tool.name) || nativeNames.includes(tool.name)) {
        throw new Error("Runtime tool name collision");
      }
      this.tools.set(tool.name, tool);
    }
  }
  get(name: string) { return this.tools.get(name); }
  catalog(allowed: readonly string[]) {
    return [...this.tools.values()].filter(tool => allowed.includes(tool.name)).map(({ name, description, parameters }) =>
      ({ name, description, parameters }));
  }
}
export const querySchema = z.string().min(1).max(2048).refine(q => !!q.trim() && Buffer.byteLength(q) <= 4096);
export const searchArgs = z.object({ query: querySchema }).strict();
