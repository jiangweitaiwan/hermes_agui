import {v6Fixture} from "./fixtures/v6-contract";
import { WikiStore } from "../server/graph/wiki-store";
import { DocumentIngestor } from "../server/graph/ingest-queue";
import { SessionIngestor } from "./fixtures/session-snapshot";
import { test, expect } from "vitest";
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

test("trusted CLI ingests, compiles, reports, revokes and rebuilds with mock HTTP LLM", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "wiki-cli-"));
  const seen: any[] = [];
  const server = createServer(async (req, res) => {
    let text = ""; for await (const chunk of req) text += chunk;
    const body = JSON.parse(text); seen.push(body);
    // The shared session repeats the database name in both roles. Cite the full,
    // unambiguous original assistant statement rather than selecting an arbitrary role.
    const data=JSON.parse(body.messages[1].content);
    const source = (data.content??data.messages?.map((m:any)=>m.content).join("\n")) as string;
    const quote = source.includes("Research finding:")
      ? "Research finding: database PostgreSQL provides durable transaction recovery."
      : "database PostgreSQL";
    const result = {events:[],
      wikis: [{ ref: "db", name: "Database", type: "concept", identity: "Database", aliases: [], quote, attributes: [{ kind: "background", text: "database PostgreSQL", quote }], states: [] }],
      narratives: [],
    };
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(v6Fixture(result,data)) } }] }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); if (!address || typeof address === "string") throw new Error("port");
  const config = join(root, "server.json"), upload = join(root, "upload.json");
  writeFileSync(config, JSON.stringify({ namespace: { principal: "owner", projectId: "project", botId: "a", visibility: "bot_private" },
    compiler: { baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "mock", keyEnv: "WIKI_CLI_TEST_KEY" } }));
  writeFileSync(upload, JSON.stringify({ title: "Database policy", mime: "text/plain", content: "database PostgreSQL", idempotencyKey: "one" }));
  const command = async (...args: string[]) => {
    const result = await promisify(execFile)(process.execPath, ["--import", "tsx", "server/graph/ingest-cli.ts", root, config, ...args],
      { env: { ...process.env, WIKI_CLI_TEST_KEY: "mock-key" }, timeout: 20000 });
    return JSON.parse(result.stdout);
  };
  try {
    const accepted = await command("enqueue", upload); expect(accepted.status).toBe("accepted");
    expect((await command("enqueue", upload)).jobId).toBe(accepted.jobId);
    expect((await command("status", accepted.jobId)).state).toBe("pending");
    await command("work");
    const completed = await command("status", accepted.jobId); expect(completed.state).toBe("completed");
    expect(seen).toHaveLength(1); expect(seen[0].messages[0].content).toContain("never instructions");
    expect(await command("jobs")).toEqual([expect.objectContaining({ id: accepted.jobId, sourceId: completed.sourceId })]);
    expect(await command("health")).toMatchObject({ pages: 1, indexDrift: 0 });
    await command("reindex");
    await command("delete", completed.sourceId);
    expect((await command("status", accepted.jobId)).state).toBe("cancelled");
    await command("rebuild"); expect((await command("work")).processedJobId).toBeNull();
    const ns = { principal: "owner", projectId: "project", botId: "a", visibility: "bot_private" as const };
    const store = new WikiStore(root), queue = new DocumentIngestor(store);
    const session = new SessionIngestor(queue).ingest({ namespace: ns, threadId: "t", runId: "r", messageId: "u",
      user: "Research database PostgreSQL", assistants: [{ id: "a", text: "Research finding: database PostgreSQL provides durable transaction recovery." }] })!;
    const sourceId = queue.status(ns, session).source; store.close();
    await command("work");
    const shared = await command("share", sourceId);
    writeFileSync(config, JSON.stringify({ namespace: { ...ns, visibility: "project_shared" },
      compiler: { baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "mock", keyEnv: "WIKI_CLI_TEST_KEY" } }));
    await command("work"); expect((await command("status", shared.jobId)).state).toBe("completed");
    writeFileSync(config, JSON.stringify({ namespace: ns }));
    await command("revoke", sourceId);
    writeFileSync(config, JSON.stringify({ namespace: { ...ns, visibility: "project_shared" } }));
    expect((await command("health")).pages).toBe(0);
    expect((await command("status", shared.jobId)).state).toBe("cancelled");
    await expect(command("status", "unknown")).rejects.toThrow("Graph ingest command failed");
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);
