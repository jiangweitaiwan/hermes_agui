import {expect,test,vi} from "vitest";
import {ModelRegistry} from "../server/llm/config";
import {SelfHostedEmbeddingClient} from "../server/llm/providers/self-hosted";
import {validateSelfHosted} from "../server/llm/self-hosted-validation";
import {candidate,hash} from "../server/llm/control-contract";
import {controlFixture} from "./fixtures/llm-control";
const provider={id:"self-hosted",driver:"self-hosted" as const,baseUrl:"https://hermes-embedding-test.asia-east1.run.app",audience:"https://hermes-embedding-test.asia-east1.run.app",modelRevision:"a".repeat(40),inferenceRevision:`sha256:${"b".repeat(64)}`,capabilities:["embedding" as const]};
const model={alias:"graph_embedding",provider:provider.id,model:"BAAI/bge-m3",dimension:1024,version:"bge-m3-v1",timeoutMs:2000,retries:1,maxTokens:1,fallback:[]};
const vector=(index=0)=>Array.from({length:1024},(_,i)=>Number(i===index));
export function fixture(){
 const base=controlFixture(),policy=base.policy,llm=structuredClone(base.llm) as typeof policy.approved;
 llm.providers.push(provider);Object.assign(llm.models.find(m=>m.alias==="graph_embedding")!,model);
 policy.approved=structuredClone(llm);
 return {llm,policy,snapshot:candidate(llm,policy)};
}
test("ordered native TEI request uses ID token and immutable identity",async()=>{
 const transport=vi.fn(async(url:any,init:any)=>{
  expect(url).toBe(`${provider.baseUrl}/embed`);expect(init.redirect).toBe("error");
  expect(new Headers(init.headers).get("authorization")).toBe("Bearer synthetic");
  expect(JSON.parse(init.body)).toEqual({inputs:["a","b"],normalize:true,truncate:false});
  return Response.json([vector(),vector(1)]);
 });
 const client=new SelfHostedEmbeddingClient(provider,model,transport,async()=>"synthetic");
 expect(await client.embed(["a","b"],AbortSignal.timeout(2000))).toEqual([vector(),vector(1)]);
 expect(new SelfHostedEmbeddingClient(provider,{...model,timeoutMs:100}).fingerprint).toBe(client.fingerprint);
 expect(new SelfHostedEmbeddingClient({...provider,inferenceRevision:`sha256:${"c".repeat(64)}`},model).fingerprint).not.toBe(client.fingerprint);
});
for(const status of [403,401,429,503])test(`bounded HTTP retry ${status}`,async()=>{
 const transport=vi.fn(async()=>new Response(null,{status}));
 await expect(new SelfHostedEmbeddingClient(provider,model,transport,async()=>"synthetic").embed(["a"],AbortSignal.timeout(2000))).rejects.toThrow();
 expect(transport).toHaveBeenCalledTimes(status===429||status===503?2:1);
});
for(const vectors of [[],[vector(),vector()],[[]],[Array(1024).fill(0)],[Array(1024).fill(1)],[[1]],[Array(1024).fill(null)]])test("reject malformed shape/dimension/norm",async()=>{
 const transport=vi.fn(async()=>Response.json(vectors));
 await expect(new SelfHostedEmbeddingClient(provider,model,transport,async()=>"synthetic").embed(["a"],AbortSignal.timeout(2000))).rejects.toThrow();expect(transport).toHaveBeenCalledTimes(1);
});
test("aborted request and excessive inputs do not acquire token",async()=>{
 const token=vi.fn(async()=>"synthetic"),client=new SelfHostedEmbeddingClient(provider,model,fetch,token);
 await expect(client.embed(["a"],AbortSignal.abort())).rejects.toThrow();
 await expect(client.embed(["a".repeat(16385)],AbortSignal.timeout(2000))).rejects.toThrow();expect(token).not.toHaveBeenCalled();
});
test("deadline bounds token acquisition",async()=>{
 const client=new SelfHostedEmbeddingClient(provider,{...model,timeoutMs:10},fetch,()=>new Promise(()=>{}));
 await expect(client.embed(["a"],AbortSignal.timeout(2000))).rejects.toThrow();
});
test("registry rejects chat, arbitrary endpoints and unapproved draft authority",()=>{
 const {llm,policy}=fixture();expect(new ModelRegistry(llm).model("graph_embedding").dimension).toBe(1024);
 for(const patch of [{baseUrl:"https://evil.example",audience:"https://evil.example"},{audience:"https://other.run.app"},{capabilities:["chat"]}]){
  const config=structuredClone(llm);Object.assign(config.providers.find(p=>p.id===provider.id)!,patch);expect(()=>candidate(config,policy)).toThrow();
 }
 const config=structuredClone(llm);Object.assign(config.models.find(m=>m.alias==="agent_primary")!,{provider:provider.id});expect(()=>new ModelRegistry(config)).toThrow();
 const changed=structuredClone(llm);Object.assign(changed.providers.find(p=>p.id===provider.id)!,{modelRevision:"c".repeat(40)});expect(()=>candidate(changed,policy)).toThrow(/approved/);
});
test("candidate capability validation returns safe IAM errors",async()=>{
 const {snapshot}=fixture();await expect(validateSelfHosted(snapshot,async()=>new Response(null,{status:403}),async()=>"secret")).rejects.toThrow(/IAM denied/);
 expect(await validateSelfHosted(snapshot,async()=>Response.json([vector(),vector(1)]),async()=>"synthetic")).toEqual({status:"ok",inferenceRevision:provider.inferenceRevision});
});
test("Python and TS canonical registry fingerprints match",async()=>{
 const {llm,snapshot,policy}=fixture();const {spawnSync}=await import("node:child_process");
 const result=spawnSync(process.env.HERMES_PYTHON??"../../.venv/bin/python",["-c",`import sys,json
from hermes_agui.core.llm_registry import parse_registry,fingerprint,agent_route
from hermes_agui.core.managed_llm import validate_snapshot
value=json.load(sys.stdin)
raw=value['llm']
validate_snapshot(value['snapshot'],value['hash'],value['policy'])
print(fingerprint(parse_registry(raw)))
try: agent_route(raw,'graph_embedding')
except ValueError: pass
else: raise AssertionError('embedding accepted for native route')`],{cwd:"../..",encoding:"utf8",input:JSON.stringify({llm,snapshot,hash:hash(snapshot),policy:{approved:policy.approved,taskFingerprint:snapshot.codeTaskFingerprint}})});
 expect(result.stderr).toBe("");expect(result.status).toBe(0);expect(result.stdout.trim()).toBe(new ModelRegistry(llm).fingerprint);
});
test("managed encoder executes the pinned immutable snapshot rather than a modified draft",async()=>{
 const {llm,policy,snapshot}=fixture();const {embeddingClient}=await import("../server/llm/client");const {withRelease}=await import("../server/llm/execution-release");
 const encoder=embeddingClient({registry:llm,role:"graph_embedding",managed:true},{token:async()=>"synthetic",transport:async()=>Response.json([vector()])});
 const release={release_id:hash(snapshot),snapshot,release_fingerprint:hash(snapshot),model_fingerprint:snapshot.modelFingerprint,task_fingerprint:snapshot.taskFingerprint};
 const changed=structuredClone(llm);changed.models.find(m=>m.alias==="graph_embedding")!.timeoutMs=3000;
 expect(candidate(changed,policy).modelFingerprint).not.toBe(snapshot.modelFingerprint);
 expect(withRelease(release,()=>encoder.timeoutMs)).toBe(model.timeoutMs);
 expect(await withRelease(release,()=>encoder.embed(["query"],AbortSignal.timeout(2000)))).toEqual([vector()]);
 expect(()=>encoder.embed(["query"],AbortSignal.timeout(2000))).toThrow(/release pin/);
});
test("management probes an approved candidate before cutover without publishing or changing dimension",async()=>{
 const {controlApi}=await import("../server/llm/control-api");const validation=await import("../server/llm/self-hosted-validation");
 const probe=vi.spyOn(validation,"probeSelfHosted").mockResolvedValue({status:"ok",inferenceRevision:provider.inferenceRevision});
 try{
  const base=controlFixture(),llm=structuredClone(base.llm) as typeof base.policy.approved,policy=base.policy;
  llm.providers.push(provider);policy.approved.providers.push(provider);
  policy.embeddingCandidates=[{provider:provider.id,model:model.model,dimension:1024,version:model.version}];
  const store={policy,pool:{},draft:async()=>({revision:1,config:llm,prompts:{}}),audit:vi.fn(async()=>{})};
  const api=controlApi(store as any,{authenticate:()=>({principal:"deployment-admin",ownerId:"owner",projectId:"project"})});
  const response=await api(new Request("http://localhost/api/admin/llm/providers/test",{method:"POST",body:JSON.stringify({providerId:provider.id,draftRevision:1})}));
  expect(response.status).toBe(200);expect((await response.json()).status).toBe("ok");
  expect(probe.mock.calls[0][0].models[0]).toMatchObject({model:"BAAI/bge-m3",dimension:1024});
  expect(llm.models.find(m=>m.alias==="graph_embedding")!.dimension).toBe(3);
 }finally{probe.mockRestore();}
});
