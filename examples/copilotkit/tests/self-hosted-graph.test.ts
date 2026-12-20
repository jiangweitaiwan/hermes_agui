import {test,expect} from "vitest";
import {mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {WikiStore} from "../server/graph/wiki-store";
import {DocumentIngestor} from "../server/graph/ingest-queue";
import {WikiCompiler} from "../server/graph/compiler";
import {V2RetrievalStore} from "../server/graph/graph-retrieval-store";
import {EventVectorIndex} from "../server/graph/event-embedding";
import {WikiIdentityVectorIndex} from "../server/graph/wiki-identity-embedding";
import {SelfHostedEmbeddingClient} from "../server/llm/providers/self-hosted";
import {fixtureModel,meeting} from "./fixtures/graph-v2/model";
test("Event ingestion, narrative queries and Wiki identity use the same 1024 space and preserve evidence",async()=>{
 const root=mkdtempSync(join(tmpdir(),"self-hosted-graph-")),store=new WikiStore(root),queue=new DocumentIngestor(store);
 const ns={principal:"synthetic",projectId:"self-hosted-test",botId:"test",visibility:"bot_private" as const};
 const provider={id:"self-hosted",driver:"self-hosted" as const,baseUrl:"https://hermes-embedding-test.a.run.app",audience:"https://hermes-embedding-test.a.run.app",modelRevision:"a".repeat(40),inferenceRevision:`sha256:${"b".repeat(64)}`,capabilities:["embedding" as const]};
 const options={alias:"graph_embedding",provider:provider.id,model:"BAAI/bge-m3",dimension:1024,version:"bge-m3-test",timeoutMs:2000,retries:0,maxTokens:1,fallback:[]};
 const transport:typeof fetch=async(_url,init)=>Response.json(JSON.parse(String(init?.body)).inputs.map(()=>[1,...Array(1023).fill(0)]));
 const encoder=new SelfHostedEmbeddingClient(provider,options,transport,async()=>"synthetic");
 try{
  const job=await queue.enqueue(ns,{title:"synthetic meeting",content:meeting,mime:"text/plain",idempotencyKey:"one"});
  await new WikiCompiler(queue,fixtureModel(),120000).processJob(ns,job);
  expect((await queue.status(ns,job)).state).toBe("completed");
  const retrieval=new V2RetrievalStore(store),events=new EventVectorIndex(retrieval,encoder),identities=new WikiIdentityVectorIndex(retrieval,encoder);
  await events.update(ns,AbortSignal.timeout(15000));await identities.update(ns,AbortSignal.timeout(15000));
  expect((await events.readiness(ns)).ready).toBeGreaterThan(0);expect((await identities.readiness(ns)).ready).toBeGreaterThan(0);
  expect((await events.encode(["Synthetic narrative query"],AbortSignal.timeout(2000)))[0]).toHaveLength(1024);
  expect(JSON.parse(events.key)[0]).toBe(encoder.fingerprint);expect(JSON.parse(identities.key)[0]).toBe(encoder.fingerprint);
  const before=await events.readiness(ns);
  const down=new SelfHostedEmbeddingClient(provider,options,async()=>new Response(null,{status:503}),async()=>"synthetic");
  await expect(new EventVectorIndex(retrieval,down).encode(["query"],AbortSignal.timeout(2000))).rejects.toThrow();
  expect(await events.readiness(ns)).toEqual(before);
 }finally{store.close();rmSync(root,{recursive:true,force:true});}
},15000);
