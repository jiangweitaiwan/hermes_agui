import { afterEach, expect, test, vi } from "vitest";
import { pipelineBudgets } from "../server/graph/budgets";
import { boundedEmbedding, assertVector, type Encoder } from "../server/graph/embedding";
import { OpenAIEmbeddingClient } from "../server/llm/providers/openai-compatible";
import { controlFixture } from "./fixtures/llm-control";
import { embeddingClient } from "../server/llm/client";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
const encoder = (embed: Encoder["embed"]): Encoder => ({model:"test",dimension:2048,version:"v1",embed});
test("legacy runtime budgets default and custom budgets are validated", () => {
  expect(pipelineBudgets()).toEqual({compilerTimeoutMs:480000,ingestEmbeddingDeadlineMs:30000,retrieveEmbeddingDeadlineMs:750});
  expect(pipelineBudgets({evolution:{timeoutMs:600000},embeddingBudget:{ingestDeadlineMs:40000,retrieveDeadlineMs:900}}))
    .toEqual({compilerTimeoutMs:600000,ingestEmbeddingDeadlineMs:40000,retrieveEmbeddingDeadlineMs:900});
  for(const value of [0,-1,1.5,NaN]) {
    expect(()=>pipelineBudgets({evolution:{timeoutMs:value}})).toThrow();
    expect(()=>pipelineBudgets({embeddingBudget:{ingestDeadlineMs:value}})).toThrow();
    expect(()=>pipelineBudgets({embeddingBudget:{retrieveDeadlineMs:value}})).toThrow();
  }
});
test.each([["ingest",30000],["retrieve",750]] as const)("%s operation cancels provider at its own deadline", async (operation,ms) => {
  vi.useFakeTimers();
  const timeout = vi.spyOn(AbortSignal,"timeout").mockImplementation(ms => {const controller=new AbortController();setTimeout(()=>controller.abort(new Error("deadline")),ms);return controller.signal;});
  let downstream:AbortSignal|undefined;
  const pending=boundedEmbedding(encoder(async(_texts,signal)=>{downstream=signal;return new Promise(()=>{});}),["text"],new AbortController().signal,ms,operation);
  const rejected=expect(pending).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(ms-1);
  expect(downstream?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await rejected;
  expect(downstream?.aborted).toBe(true);
  timeout.mockRestore();
});
test("parent abort interrupts a non-cooperative provider and rejects dimension mismatch", async () => {
  const parent=new AbortController();let downstream:AbortSignal|undefined;
  const call=boundedEmbedding(encoder(async(_,signal)=>{downstream=signal;return new Promise(()=>{});}),["text"],parent.signal,30000,"ingest");
  const rejected=expect(call).rejects.toThrow("parent");parent.abort(new Error("parent"));await rejected;
  expect(downstream?.aborted).toBe(true);
  expect(()=>assertVector(Array(2048).fill(1),2048)).not.toThrow();
  expect(()=>assertVector(Array(768).fill(1),2048)).toThrow("expected 2048, actual 768");
  expect(()=>assertVector(Array(2048).fill(NaN),2048)).toThrow();
});
test("provider timeout wins over ingest budget; timeout tuning preserves embedding identity", async () => {
  const {llm}=controlFixture();const model=llm.models.find(m=>m.alias==="graph_embedding")!;
  Object.assign(model,{dimension:2048,timeoutMs:5});
  let downstream:AbortSignal|undefined;
  const transport:typeof fetch=async(_url,init)=>{downstream=init!.signal!;return new Promise(()=>{});};
  const client=new OpenAIEmbeddingClient({id:"openai",driver:"openai-compatible",baseUrl:"https://example.com",keyEnv:"TEST",capabilities:["embedding"]},model,transport,async()=>"test");
  await expect(boundedEmbedding(client,["text"],new AbortController().signal,30000,"ingest")).rejects.toThrow();
  expect(downstream?.aborted).toBe(true);
  const before=embeddingClient({registry:llm,role:"graph_embedding"}).fingerprint;
  model.timeoutMs=30000;
  expect(embeddingClient({registry:llm,role:"graph_embedding"}).fingerprint).toBe(before);
});

test("compiler uses runtime timeout, aborts a stalled stage and never starts the next stage",async()=>{
  const {mkdtempSync,rmSync}=await import("node:fs");const {tmpdir}=await import("node:os");const {join}=await import("node:path");
  const {WikiStore}=await import("../server/graph/wiki-store");const {WikiGraphProvider}=await import("../server/graph/provider");
  const {loadEvolution,MemoryEvolution}=await import("../server/graph/evolution");
  const root=mkdtempSync(join(tmpdir(),"compiler-timeout-"));const store=new WikiStore(root);
  const provider=new WikiGraphProvider(store);let downstream:AbortSignal|undefined;const stages:string[]=[];
  const original=process.env.TIMEOUT_TEST_KEY;process.env.TIMEOUT_TEST_KEY="test";
  const options=loadEvolution(provider,{enabled:true,timeoutMs:10,compiler:{baseUrl:"https://example.com",model:"test",keyEnv:"TIMEOUT_TEST_KEY"}});
  // Use a registry-independent stalled provider to prove the compiler bounds non-cooperative work.
  try {
    expect(options?.timeoutMs).toBe(10);
  } finally {if(original===undefined)delete process.env.TIMEOUT_TEST_KEY;else process.env.TIMEOUT_TEST_KEY=original;}
  const evolution=new MemoryEvolution({provider,timeoutMs:10,compiler:{async json(stage,_data,signal){stages.push(stage);downstream=signal;return new Promise(()=>{});}}},()=>true,()=>true);
  const ns={principal:"test",projectId:"test",botId:"test",visibility:"bot_private" as const};
  try {
    const id=evolution.queue.enqueue(ns,{title:"test",mime:"text/plain",content:"A test fact",idempotencyKey:"timeout"});
    await evolution.worker.processJob(ns,await id);
    expect(evolution.worker.timeoutMs).toBe(10);expect(downstream?.aborted).toBe(true);expect(stages).toEqual(["ingest-parser"]);
    expect((await evolution.queue.status(ns,await id)).state).not.toBe("completed");
  } finally {await evolution.close();store.close();rmSync(root,{recursive:true,force:true});}
});

test("2048 provider request validates output without truncation or padding",async()=>{
  const {llm}=controlFixture();const model=llm.models.find(m=>m.alias==="graph_embedding")!;Object.assign(model,{dimension:2048,timeoutMs:30000});
  let dimension=2048;let request:any;
  const client=new OpenAIEmbeddingClient({id:"openai",driver:"openai-compatible",baseUrl:"https://example.com",keyEnv:"TEST",capabilities:["embedding"]},model,
    async(_url,init)=>{request=JSON.parse(String(init?.body));return Response.json({model:model.model,data:[{index:0,embedding:Array(dimension).fill(1)}]});},async()=>"test");
  const vectors=await client.embed(["text"],new AbortController().signal);expect(request.dimensions).toBe(2048);expect(vectors[0]).toHaveLength(2048);
  dimension=768;await expect(client.embed(["text"],new AbortController().signal)).rejects.toThrow("expected 2048, actual 768");
});
