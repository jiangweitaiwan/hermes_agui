import { afterEach, expect, test, vi } from "vitest";
import { RuntimeTools } from "../server/tools/runtime-tools";
import { LocalToolReceipts } from "../server/tools/receipts";
import { RuntimeToolRegistry } from "../server/tools/registry";
import { executionRelease, withRelease } from "../server/llm/execution-release";
import type { Release } from "../server/llm/control-store";
import type { RuntimeMemoryManager } from "../server/memory/runtime-memory-manager";
import * as cloud from "../server/cloud";
import { retrievalGate } from "../server/memory/pipeline";
afterEach(() => vi.restoreAllMocks());
const identity = { principal: "owner", projectId: "alpha", botId: "a", threadId: "canonical", runId: "r" };
async function fixture(options: { deadline?: number; execute?: () => Promise<any>; allowed?: string[] } = {}) {
  const bots = { a: { agentUrl: "http://localhost/bots/a/agent", token: "bot-token", memory: { key: "signing-key", principal: "owner", projectId: "alpha" },
    allowedRuntimeTools: options.allowed ?? ["graph_memory_search"] } };
  const execute = vi.fn(options.execute ?? (async () => ({ version: 2, records: [] })));
  const manager = { orchestrator: { graph: { v4Enabled: true }, deadlineMs: options.deadline ?? 1000 }, prepare: execute } as unknown as RuntimeMemoryManager;
  const tools = new RuntimeTools(bots, manager, run => run, new LocalToolReceipts(), undefined, async () => true);
  vi.spyOn(cloud, "hostFetch").mockResolvedValue(Response.json({ active: true }));
  const catalog = await tools.prepare("a", bots.a.memory, identity.threadId, identity.runId);
  const invoke = async (toolCallId = "c", args: unknown = { query: "FeatureHub history" }, overrides: object = {}, token = "bot-token", signal?: AbortSignal) =>
    (await tools.handle(new Request("http://localhost/internal/runtime-tools/invoke", { method: "POST", headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ sourceBotId: "a", threadId: identity.threadId, runId: identity.runId, toolCallId, tool: "graph_memory_search", args, ...overrides }), signal }))).json();
  return { bots, execute, tools, invoke, catalog };
}
test("signed catalog, same-call concurrent dedup, conflict, shared prefetch/run budget", async () => {
  const f = await fixture();
  expect(JSON.parse(Buffer.from(f.catalog!.payload, "base64url").toString())).toMatchObject({ botId: "a", threadId: "canonical", tools: [{ name: "graph_memory_search" }] });
  const [a, b] = await Promise.all([f.invoke(), f.invoke()]);
  expect(a).toEqual(b);
  expect(f.execute).toHaveBeenCalledTimes(1);
  expect(await f.invoke("c", { query: "other" })).toEqual({ status: "invalid_request" });
  await f.tools.prefetch("a", "canonical", "r", "explicit query");
  await f.invoke("c2");
  expect(await f.invoke("c3")).toEqual({ status: "limit_exceeded" });
  expect(f.execute).toHaveBeenCalledTimes(3);
});
test("reject untrusted identity, inactive parent, ungranted tool, scope arguments and permission revocation before replay", async () => {
  const f = await fixture();
  for (const [args, override, token] of [
    [{ query: "q", botId: "b" }, {}, "bot-token"],
    [{ query: "q" }, { threadId: "forged" }, "bot-token"],
    [{ query: "q" }, { runId: "forged" }, "bot-token"],
    [{ query: "q" }, { sourceBotId: "b" }, "bot-token"],
    [{ query: "q" }, { tool: "message_bot" }, "bot-token"],
    [{ query: "q" }, {}, "forged-token"],
    [{ query: "q" }, { toolCallId: "runtime:prefetch" }, "bot-token"],
  ] as const) expect((await f.invoke("call", args, override, token)).status).toMatch(/denied|invalid_request/);
  expect(f.execute).not.toHaveBeenCalled();
  vi.mocked(cloud.hostFetch).mockResolvedValueOnce(new Response(null, { status: 409 }));
  expect(await f.invoke()).toEqual({ status: "denied" });
  await f.invoke();
  f.bots.a.allowedRuntimeTools = [];
  expect(await f.invoke()).toEqual({ status: "denied" });
  expect(f.execute).toHaveBeenCalledTimes(1);
  expect((await fixture({ allowed: [] })).catalog).toBeUndefined();
});
test("query/response bounds and timeout/cancellation are distinct from empty", async () => {
  const f = await fixture();
  for (const query of ["", " ", "a".repeat(2049), "字".repeat(1500)]) {
    expect(await f.invoke("invalid", { query })).toEqual({ status: "invalid_request" });
  }
  expect(f.execute).not.toHaveBeenCalled();
  expect((await f.invoke()).status).toBe("empty");
  const huge = await fixture({ execute: async () => ({ version: 2, records: [{ content: "x".repeat(10000) }] }) });
  expect(await huge.invoke()).toEqual({ status: "limit_exceeded" });
  const slow = await fixture({ deadline: 10, execute: () => new Promise(() => {}) });
  expect(await slow.invoke()).toEqual({ status: "timeout" });
  const controller = new AbortController(); controller.abort();
  expect((await slow.invoke("cancel", { query: "q" }, {}, "bot-token", controller.signal)).status).toBe("cancelled");
});
test("tool executes in the original release after publication; missing pin never uses latest", async () => {
  const f = await fixture();
  const first = { release_id: "release-original", release_fingerprint: "original", snapshot: { tasks: {}, taskFingerprint: "original" } } as unknown as Release;
  const resolve = vi.fn(async () => first);
  const manager = { orchestrator: { graph: { v4Enabled: true }, deadlineMs: 1000 }, prepare: async () => {
    expect(executionRelease()?.release_id).toBe("release-original");
    return { version: 2, records: [] };
  } } as unknown as RuntimeMemoryManager;
  const tools = new RuntimeTools(f.bots, manager, run => run, new LocalToolReceipts(), resolve);
  await withRelease(first, () => tools.prepare("a", f.bots.a.memory, "canonical", "pinned"));
  const request = (call: string) => new Request("http://localhost", { method: "POST", headers: { authorization: "Bearer bot-token" },
    body: JSON.stringify({ sourceBotId: "a", threadId: "canonical", runId: "pinned", toolCallId: call, tool: "graph_memory_search", args: { query: "q" } }) });
  const latest = { ...first, release_id: "release-new" };
  expect((await withRelease(latest, () => tools.handle(request("c")))).status).toBe(200);
  expect(resolve).toHaveBeenCalledWith("release-original");
  resolve.mockRejectedValueOnce(new Error("missing pin"));
  expect(await (await tools.handle(request("c2"))).json()).toEqual({ status: "unavailable" });
});
test("receipt replay rechecks live provenance without retrieving again", async () => {
  const bots = { a: { agentUrl: "http://localhost/bots/a/agent", token: "token", memory: { key: "key", principal: "owner", projectId: "alpha" }, allowedRuntimeTools: ["graph_memory_search"] } };
  let live = true;
  const prepare = vi.fn(async () => ({ version: 2, records: [] }));
  const manager = { orchestrator: { graph: { v4Enabled: true }, deadlineMs: 1000 }, prepare } as unknown as RuntimeMemoryManager;
  const tools = new RuntimeTools(bots, manager, run => run, new LocalToolReceipts(), undefined, async () => live);
  vi.spyOn(cloud, "hostFetch").mockResolvedValue(Response.json({ active: true }));
  await tools.prepare("a", bots.a.memory, "canonical", "r");
  const request = () => new Request("http://localhost", { method: "POST", headers: { authorization: "Bearer token" }, body: JSON.stringify({
    sourceBotId: "a", threadId: "canonical", runId: "r", toolCallId: "c", tool: "graph_memory_search", args: { query: "q" },
  }) });
  expect(await (await tools.handle(request())).json()).toMatchObject({ status: "empty" });
  live = false;
  expect(await (await tools.handle(request())).json()).toEqual({ status: "denied" });
  expect(prepare).toHaveBeenCalledTimes(1);
});
test("literal recall only; registry rejects duplicates and native collisions", () => {
  for (const text of ["之前", "上次", "remember Alice", "繼續"]) expect(retrievalGate(text)).toEqual({ mode: "agent_decides" });
  expect(retrievalGate("/recall FeatureHub incident")).toEqual({ mode: "prefetch", query: "FeatureHub incident" });
  expect(() => retrievalGate("/recall  ")).toThrow();
  expect(() => new RuntimeToolRegistry([{ name: "message_bot" } as any])).toThrow("collision");
  expect(() => new RuntimeToolRegistry([{ name: "x" } as any, { name: "x" } as any])).toThrow("collision");
});
