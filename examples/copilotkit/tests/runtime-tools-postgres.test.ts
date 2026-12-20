import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { expect, test } from "vitest";
import { PostgresToolReceipts, runKey } from "../server/tools/receipts";
const url = process.env.HERMES_AGUI_TEST_RUNTIME_DATABASE_URL;
test.skipIf(!url)("two Runtime instances atomically share budget, dedup and persisted run binding", async () => {
  const pools = [new Pool({ connectionString: url }), new Pool({ connectionString: url })];
  const [a, b] = pools.map(pool => new PostgresToolReceipts(pool));
  const run = { principal: randomUUID(), projectId: randomUUID(), botId: "a", threadId: randomUUID(), runId: randomUUID(),
    releaseId: "original", releaseFingerprint: "original-fingerprint" };
  try {
    await a.ready();
    await a.prepare(run);
    expect(await b.binding(run)).toEqual(run);
    let count = 0;
    const execute = async () => { count++; return { status: "empty" as const, context: { version: 2 as const, records: [] } }; };
    const results = await Promise.all([a.invoke(run, "one", "same", execute), b.invoke(run, "one", "same", execute)]);
    expect(results[0]).toEqual(results[1]);
    expect(count).toBe(1);
    expect(await b.invoke(run, "one", "conflict", execute)).toEqual({ status: "invalid_request" });
    const admitted = await Promise.all(Array.from({ length: 6 }, (_, n) => (n % 2 ? a : b).invoke(run, `new-${n}`, `args-${n}`, execute)));
    expect(admitted.filter(r => r.status === "limit_exceeded")).toHaveLength(4);
    expect(count).toBe(3);
    expect(await b.invoke(run, "one", "same", execute)).toEqual(results[0]);
    expect(await b.binding({ ...run, botId: "other" })).toBeUndefined();
  } finally {
    await pools[0].query("DELETE FROM hermes_agui_runtime.runtime_tool_runs WHERE key=$1", [runKey(run)]);
    await Promise.all(pools.map(pool => pool.end()));
  }
}, 30000);
