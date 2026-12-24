import {v6Fixture} from "./fixtures/v6-contract";
import {afterEach, expect, test, vi} from "vitest";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {WikiStore} from "../server/graph/wiki-store";
import {DocumentIngestor} from "../server/graph/ingest-queue";
import {SessionIngestor} from "../server/graph/session-ingestor";
import {WikiCompiler,compileGraph} from "../server/graph/compiler";
const ns={principal:"p",projectId:"p",botId:"b",visibility:"bot_private" as const};
const cleanup:(()=>void)[]=[];
afterEach(()=>{cleanup.splice(0).reverse().forEach(fn=>fn());vi.restoreAllMocks();});
function fixture(){
  const root=mkdtempSync(join(tmpdir(),"admission-mvp-")),store=new WikiStore(root),queue=new DocumentIngestor(store);
  cleanup.push(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  return {store,queue};
}
test("brief preferences enter admission while blank, sensitive and unauthorized sources do not",()=>{
  const {queue}=fixture(),service=new SessionIngestor(queue);
  const value={namespace:ns,threadId:"t",runId:"r",messageId:"u",user:"我偏好深色介面",assistants:[{id:"a",text:"好的"}]};
  expect(service.enqueue(value)).toBeTruthy();
  expect(service.enqueue(value)).toBe(service.enqueue(value));
  expect(service.enqueue({...value,user:" "})).toBeUndefined();
  expect(service.enqueue({...value,assistants:[{id:"a",text:" "}]})).toBeUndefined();
  expect(service.enqueue({...value,user:"api_key=real-secret-value"})).toBeUndefined();
  expect(new SessionIngestor(queue,()=>false).enqueue(value)).toBeUndefined();
  expect(service.metrics).toMatchObject({skipped_empty:2,skipped_sensitive:1});
});
test("empty parser output completes atomically without downstream calls or publication artifacts",async()=>{
  const {queue}=fixture(),id=queue.enqueue(ns,{title:"hello",content:"Thanks!",mime:"text/plain",idempotencyKey:"one"});
  const json=vi.fn().mockResolvedValue({evidence:[],events:[],wikis:[]});
  await new WikiCompiler(queue,{json},120000).processJob(ns,id);
  expect(queue.status(ns,id).state).toBe("completed");
  expect(json.mock.calls.map(c=>c[0])).toEqual(["ingest-parser"]);
  expect(await queue.graphSubjects(ns)).toEqual([]);
  expect(queue.store.db.prepare("SELECT count(*) AS n FROM pages").get()!.n).toBe(0);
});
test("invalid schema, invalid evidence and provider failures remain ingest failures",async()=>{
  const {queue}=fixture();
  for(const [i,value] of [{wikis:[]},{events:[],wikis:[{ref:"s",name:"Bob",type:"person",quote:"absent",attributes:[],states:[]}],narratives:[]},new Error("provider unavailable")].entries()){
    const id=queue.enqueue(ns,{title:"hello",content:`Thanks ${i}`,mime:"text/plain",idempotencyKey:String(i)});
    await new WikiCompiler(queue,{json:async()=>{if(value instanceof Error)throw value;return value;}},120000).processJob(ns,id);
    expect(queue.status(ns,id).state).not.toBe("completed");
  }
});
test("attribute-only knowledge skips relation LLM while retaining Wiki publication",async()=>{
  const {queue}=fixture(),content="Cache uses TTL",id=queue.enqueue(ns,{title:"cache",content,mime:"text/plain",idempotencyKey:"one"});
  const source=queue.source(queue.claim(ns)!);
  const json=vi.fn().mockResolvedValue(v6Fixture({events:[],wikis:[{ref:"s",name:"Cache",type:"concept",identity:"Cache",quote:content,attributes:[{kind:"design",text:content,quote:content}],states:[]}],narratives:[]}));
  const publication=await compileGraph(queue,{json},ns,source,AbortSignal.timeout(5000));
  expect(json.mock.calls.map(c=>c[0])).toEqual(["ingest-parser"]);
  expect(publication.pages).toHaveLength(1);expect(publication.edges).toEqual([]);
});
