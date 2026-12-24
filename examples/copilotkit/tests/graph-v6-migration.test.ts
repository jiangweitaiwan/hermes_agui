import {test,expect} from "vitest";
import {Pool} from "pg";
import {randomUUID} from "node:crypto";
import {mkdtempSync,rmSync,readFileSync,readdirSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {WikiStore} from "../server/graph/wiki-store";
import {DocumentIngestor} from "../server/graph/ingest-queue";
const url=process.env.HERMES_AGUI_TEST_RUNTIME_DATABASE_URL;
test("SQLite refuses populated legacy storage without changing original evidence",()=>{
 const root=mkdtempSync(join(tmpdir(),"v6-migration-")),store=new WikiStore(root);
 try{store.db.exec("CREATE TABLE graph_edge_evidence(ns text,quote text)");store.db.prepare("INSERT INTO graph_edge_evidence VALUES (?,?)").run("legacy","Original immutable evidence");
  expect(()=>new DocumentIngestor(store)).toThrow("data preserved");expect(store.db.prepare("SELECT quote FROM graph_edge_evidence").get()!.quote).toBe("Original immutable evidence");
  expect(store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='graph_evidence'").get()).toBeUndefined();
 }finally{store.close();rmSync(root,{recursive:true,force:true});}
});
test.skipIf(!url)("PostgreSQL V5 data/job guard rolls back; empty graph migration preserves sources and completed jobs",async()=>{
 const admin=new Pool({connectionString:url,max:1}),name=`v6_guard_${randomUUID().replaceAll("-","")}`,target=new URL(url!);target.pathname=`/${name}`;let pool:Pool|undefined;
 try{
  await admin.query(`CREATE DATABASE ${name} TEMPLATE template0 ENCODING 'UTF8'`);pool=new Pool({connectionString:target.href,max:1});
  const root=new URL('../server/storage/migrations/',import.meta.url);
  for(const file of readdirSync(root).filter(s=>s.endsWith('.sql')&&s<'027').sort())await pool.query(readFileSync(new URL(file,root),'utf8'));
  const sql=readFileSync(new URL('027_graph_memory_v6.sql',root),'utf8');
  await pool.query("INSERT INTO hermes_agui_runtime.graph_namespaces VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','{}')");
  await pool.query("INSERT INTO hermes_agui_runtime.graph_subjects VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','subject','identity','page',NULL,'section','{}','Subject','person','2026-12-22','2026-12-22')");
  await expect(pool.query(sql)).rejects.toThrow("existing Graph data");await pool.query("ROLLBACK");
  expect((await pool.query("SELECT canonical_name FROM hermes_agui_runtime.graph_subjects")).rows).toEqual([{canonical_name:"Subject"}]);
  expect((await pool.query("SELECT to_regclass('hermes_agui_runtime.graph_edge_evidence') AS name")).rows[0].name).toBeTruthy();
  await pool.query("DELETE FROM hermes_agui_runtime.graph_subjects");
  const source=randomUUID(),job=randomUUID();
  await pool.query("INSERT INTO hermes_agui_runtime.graph_sources(ns,id,version,title,hash,object_key,generation,size,bot) VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',$1,1,'Preserved source',$2,'sources/archived','1',10,'bot')",[source,'a'.repeat(64)]);
  await pool.query("INSERT INTO hermes_agui_runtime.graph_jobs(id,ns,source,version,state) VALUES ($1,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',$2,1,'pending')",[job,source]);
  await expect(pool.query(sql)).rejects.toThrow("drain V5 jobs");await pool.query("ROLLBACK");
  expect((await pool.query("SELECT state FROM hermes_agui_runtime.graph_jobs WHERE id=$1",[job])).rows[0].state).toBe("pending");
  await pool.query("UPDATE hermes_agui_runtime.graph_jobs SET state='completed' WHERE id=$1",[job]);await pool.query(sql);
  expect((await pool.query("SELECT hash FROM hermes_agui_runtime.graph_sources WHERE id=$1",[source])).rows[0].hash).toBe('a'.repeat(64));
  expect((await pool.query("SELECT state FROM hermes_agui_runtime.graph_jobs WHERE id=$1",[job])).rows[0].state).toBe("completed");
  expect((await pool.query("SELECT to_regclass('hermes_agui_runtime.graph_evidence') AS name")).rows[0].name).toBeTruthy();
  expect((await pool.query("SELECT to_regclass('hermes_agui_runtime.graph_edge_evidence') AS name")).rows[0].name).toBeNull();
 }finally{
  await pool?.end();
  // Pool.end can resolve before the server has consumed the socket's Terminate message.
  await expect.poll(async()=>Number((await admin.query("SELECT count(*) AS n FROM pg_stat_activity WHERE datname=$1",[name])).rows[0].n),{timeout:5000}).toBe(0);
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);await admin.end();
 }
},30000);
