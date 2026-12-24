import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { renderSessionMessages, validateSessionMessages } from "../server/graph/session-messages";
import { resolveQuote } from "../server/graph/quote-resolver";
import { evidence } from "../server/graph/ingest-parser";
import { validateSpan } from "../server/llm/validation/evidence";
import { DocumentIngestor, type RawSource } from "../server/graph/ingest-queue";
import { SessionIngestor } from "../server/graph/session-ingestor";
import { WikiStore, digest } from "../server/graph/wiki-store";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const ns = { principal: "v6-test", projectId: "test", botId: "bot", visibility: "bot_private" as const };
function source(user = "😀 Alice 將 FeatureHub 部署至 **v2.1**。", assistant = "建議保持 v2.1。") {
  const rendered = renderSessionMessages([
    { messageId: "m1", role: "user", content: user },
    { messageId: "m2", role: "assistant", content: assistant },
  ]);
  return { id: randomUUID(), ns: "test", version: 1, title: "Synthetic", deleted: 0,
    content: rendered.content, hash: digest(rendered.content),
    provenance: { botId: "bot", threadId: "thread", runId: "run" },
    evidence: { user, confirmed: false, assistants: [assistant], messages: rendered.messages },
  } satisfies RawSource;
}
test("normalized session quotes retain original UTF-16 span, markdown, message ID and role", () => {
  const src = source();
  const found = resolveQuote(src, "Alice 將 FeatureHub 部署至 v2.1。", "m1")!;
  expect(found.match).toBe("normalized");
  expect(found.quote).toBe("Alice 將 FeatureHub 部署至 **v2.1**。");
  expect(found.position).toBe(src.evidence.messages[0].start + 3);
  expect(src.content.slice(found.position, found.position + found.quote.length)).toBe(found.quote);
  expect(evidence(src, found)).toMatchObject({ messageId: "m1", attribution: "user_stated" });
});
test("identical text from different roles resolves only inside the specified message", () => {
  const src = source("Alice deployed v2.1", "Alice deployed v2.1");
  expect(resolveQuote(src, "Alice deployed v2.1")).toBeUndefined();
  for (const [messageId, attribution] of [["m1", "user_stated"], ["m2", "assistant_unverified"]]) {
    const found = resolveQuote(src, "Alice deployed v2.1", messageId)!;
    expect(evidence(src, found)).toMatchObject({ messageId, attribution });
  }
  expect(resolveQuote(src, "Alice deployed v2.1", "missing")).toBeUndefined();
});
test.each([
  ["Alice deployed v2.1", "Alice deployed v2.0"],
  ["Alice did not deploy", "Alice deployed"],
  ["`deploy **v2.1**`", "deploy v2.1"],
  ["~~~\n**Alice** deployed\n~~~", "Alice deployed"],
  ["Alice deployed; Alice deployed", "Alice deployed"],
  ["Alice\n\ndeployed", "Alice deployed"],
])("rejects semantic changes and ambiguous spans: %s", (user, quote) => {
  expect(resolveQuote(source(user), quote, "m1")).toBeUndefined();
});
test("matching cannot consume labels, cross messages, or apply corrections to another role", () => {
  const src = source("Alice", "deployed");
  expect(resolveQuote(src, "Alice deployed", "m1")).toBeUndefined();
  expect(resolveQuote(src, "User-stated request", "m1")).toBeUndefined();
  expect(resolveQuote(src, "User-stated request")).toBeUndefined();
  expect(validateSpan(src, { quote: "Alice", position: src.evidence.messages[0].start, messageId: "m2" }).verdict).toBe("rejected");
  expect(validateSpan(src, { quote: src.content, position: 0 }).verdict).toBe("rejected");
});
test("corrupt maps fail closed and no message IDs are invented for historical sources", () => {
  const src = source();
  src.evidence.messages[0].start++;
  expect(() => validateSessionMessages(src.content, src.evidence.messages)).toThrow();
  expect(resolveQuote(src, "FeatureHub", "m1")).toBeUndefined();
  const legacy: RawSource = { ...source("Alice deployed", "other"), evidence: undefined };
  expect(resolveQuote(legacy, "Alice deployed", "m1")).toBeUndefined();
  const found = resolveQuote(legacy, "Alice deployed")!;
  expect(evidence(legacy, found)).toMatchObject({ attribution: "assistant_unverified" });
  expect(evidence(legacy, found).messageId).toBeUndefined();
});
test("message renderer validates IDs, ordered nonoverlapping spans and original times", () => {
  expect(() => renderSessionMessages([
    { messageId: "m", role: "user", content: "one" },
    { messageId: "m", role: "assistant", content: "two" },
  ])).toThrow();
  const rendered = renderSessionMessages([{ messageId: "m", role: "user", content: "😀", timestamp: "2026-12-22T12:00:00+08:00" }]);
  expect(rendered.messages[0].end - rendered.messages[0].start).toBe(2);
  expect(rendered.messages[0].timestamp).toBe("2026-12-22T12:00:00+08:00");
});
test("turn adapter persists boundaries across reopening and sharing without altering message IDs", () => {
  const root = mkdtempSync(join(tmpdir(), "graph-v6-message-"));
  let store = new WikiStore(root);
  try {
    let queue = new DocumentIngestor(store);
    const completion = { namespace: ns, threadId: "t", runId: "r", messageId: "host-user-id", user: "Alice deployed **v2.1**", assistants: [{ id: "host-assistant-id", text: "Alice deployed **v2.1**" }] };
    const jobId = new SessionIngestor(queue).enqueue(completion)!;
    const job = queue.status(ns, jobId);
    store.close();
    store = new WikiStore(root);
    queue = new DocumentIngestor(store);
    const src = queue.source(job);
    expect(src.evidence?.messages?.map(m => [m.messageId, m.role])).toEqual([["host-user-id", "user"], ["host-assistant-id", "assistant"]]);
    const user = resolveQuote(src, "Alice deployed v2.1", "host-user-id")!;
    expect(evidence(src, user).attribution).toBe("user_stated");
    const sharedJob = new SessionIngestor(queue).share(ns, src.id);
    const shared = queue.source(queue.status({ ...ns, visibility: "project_shared" }, sharedJob));
    expect(shared.evidence?.messages).toEqual(src.evidence?.messages);
    expect(new SessionIngestor(queue).enqueue(completion)).toBe(jobId);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("old completion redelivery returns its original job without inventing a historical message map", () => {
  const root = mkdtempSync(join(tmpdir(), "graph-v6-redelivery-"));
  const store = new WikiStore(root);
  try {
    const queue = new DocumentIngestor(store);
    const user = "我確認採用 FeatureHub";
    const answer = "已記錄您的決定";
    const provenance = { botId: ns.botId, threadId: "thread", runId: "run" };
    const key = `session:${digest(JSON.stringify(provenance))}`;
    const content = `User-confirmed decision (not independently verified), message u1:\n${user}\n\nAssistant-unverified finding, message a1:\n${answer}`;
    const original = queue.enqueue(ns, { title: `Session ${digest(key).slice(0, 24)}`, content, mime: "text/plain", idempotencyKey: key }, {
      provenance, classification: "user-stated / assistant-unverified",
      knowledgeHash: digest(JSON.stringify([user.trim(), answer.trim()])),
      evidence: { user, confirmed: true, assistants: [answer] },
    });
    const replay = new SessionIngestor(queue).enqueue({ namespace: ns, threadId: "thread", runId: "run", messageId: "u1", user, assistants: [{ id: "a1", text: answer }] });
    expect(replay).toBe(original);
    expect(queue.source(queue.status(ns, original)).evidence?.messages).toBeUndefined();
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});
