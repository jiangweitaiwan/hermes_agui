import type { RuntimeTools } from "../tools/runtime-tools";
import type { MemoryContext } from "./types";
import { createHmac } from "node:crypto";
import type { GraphScope } from "../graph-memory";
import type { RuntimeMemoryManager } from "./runtime-memory-manager";
export interface MemoryBridgeSettings { key: string; principal: string; projectId: string }
/** Backend-owned metadata only. Never reuse or merge browser envelopes. */
export class RuntimeMemoryMiddleware {
  tools?: RuntimeTools;
  constructor(readonly manager: RuntimeMemoryManager, readonly scope: (identity: GraphScope) => GraphScope) {}
  async prepare(botId: string, settings: MemoryBridgeSettings, threadId: string, runId: string, query: string, signal?: AbortSignal) {
    if (!settings.key || !settings.principal || !settings.projectId) throw new Error("Invalid memory bridge settings");
    const context = await this.manager.prepare(this.scope({ principal: settings.principal,
      projectId: settings.projectId, botId, threadId, runId }), query, signal, "explicit_prefetch");
    return this.envelope(botId, settings, threadId, runId, context);
  }
  envelope(botId: string, settings: MemoryBridgeSettings, threadId: string, runId: string, context: MemoryContext) {
    const payload = Buffer.from(JSON.stringify({ botId, threadId, runId, principal: settings.principal,
      projectId: settings.projectId, expires: Math.floor(Date.now() / 1000) + 60, context })).toString("base64url");
    if (payload.length > 16000) throw new Error("Memory envelope budget");
    return { payload, signature: createHmac("sha256", settings.key).update(payload).digest("hex") };
  }
}
