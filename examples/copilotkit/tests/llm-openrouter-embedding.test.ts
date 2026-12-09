import {expect,test,vi} from "vitest";
import {candidate,hash} from "../server/llm/control-contract";
import {controlFixture} from "./fixtures/llm-control";
import {OpenAIEmbeddingClient} from "../server/llm/providers/openai-compatible";
import {validateOpenRouter} from "../server/llm/openrouter-validation";
import {embeddingClient} from "../server/llm/client";
import {withRelease} from "../server/llm/execution-release";
const provider={id:"openrouter",driver:"openai-compatible" as const,baseUrl:"https://openrouter.ai/api/v1",keyEnv:"UNUSED",capabilities:["chat" as const,"structured_output" as const,"embedding" as const]};
function fixture(){
 const {llm,policy}=controlFixture();policy.approved.providers.push(provider);
 const config=structuredClone(llm) as typeof policy.approved;config.providers.push(provider);
 Object.assign(config.models.find(m=>m.alias==="graph_embedding")!,{provider:"openrouter",model:"openai/text-embedding-3-small"});
 return {config,policy,snapshot:candidate(config,policy)};
}
test("manual embedding model shares the Python/TypeScript managed contract",async()=>{
 const {snapshot,policy,config}=fixture();const {spawnSync}=await import("node:child_process");
 const result=spawnSync(process.env.HERMES_PYTHON??"../../.venv/bin/python",["-c",`import sys,json
from hermes_agui.core.managed_llm import validate_snapshot
v=json.load(sys.stdin)
validate_snapshot(v['snapshot'],v['hash'],v['policy'])`],{cwd:"../..",encoding:"utf8",input:JSON.stringify({snapshot,hash:hash(snapshot),policy:{approved:policy.approved,taskFingerprint:snapshot.codeTaskFingerprint}})});
 expect(result.stderr).toBe("");expect(result.status).toBe(0);
 config.models.find(m=>m.alias==="graph_embedding")!.dimension=4;
 expect(()=>candidate(config,policy)).toThrow(/dimension/);
});
test("batch order and native dimension after optional parameter rejection",async()=>{
 const {snapshot}=fixture(),model=snapshot.llm.models.find(m=>m.alias==="graph_embedding")!;
 const transport=vi.fn(async(_url:any,init:any)=>{
  const body=JSON.parse(init.body);expect(body.encoding_format).toBe("float");
  if(body.dimensions)return new Response(null,{status:400});
  return Response.json({model:model.model,data:[{index:1,embedding:[0,1,0]},{index:0,embedding:[1,0,0]}]});
 });
 const client=new OpenAIEmbeddingClient(provider,model,transport,async()=>"synthetic");
 expect(await client.embed(["subject","narrative"],AbortSignal.timeout(1000))).toEqual([[1,0,0],[0,1,0]]);
 expect(transport).toHaveBeenCalledTimes(2);
});
for(const data of [
 [{index:0,embedding:[1,0,0]},{index:0,embedding:[1,0,0]}],
 [{index:0,embedding:[1,0,0]}],
 [{index:-1,embedding:[1,0,0]},{index:1,embedding:[1,0,0]}],
 ...[[0,0,0],[],[Infinity,0,0],[NaN,0,0],[1,0]].map(embedding=>[{index:0,embedding},{index:1,embedding:[1,0,0]}]),
 [null,{index:1,embedding:[1,0,0]}],
])test(`reject malformed embeddings ${JSON.stringify(data)}`,async()=>{
 const {snapshot}=fixture(),model=snapshot.llm.models.find(m=>m.alias==="graph_embedding")!;
 const client=new OpenAIEmbeddingClient(provider,model,async()=>Response.json({model:model.model,data}),async()=>"synthetic");
 await expect(client.embed(["a","b"],AbortSignal.timeout(1000))).rejects.toThrow();
});
test("embedding probe uses fresh version and rejects mid-validation rotation",async()=>{
 const {snapshot}=fixture();let version="v1";
 const store={read:vi.fn(async()=>({key:"synthetic",version})),write:async()=>{}};
 const transport=vi.fn(async(url:any,init:any)=>{
  expect(url).toBe("https://openrouter.ai/api/v1/embeddings");
  expect(new Headers(init.headers).get("Authorization")).toBe("Bearer synthetic");
  return Response.json({model:JSON.parse(init.body).model,data:[{index:0,embedding:[1,0,0]},{index:1,embedding:[0,1,0]}]});
 });
 expect(await validateOpenRouter(snapshot,"unused",store,transport)).toBe("v1");
 store.read.mockImplementationOnce(async()=>({key:"synthetic",version:"v1"}));version="v2";
 await expect(validateOpenRouter(snapshot,"unused",store,transport)).rejects.toThrow(/validation failed/);
});
test("long-lived managed encoder follows each pinned release",async()=>{
 const {llm,policy}=controlFixture(),{snapshot}=fixture(),baseline=candidate(llm,policy);
 const encoder=embeddingClient({registry:llm,role:"graph_embedding",managed:true},{credential:async()=>"synthetic",transport:async()=>Response.json({model:"openai/text-embedding-3-small",data:[{index:0,embedding:[1,0,0]}]})});
 const release=(s:typeof snapshot)=>({release_id:hash(s),snapshot:s,release_fingerprint:hash(s),model_fingerprint:s.modelFingerprint,task_fingerprint:s.taskFingerprint});
 expect(withRelease(release(baseline),()=>encoder.model)).toBe("gemini-embedding-001");
 expect(withRelease(release(snapshot),()=>encoder.model)).toBe("openai/text-embedding-3-small");
 expect(await withRelease(release(snapshot),()=>encoder.embed(["query"],AbortSignal.timeout(1000)))).toEqual([[1,0,0]]);
});
