import { validateRetrieval } from "../llm/validation/retrieval";
import { promptFor } from "../llm/prompts/registry";
import { PlannerOutputSchema, type PlannerResult } from "../llm/schema/planner";
import type { CompilerLLM } from "../graph/compiler";

export interface ConversationTurn {
  role: "user" | "assistant";
  content: string;
}

export type PlannerOutcome =
  | { status: "ok"; result: PlannerResult }
  | { status: "failed"; reason: "empty_message" | "message_budget" | "timeout" | "invalid_output" | "error" };

const MAX_HISTORY_TURNS = 8;
const MAX_HISTORY_BYTES = 4096;
const MAX_TURN_CHARS = 1024;

/** Bounded, sanitized recent conversation from the current thread only; never includes prior injected memory blocks. */
export function extractRecentTurns(messages: ReadonlyArray<{ role?: unknown; content?: unknown }>): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  let bytes = 0;
  // Walk backwards from the message right before the terminal user message.
  for (let i = messages.length - 2; i >= 0 && turns.length < MAX_HISTORY_TURNS; i--) {
    const msg = messages[i];
    if ((msg?.role !== "user" && msg?.role !== "assistant") || typeof msg.content !== "string") continue;
    const cleaned = msg.content.trim();
    if (!cleaned) continue;
    const clipped = cleaned.length > MAX_TURN_CHARS ? cleaned.slice(0, MAX_TURN_CHARS) : cleaned;
    const cost = Buffer.byteLength(clipped) + 32;
    if (bytes + cost > MAX_HISTORY_BYTES) break;
    bytes += cost;
    turns.push({ role: msg.role, content: clipped });
  }
  return turns.reverse();
}

/** Decides whether long-term Graph Memory is needed and rewrites a standalone query when retrieve=true. */
export class MemoryPlanner {
  constructor(readonly llm: CompilerLLM, readonly timeoutMs: number | null = 2000) {
    if (timeoutMs !== null && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000)) {
      throw new Error("Invalid planner timeout");
    }
  }

  async plan(message: string, history: ConversationTurn[], signal: AbortSignal): Promise<PlannerOutcome> {
    if (!message.trim()) return { status: "failed", reason: "empty_message" };
    if (Buffer.byteLength(message) > 4096) return { status: "failed", reason: "message_budget" };
    const bounded = this.timeoutMs === null ? signal : AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]);
    let onAbort: (() => void) | undefined;
    try {
      bounded.throwIfAborted();
      const recentConversation = history.slice(-MAX_HISTORY_TURNS).map(t => ({
        role: t.role,
        content: t.content.slice(0, MAX_TURN_CHARS),
      }));
      const output = await Promise.race([
        this.llm.json("retrieve-planner", {
          schema: "{\"retrieve\":false} | {\"retrieve\":true,\"query\":\"...\"}",
          rule: promptFor("retrieve-planner").rule,
          message,
          recentConversation,
        }, bounded),
        new Promise<never>((_, reject) => {
          onAbort = () => reject(new Error("Planner aborted"));
          bounded.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      bounded.throwIfAborted();
      const parsed = validateRetrieval("retrieve-planner", output, () => {
        if (Buffer.byteLength(JSON.stringify(output)) > 4096) throw new Error("Planner output budget");
        return PlannerOutputSchema.parse(output);
      });
      if (!parsed.retrieve) return { status: "ok", result: { retrieve: false } };
      return { status: "ok", result: { retrieve: true, query: parsed.query! } };
    } catch (error) {
      if (bounded.aborted || (error instanceof Error && error.message === "Planner aborted")) {
        return { status: "failed", reason: "timeout" };
      }
      if (error && typeof error === "object" && "validation" in error) {
        return { status: "failed", reason: "invalid_output" };
      }
      return { status: "failed", reason: "error" };
    } finally {
      if (onAbort) bounded.removeEventListener("abort", onAbort);
    }
  }
}
