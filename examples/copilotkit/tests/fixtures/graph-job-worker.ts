import {v6Fixture} from "./v6-contract";
import { PostgresWikiStore } from "../../server/graph/postgres-wiki-store";
import { PostgresDocumentIngestor } from "../../server/graph/postgres-ingest-queue";
import { FilesystemGraphObjects } from "../../server/graph/objects";
import { WikiCompiler } from "../../server/graph/compiler";
import { NamespaceSchema } from "../../server/graph/types";
import { stringify } from "yaml";

const [mode, encodedNs, id] = process.argv.slice(2);
const ns = NamespaceSchema.parse(JSON.parse(encodedNs));
const store = new PostgresWikiStore(process.env.HERMES_AGUI_TEST_RUNTIME_DATABASE_URL!, new FilesystemGraphObjects(process.env.GRAPH_TEST_OBJECT_ROOT!));
const queue = new PostgresDocumentIngestor(store);
try {
  await store.ready(); await queue.ready();
  if (mode === "hold") {
    const job = await queue.claim(ns, undefined, undefined, id);
    if (!job) throw new Error("No claim");
    const resume = new Promise<void>(resolve => process.once("message", () => resolve()));
    process.send!({ state: "claimed", job });
    await resume;
    const source = await queue.source(job), current = await queue.current(ns, "database");
    const markdown = `---\n${stringify({ id: "database", title: "資料庫", type: "concept", tags: [], related: [],
      sources: [{ kind: "document", botId: ns.botId, sourceId: source.id, version: source.version, hash: source.hash, title: source.title }],
      created: new Date().toISOString(), updated: new Date().toISOString() })}---\nSTALE WORKER`;
    try {
      await queue.publish(ns, job, { pages: [{ markdown, expectedRevision: current?.revision ?? null }], compilerVersion: "v6", evidence: [], subjects: [], events: [], edges: [], attributes: [] }, () => {});
      process.send!({ state: "published" });
    } catch { process.send!({ state: "fenced" }); }
  } else {
    await new WikiCompiler(queue, { async json(stage, data: any) {
      if (stage === "ingest-parser") return v6Fixture({events:[], wikis: [{ ref: "db", name: "資料庫", type: "concept", identity: "資料庫", aliases: [], quote: data.content, attributes: [{ kind: "background", text: data.content, quote: data.content }], states: [] }], narratives: [] },data);
      return { edges: [] };
    } }).processJob(ns, id);
    process.send!({ state: (await queue.status(ns, id)).state });
  }
} finally { await store.close(); process.disconnect?.(); }
