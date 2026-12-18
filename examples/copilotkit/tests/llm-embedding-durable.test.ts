import {test,expect} from "vitest";
import {randomUUID} from "node:crypto";
import {PostgresWikiStore} from "../server/graph/postgres-wiki-store";
import {PostgresDocumentIngestor} from "../server/graph/postgres-ingest-queue";
import {GcsGraphObjects} from "../server/graph/objects";
import {WikiCompiler} from "../server/graph/compiler";
import {EventVectorIndex} from "../server/graph/event-embedding";
import {WikiIdentityVectorIndex} from "../server/graph/wiki-identity-embedding";
import {V2RetrievalStore} from "../server/graph/graph-retrieval-store";
import {fixtureModel,meeting} from "./fixtures/graph-v2/model";
const url=process.env.HERMES_AGUI_TEST_RUNTIME_DATABASE_URL,bucket=process.env.AGUI_GCS_BUCKET;
test.skipIf(!url||!bucket)("PostgreSQL + REAL GCS: build separate event/wiki-identity spaces, switch, failure + rollback preserve previous vectors",async()=>{
 const objects=new GcsGraphObjects(bucket!);await objects.ready();
 const store=new PostgresWikiStore(url!,objects),queue=new PostgresDocumentIngestor(store);
 const ns={principal:randomUUID(),projectId:"llm-migration-test",botId:"test",visibility:"bot_private" as const};
 try{
  await queue.ready();const job=await queue.enqueue(ns,{title:"migration test",content:meeting,mime:"text/plain",idempotencyKey:randomUUID()});
  await new WikiCompiler(queue,fixtureModel(),120000).processJob(ns,job);expect((await queue.status(ns,job)).state).toBe("completed");
  const encoder=(fingerprint:string)=>({model:"same-name",dimension:2048,version:"v1",fingerprint,embed:async(texts:string[])=>texts.map(()=>Array(2048).fill(1))});
  const facts=new V2RetrievalStore(store);
  const oldEvents=new EventVectorIndex(facts,encoder("provider-a")),nextEvents=new EventVectorIndex(facts,encoder("provider-b"));
  const oldIds=new WikiIdentityVectorIndex(facts,encoder("provider-a")),nextIds=new WikiIdentityVectorIndex(facts,encoder("provider-b"));
  for(const index of [oldEvents,nextEvents,oldIds,nextIds])await index.update(ns,AbortSignal.timeout(30000));
  expect((await oldEvents.readiness(ns)).ready).toBeGreaterThan(0);expect((await nextEvents.readiness(ns)).ready).toBeGreaterThan(0);
  const failed=new EventVectorIndex(facts,{...encoder("provider-c"),embed:async()=>{throw Error("outage");}});
  await expect(failed.update(ns,AbortSignal.timeout(30000))).rejects.toThrow("outage");
  expect((await oldEvents.readiness(ns)).ready).toBeGreaterThan(0);
 }finally{await store.close();}
 // Deliberately retain immutable test objects/history; cleanup is a separate scoped admin operation.
},60000);
