import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { TrustedRunContext, ToolResult } from "./registry";
export type RunBinding = Omit<TrustedRunContext, "signal" | "toolCallId">;
export const runKey = (run: RunBinding) => createHash("sha256").update(JSON.stringify([
  run.principal, run.projectId, run.botId, run.threadId, run.runId,
])).digest("hex");
export interface ToolReceipts {
  ready?(): Promise<void>;
  prepare(run: RunBinding): Promise<void>;
  binding(identity: Pick<RunBinding, "botId" | "threadId" | "runId">): Promise<RunBinding | undefined>;
  invoke(run: RunBinding, call: string, fingerprint: string, execute: (count: number) => Promise<ToolResult>, signal?: AbortSignal): Promise<ToolResult>;
}
/** Local development is one Runtime process. Cloud always uses the transactional implementation. */
export class LocalToolReceipts implements ToolReceipts {
  private runs = new Map<string, { run: RunBinding; calls: Map<string, { fingerprint: string; result: Promise<ToolResult> }>; expires: number }>();
  async prepare(run: RunBinding) {
    for (const [key, row] of this.runs) if (row.expires < Date.now()) this.runs.delete(key);
    const key = runKey(run);
    if (!this.runs.has(key)) {
      if (this.runs.size >= 4096) throw new Error("Tool admission capacity");
      this.runs.set(key, { run, calls: new Map(), expires: Date.now() + 86400_000 });
    }
  }
  async binding(ids: Pick<RunBinding, "botId" | "threadId" | "runId">) {
    return [...this.runs.values()].find(row => row.expires > Date.now() && row.run.botId === ids.botId &&
      row.run.threadId === ids.threadId && row.run.runId === ids.runId)?.run;
  }
  async invoke(run: RunBinding, call: string, fingerprint: string, execute: (count: number) => Promise<ToolResult>) {
    const row = this.runs.get(runKey(run));
    if (!row || row.expires < Date.now()) return { status: "denied" } as ToolResult;
    const prior = row.calls.get(call);
    if (prior) return prior.fingerprint === fingerprint ? prior.result : { status: "invalid_request" } as ToolResult;
    if (row.calls.size >= 3) return { status: "limit_exceeded" } as ToolResult;
    const count = row.calls.size + 1;
    const result = Promise.resolve().then(() => execute(count));
    row.calls.set(call, { fingerprint, result });
    return result;
  }
}
export class PostgresToolReceipts implements ToolReceipts {
  constructor(private pool: Pool) {}
  async ready() {
    await this.pool.query("SELECT binding FROM hermes_agui_runtime.runtime_tool_runs LIMIT 0");
    await this.pool.query("SELECT call,fingerprint,result FROM hermes_agui_runtime.runtime_tool_receipts LIMIT 0");
  }
  async prepare(run: RunBinding) {
    await this.pool.query(`DELETE FROM hermes_agui_runtime.runtime_tool_runs WHERE key IN
      (SELECT key FROM hermes_agui_runtime.runtime_tool_runs WHERE created_at < clock_timestamp()-interval '24 hours' LIMIT 100)`);
    await this.pool.query(`INSERT INTO hermes_agui_runtime.runtime_tool_runs(key,bot,thread,run,binding)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [runKey(run), run.botId, run.threadId, run.runId, run]);
  }
  async binding(ids: Pick<RunBinding, "botId" | "threadId" | "runId">) {
    const { rows } = await this.pool.query(`SELECT binding FROM hermes_agui_runtime.runtime_tool_runs
      WHERE bot=$1 AND thread=$2 AND run=$3 AND created_at > clock_timestamp()-interval '24 hours'`, [ids.botId, ids.threadId, ids.runId]);
    return rows.length === 1 ? rows[0].binding as RunBinding : undefined;
  }
  async invoke(run: RunBinding, call: string, fingerprint: string, execute: (count: number) => Promise<ToolResult>, signal?: AbortSignal): Promise<ToolResult> {
    const client = await this.pool.connect();
    let prior: { fingerprint: string; result: ToolResult | null } | undefined;
    let count = 0;
    try {
      await client.query("BEGIN");
      const row = (await client.query(`SELECT key FROM hermes_agui_runtime.runtime_tool_runs
        WHERE key=$1 AND created_at > clock_timestamp()-interval '24 hours' FOR UPDATE`, [runKey(run)])).rows[0];
      if (!row) { await client.query("ROLLBACK"); return { status: "denied" }; }
      const calls = (await client.query(`SELECT call,fingerprint,result FROM hermes_agui_runtime.runtime_tool_receipts WHERE key=$1`, [runKey(run)])).rows;
      prior = calls.find(row => row.call === call);
      count = calls.length + 1;
      if (!prior && count <= 3) {
        await client.query(`INSERT INTO hermes_agui_runtime.runtime_tool_receipts(key,call,fingerprint) VALUES ($1,$2,$3)`, [runKey(run), call, fingerprint]);
      }
      // Persist admission before external work: instance loss cannot cause a second execution.
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
    // Never hold a pool connection while retrieving or waiting for another instance.
    if (prior) {
      if (prior.fingerprint !== fingerprint) return { status: "invalid_request" };
      if (prior.result) return prior.result;
      const until = Date.now() + 16000;
      while (!signal?.aborted && Date.now() < until) {
        const saved = (await this.pool.query(`SELECT result FROM hermes_agui_runtime.runtime_tool_receipts WHERE key=$1 AND call=$2`, [runKey(run), call])).rows[0]?.result;
        if (saved) return saved;
        try { await delay(25, undefined, { signal }); } catch { break; }
      }
      return { status: signal?.aborted ? signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled" : "unavailable" };
    }
    if (count > 3) return { status: "limit_exceeded" };
    const result = await execute(count);
    await this.pool.query(`UPDATE hermes_agui_runtime.runtime_tool_receipts SET result=$3 WHERE key=$1 AND call=$2`, [runKey(run), call, result]);
    return result;
  }
}
