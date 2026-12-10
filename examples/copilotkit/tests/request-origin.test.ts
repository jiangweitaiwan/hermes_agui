import { createServer } from "node:http";
import { once } from "node:events";
import { expect, test } from "vitest";
import { handleRequestOrigin } from "../server/request-origin";
import type { CloudSettings } from "../server/cloud";

test("credential rotation PUT passes preflight and reaches authentication without allowing other origins", async () => {
  const origin = "https://frontend.example";
  const cloud = { hosts: [], origins: [origin] } as unknown as CloudSettings;
  const server = createServer((req, res) => {
    if (handleRequestOrigin(req, res, 0, cloud)) return;
    res.writeHead(401).end("Authentication required");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  cloud.hosts.push(`127.0.0.1:${port}`);
  const url = `http://127.0.0.1:${port}/api/admin/llm/providers/openrouter/credential`;
  try {
    const preflight = await fetch(url, { method: "OPTIONS", headers: {
      Origin: origin, "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "authorization,content-type",
    } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(origin);
    expect(preflight.headers.get("Access-Control-Allow-Methods")!.split(/,\s*/)).toContain("PUT");
    const update = await fetch(url, { method: "PUT", headers: { Origin: origin } });
    expect(update.status).toBe(401);
    expect(update.headers.get("Access-Control-Allow-Origin")).toBe(origin);
    const denied = await fetch(url, { method: "OPTIONS", headers: { Origin: "https://untrusted.example", "Access-Control-Request-Method": "PUT" } });
    expect(denied.status).toBe(403);
    expect(denied.headers.has("Access-Control-Allow-Origin")).toBe(false);
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
