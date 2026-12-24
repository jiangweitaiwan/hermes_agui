import {SessionIngestor} from "../../server/graph/session-ingestor";
import {snapshot} from "./session-snapshot";
import {v6Fixture} from "./v6-contract";
/** Real Runtime → Hermes completion → durable session queue → compiler → new Hermes thread. */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplication } from "../../server/application";
import { WikiStore } from "../../server/graph/wiki-store";
import { WikiGraphProvider } from "../../server/graph/provider";
import { EventExpander } from "../../server/graph/event-expander";
import { QueryParser } from "../../server/graph/query-parser";
import { V4Storyteller } from "../../server/memory/storyteller";
const finding = "Research finding: PostgreSQL write ahead logging provides durable database recovery after a crash.";
const root = mkdtempSync(join(realpathSync(tmpdir()), "wiki-native-session-"));
const store = new WikiStore(root), provider = new WikiGraphProvider(store);
const queryParser = new QueryParser({ json: async () => ({ subjects: [{ ref: "pg", name: "database" }], narratives: [], temporal: { kind: "unspecified" } }) });
provider.v4 = new EventExpander(provider.facts, queryParser);
provider.v4Storyteller = new V4Storyteller();
const app = createApplication({ hermes: { agentUrl: process.argv[2], token: "runtime-test-token",
  memory: { key: "runtime-only-key", principal: "local-owner", projectId: "alpha" } } }, {
  graph: { provider, authorize: () => true }, evolution: { provider, pollMs: 60000, compiler: { async json(stage,data:any) {
    if (stage === "ingest-parser") return v6Fixture({events:[],
      wikis: [{ ref: "pg", name: "PostgreSQL", type: "system", identity: "PostgreSQL", aliases: ["database"], quote: finding, attributes: [{ kind: "background", text: finding, quote: finding }], states: [] }],
      narratives: [],
    },data);
    return { edges: [] };
  } } },
});
async function run(thread: string, content: string) {
  const response = await app.runtime(new Request("http://localhost/api/copilotkit/agent/hermes/run", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ threadId: thread, runId: thread,
      messages: [{ id: thread, role: "user", content }], tools: [], context: [], state: {}, forwardedProps: {} }),
  }));
  const text = await response.text();
  if (!response.ok || text.includes("RUN_ERROR") || !text.includes("RUN_FINISHED")) throw new Error("Native session run failed");
}
try {
  await app.ready;
  await run("learning", "Research database recovery");
  if (store.db.prepare("SELECT count(*) AS n FROM ingest_jobs").get()?.n !== 0) throw new Error("Retired per-turn writer ran");
  // Explicit synthetic Host export fixture; a local stream itself cannot authorize admission.
  app.evolution!.sessions.enqueueSnapshot(snapshot({principal:"local-owner",projectId:"alpha",botId:"hermes",visibility:"bot_private"},[
    {messageId:"u",role:"user",content:"Research database recovery"},{messageId:"a",role:"assistant",content:finding}],1,"learning"));
  await app.evolution!.tick();
  if (!store.diagnostics().pages) throw new Error("Native source not compiled");
  const net = await provider.v4!.query({ principal: "local-owner", projectId: "alpha", botId: "hermes", threadId: "next", runId: "next" },
    "database durability", new AbortController().signal);
  if (net.status !== "ok" || !(net.net.subjectKnowledge.flatMap(k => k.attributes).length)) throw new Error("Native memory not retrievable");
  await run("next", "/recall database durability");
  console.log(JSON.stringify({ recordIds: net.net.subjectKnowledge.flatMap(k => k.attributes).map(a => a.ref) }));
} finally { await app.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
