import type { IncomingMessage, ServerResponse } from "node:http";
import type { CloudSettings } from "./cloud";

/** Apply the same origin boundary to preflights and authenticated API requests. */
export function handleRequestOrigin(req: IncomingMessage, res: ServerResponse, port: number, cloud?: CloudSettings) {
  const expectedHosts = new Set(cloud?.hosts ?? [`127.0.0.1:${port}`, `localhost:${port}`]);
  const origin = req.headers.origin;
  if (!expectedHosts.has(req.headers.host ?? "") ||
      (origin && !(cloud ? cloud.origins.includes(origin) : [...expectedHosts].some(host => origin === `http://${host}`)))) {
    res.writeHead(403).end("Local requests only");
    return true;
  }
  if (cloud && origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-CopilotKit-Runtime-Client-GQL-Version");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    if (req.method === "OPTIONS") { res.writeHead(204).end(); return true; }
  }
  return false;
}
