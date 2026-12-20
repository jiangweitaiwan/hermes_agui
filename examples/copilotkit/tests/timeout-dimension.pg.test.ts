import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
const url=process.env.AGUI_MIGRATION_TEST_DATABASE_URL;
test.skipIf(!url)("2048 migration preserves nonempty data, migrates empty columns and permits exact vector queries",async()=>{
  const admin=new Pool({connectionString:url}); const name=`dimension_${randomUUID().replaceAll("-","")}`;
  await admin.query(`CREATE DATABASE ${name}`);const target=new URL(url!);target.pathname=`/${name}`;
  const pool=new Pool({connectionString:target.href});const client=await pool.connect();
  try {
    await client.query(`CREATE SCHEMA hermes_agui_runtime;
      CREATE TABLE hermes_agui_runtime.graph_embeddings (vector text);
      CREATE TABLE hermes_agui_runtime.graph_edge_embeddings (dimension integer, vector jsonb);
      CREATE TABLE hermes_agui_runtime.graph_jobs (state text);
      INSERT INTO hermes_agui_runtime.graph_embeddings VALUES ('[1,2,3]')`);
    const migration=await readFile(new URL("../server/storage/migrations/019_graph_vector_2048.sql",import.meta.url),"utf8");
    await expect(client.query(migration)).rejects.toThrow("requires empty Graph vector tables");await client.query("ROLLBACK");
    expect((await client.query("SELECT vector FROM hermes_agui_runtime.graph_embeddings")).rows).toEqual([{vector:"[1,2,3]"}]);
    // Delete only the synthetic test fixture, never production data.
    await client.query("DELETE FROM hermes_agui_runtime.graph_embeddings");
    await client.query(migration);
    const columns=await client.query(`SELECT format_type(a.atttypid,a.atttypmod) AS type FROM pg_attribute a
      WHERE a.attrelid IN ('hermes_agui_runtime.graph_embeddings'::regclass,'hermes_agui_runtime.graph_edge_embeddings'::regclass) AND a.attname='vector'`);
    expect(columns.rows).toEqual([{type:"vector(2048)"},{type:"vector(2048)"}]);
    const vector=JSON.stringify(Array(2048).fill(1));
    await client.query("INSERT INTO hermes_agui_runtime.graph_embeddings VALUES ($1)",[vector]);
    await client.query("INSERT INTO hermes_agui_runtime.graph_edge_embeddings VALUES (2048,$1)",[vector]);
    expect(Number((await client.query("SELECT vector <=> $1 AS distance FROM hermes_agui_runtime.graph_embeddings",[vector])).rows[0].distance)).toBeCloseTo(0);
    await expect(client.query("INSERT INTO hermes_agui_runtime.graph_embeddings VALUES ('[1,2,3]')")).rejects.toThrow("2048");
    expect((await client.query("SELECT indexname FROM pg_indexes WHERE schemaname='hermes_agui_runtime'")).rows).toEqual([]);
    expect((await client.query("SELECT extversion FROM pg_extension WHERE extname='vector'")).rows[0].extversion).toBeTruthy();
  } finally {client.release();await pool.end();await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);await admin.end();}
});

