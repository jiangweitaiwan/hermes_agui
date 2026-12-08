import {afterEach,expect,test,vi} from "vitest";
import {bindTaskDispatch} from "../server/graph/task-dispatch";
import type {PostgresDocumentIngestor} from "../server/graph/postgres-ingest-queue";
afterEach(()=>vi.restoreAllMocks());
function fixture(){
  const committed:string[]=[],query=vi.fn(async()=>({rows:[{id:"job"}]}));
  const enqueue=vi.fn(async(...args:unknown[])=>{committed.push("enqueue");return "job";});
  const retry=vi.fn(async(...args:unknown[])=>{committed.push("retry");});
  const queue={enqueue,retry,store:{pool:{query}}} as unknown as PostgresDocumentIngestor;
  const send=vi.fn(async(id:string)=>{expect(committed.length).toBeGreaterThan(0);});
  bindTaskDispatch(queue,{enqueue:send});
  return {queue,enqueue,retry,query,send,committed};
}
const ns={principal:"p",projectId:"p",botId:"b",visibility:"bot_private" as const};
test("upload, version update and retry await commit and delivery, preserving documentOnly",async()=>{
  const f=fixture(),input={title:"Guide.md",content:"knowledge",mime:"text/plain",idempotencyKey:"one"};
  expect(await f.queue.enqueue(ns,input,undefined,true)).toBe("job");
  expect(f.enqueue).toHaveBeenLastCalledWith(ns,input,undefined,true);
  await f.queue.enqueue(ns,{...input,sourceId:"source"},undefined,true);
  await f.queue.retry(ns,"job",true);
  expect(f.retry).toHaveBeenCalledWith(ns,"job",true);
  expect(f.send).toHaveBeenCalledTimes(3);
});
test("transaction failures never dispatch and dispatch failure preserves successful API mutation",async()=>{
  const f=fixture();vi.spyOn(console,"error").mockImplementation(()=>{});
  f.enqueue.mockRejectedValueOnce(new Error("rollback"));
  await expect(f.queue.enqueue(ns,{})).rejects.toThrow("rollback");expect(f.send).not.toHaveBeenCalled();
  f.retry.mockRejectedValueOnce(new Error("owner denied"));
  await expect(f.queue.retry(ns,"job",true)).rejects.toThrow("owner denied");expect(f.send).not.toHaveBeenCalled();
  f.send.mockRejectedValueOnce(new Error("credentials must not be logged"));
  await expect(f.queue.enqueue(ns,{})).resolves.toBe("job");
  expect(console.error).toHaveBeenCalledWith(JSON.stringify({event:"graph_task_dispatch",outcome:"failed",jobId:"job"}));
});
test("ineligible jobs, including completed/cancelled duplicates, are not sent",async()=>{
  const f=fixture();f.query.mockResolvedValue({rows:[]});
  await f.queue.enqueue(ns,{});expect(f.send).not.toHaveBeenCalled();
});
