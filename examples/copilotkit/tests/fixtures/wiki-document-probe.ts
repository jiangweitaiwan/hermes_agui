/** Actual document compiler → wiki provider → Runtime → native Hermes acceptance, with mock LLM. */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplication } from "../../server/application";
import { WikiStore } from "../../server/graph/wiki-store";
import { DocumentIngestor } from "../../server/graph/ingest-queue";
import { WikiCompiler } from "../../server/graph/compiler";
import { WikiGraphProvider } from "../../server/graph/provider";
import { EventExpander } from "../../server/graph/event-expander";
import { QueryParser } from "../../server/graph/query-parser";
import { MemoryPlanner } from "../../server/memory/planner";
import { V4Storyteller } from "../../server/memory/storyteller";
const root = mkdtempSync(join(realpathSync(tmpdir()), "wiki-native-"));
const store = new WikiStore(root);
const queue = new DocumentIngestor(store);
const ns = { principal: "local-owner", projectId: "alpha", botId: "hermes", visibility: "bot_private" as const };
queue.enqueue(ns, { title: "Database policy", mime: "text/plain", content: "Project Alpha 使用 PostgreSQL", idempotencyKey: "acceptance" });
await new WikiCompiler(queue, { async json(stage) {
  if (stage === "ingest-parser") return {
    wikis: [{ ref: "alpha", name: "Project Alpha", type: "system", identity: "Project Alpha", aliases: ["Database"], quote: "Project Alpha 使用 PostgreSQL", attributes: [{ kind: "background", text: "Project Alpha 使用 PostgreSQL", quote: "Project Alpha 使用 PostgreSQL" }], states: [] }],
    narratives: [],
  };
  return { edges: [] };
} }).runNext(ns);
const provider = new WikiGraphProvider(store);
const queryParser = new QueryParser({ json: async () => ({ subjects: [{ ref: "a", name: "Project Alpha" }], narratives: [], temporal: { kind: "unspecified" } }) });
provider.v4 = new EventExpander(provider.facts, provider.retriever, queryParser);
provider.planner = new MemoryPlanner({ json: async () => ({ retrieve: true, query: "Project Alpha" }) });
provider.v4Storyteller = new V4Storyteller();
const application = createApplication({ hermes: {
  agentUrl: process.argv[2], token: "runtime-test-token",
  memory: { key: "runtime-only-key", principal: "local-owner", projectId: "alpha" },
} }, { graph: { provider, authorize: () => true } });
try {
  const response = await application.runtime(new Request("http://localhost/api/copilotkit/agent/hermes/run", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      threadId: "acceptance", runId: "acceptance-run", messages: [{ id: "question", role: "user",
        content: "Project Alpha 使用什麼資料庫？" }], tools: [], context: [], state: {}, forwardedProps: {},
    }),
  }));
  const output = await response.text();
  const events = output.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
  const answer = events.filter(event => event.type === "TEXT_MESSAGE_CONTENT").map(event => event.delta).join("");
  if (response.status !== 200 || !events.some(event => event.type === "RUN_FINISHED") || !answer.includes("PostgreSQL")) throw new Error("Document bridge acceptance failed");
} finally { application.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