test.skipIf(!url)("empty initialization publishes 1024 identity and keeps timeout-only changes compatible",async()=>{
  const probe=vi.spyOn(await import("../server/llm/self-hosted-validation"),"validateSelfHosted").mockResolvedValue(null);
  const {execFileSync}=await import("node:child_process");
  const {controlFixture}=await import("./fixtures/llm-control");
  const {ControlStore}=await import("../server/llm/control-store");
  const {initializeEmpty1024}=await import("../server/llm/empty-dimension-init");
  const admin=new Pool({connectionString:url});const name=`identity_${randomUUID().replaceAll("-","")}`;
  await admin.query(`CREATE DATABASE ${name}`);const target=new URL(url!);target.pathname=`/${name}`;
  const {llm,policy}=controlFixture();const store=new ControlStore(target.href,policy);
  try {
    execFileSync(process.execPath,["--import","tsx","server/storage/migrate-cli.ts"],{env:{...process.env,AGUI_RUNTIME_DATABASE_URL:target.href}});
    await store.bootstrap(llm,"test",true);
    const provider={id:"self-hosted",driver:"self-hosted" as const,baseUrl:"https://hermes-embedding-test.a.run.app",audience:"https://hermes-embedding-test.a.run.app",modelRevision:"a".repeat(40),inferenceRevision:`sha256:${"b".repeat(64)}`,capabilities:["embedding" as const]};
    const next=structuredClone(llm) as typeof policy.approved;next.providers.push(provider);policy.approved.providers.push(provider);
    const embedding={...next.models.find(m=>m.alias==="graph_embedding")!,provider:provider.id,model:"BAAI/bge-m3",dimension:1024,version:"bge-m3-v1",timeoutMs:30000};
    Object.assign(next.models.find(m=>m.alias==="graph_embedding")!,embedding);
    Object.assign(policy.approved.models.find(m=>m.alias==="graph_embedding")!,embedding);
    await expect(initializeEmpty1024(store,next)).rejects.toThrow("Close deployment");
    await store.pool.query("UPDATE hermes_agui_runtime.deployment_fence SET closed=true,jobs_closed=true");
    probe.mockRejectedValueOnce(new Error("Synthetic IAM failure"));
    await expect(initializeEmpty1024(store,next)).rejects.toThrow("Synthetic IAM failure");
    const unchanged=(await store.pool.query("SELECT format_type(atttypid,atttypmod) AS type FROM pg_attribute WHERE attrelid='hermes_agui_runtime.graph_event_embeddings'::regclass AND attname='vector'")).rows[0];
    expect(unchanged.type).toBe("jsonb");
    const initialized=await initializeEmpty1024(store,next);expect(initialized.status).toBe("INITIALIZED");
    expect((await store.active()).snapshot.llm.models.find(m=>m.alias==="graph_embedding")?.dimension).toBe(1024);
    expect((await initializeEmpty1024(store,next)).status).toBe("CURRENT");
    const columns=await store.pool.query(`SELECT format_type(a.atttypid,a.atttypmod) AS type FROM pg_attribute a
      WHERE a.attrelid IN ('hermes_agui_runtime.graph_event_embeddings'::regclass,'hermes_agui_runtime.graph_wiki_identity_embeddings'::regclass) AND a.attname='vector'`);
    expect(columns.rows).toEqual([{type:"vector(1024)"},{type:"vector(1024)"}]);
    const preflight=(await store.pool.query("SELECT hermes_agui_runtime.embedding_preflight_1024() AS report")).rows[0].report;
    expect(preflight.eventVectors).toBe(0);expect(preflight.wikiIdentityVectors).toBe(0);expect(preflight.draftConflicts).toBe(false);
    // SQL identity guard and nonempty-space protection cover actual retained Event writes.
    const {SelfHostedEmbeddingClient}=await import("../server/llm/providers/self-hosted");
    const encoder=new SelfHostedEmbeddingClient(provider,embedding);
    const ns="a".repeat(64),vector=JSON.stringify([1,...Array(1023).fill(0)]),contentHash="b".repeat(64);
    await store.pool.query("INSERT INTO hermes_agui_runtime.graph_namespaces VALUES ($1,'{}')",[ns]);
    await store.pool.query("INSERT INTO hermes_agui_runtime.graph_events VALUES ($1,'synthetic-event','{}')",[ns]);
    const key=JSON.stringify([encoder.fingerprint,"event-narrative-v4"]);
    await store.pool.query("INSERT INTO hermes_agui_runtime.graph_event_embeddings VALUES ($1,'synthetic-event',$2,1024,$3,$4,'now')",[ns,key,vector,contentHash]);
    await expect(initializeEmpty1024(store,next)).rejects.toThrow(/blocked|locked/);
    expect((await store.pool.query("SELECT count(*)::int n FROM hermes_agui_runtime.graph_event_embeddings")).rows[0].n).toBe(1);
    await expect(store.pool.query("UPDATE hermes_agui_runtime.graph_event_embeddings SET model=$1",[JSON.stringify([encoder.fingerprint.replace("bge-m3-v1","foreign-space"),"event-narrative-v4"])])) .rejects.toThrow("Incompatible Graph vector");

    const before=(await store.active()).snapshot;const after=structuredClone(before);after.llm.models.find(m=>m.alias==="graph_embedding")!.timeoutMs=45000;
    expect((await store.pool.query("SELECT hermes_agui_runtime.embedding_identity($1)=hermes_agui_runtime.embedding_identity($2) AS same",[before,after])).rows[0].same).toBe(true);
  } finally {await store.close();await admin.query(`DROP DATABASE ${name}`);await admin.end();}
},30000);
