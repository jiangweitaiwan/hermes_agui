import type { RunAgentInput } from "@ag-ui/core";
import type { RuntimeSettings } from "../runtime";
import type { RuntimeMemoryMiddleware } from "./middleware";
import { querySchema } from "../tools/registry";

/** Only the literal command opts into prefetch; ordinary language belongs to the Agent. */
export function retrievalGate(message: string): { mode: "agent_decides" } | { mode: "prefetch"; query: string } {
  if (!/^\/recall(?:\s|$)/u.test(message)) return { mode: "agent_decides" };
  const query = message.slice(7).trim();
  if (!querySchema.safeParse(query).success) throw new Error("/recall requires a complete query (max 2048 characters / 4096 UTF-8 bytes)");
  return { mode: "prefetch", query };
}
export async function prepareRunInput(botId: string, settings: RuntimeSettings,
  input: RunAgentInput, middleware?: RuntimeMemoryMiddleware): Promise<RunAgentInput> {
  const { __copilotkitRequestId: _requestId, ...forwardedProps } = input.forwardedProps ?? {};
  if (Object.keys(forwardedProps).length) throw new Error("Frontend forwardedProps are unsupported");
  if (!settings.memory || input.resume?.length) return { ...input, forwardedProps };
  if (!middleware) throw new Error("Memory middleware missing");
  const last = input.messages.at(-1);
  if (last?.role !== "user" || typeof last.content !== "string") throw new Error("Memory requires terminal text user input");
  const gate = retrievalGate(last.content);
  const runtimeTools = await middleware.tools?.prepare(botId, settings.memory, input.threadId, input.runId);
  const props: Record<string, unknown> = runtimeTools ? { runtimeTools } : {};
  if (gate.mode === "prefetch") {
    try {
      if (middleware.tools) {
        const result = await middleware.tools.prefetch(botId, input.threadId, input.runId, gate.query);
        if (result.context) props.runtimeMemory = middleware.envelope(botId, settings.memory, input.threadId, input.runId, result.context);
      } else props.runtimeMemory = await middleware.prepare(botId, settings.memory, input.threadId, input.runId, gate.query);
    } catch { /* Prefetch is optional; the native Agent can still answer or use the tool. */ }
  }
  return { ...input, forwardedProps: props };
}
