import { expect,test,vi } from "vitest";
import { candidate,hash,verifySnapshot } from "../server/llm/control-contract";
import { controlFixture } from "./fixtures/llm-control";
import { invalidateCredential,managedCredentials,updateCredential,type CredentialStore } from "../server/llm/credentials";
import { OpenAICompatibleClient } from "../server/llm/providers/openai-compatible";
import { validateOpenRouter,probeNative } from "../server/llm/openrouter-validation";
import { controlApi } from "../server/llm/control-api";
import type { ControlStore } from "../server/llm/control-store";
const provider={id:"openrouter",driver:"openai-compatible" as const,baseUrl:"https://openrouter.ai/api/v1",keyEnv:"OPENROUTER_API_KEY",capabilities:["chat" as const,"structured_output" as const]};
function fixture(){
  const {llm,policy}=controlFixture();policy.approved.providers.push(provider);
  const config=structuredClone(llm) as typeof policy.approved;config.providers.push(provider);
  for(const model of config.models)if(model.alias!=="graph_embedding"){model.provider="openrouter";model.model="vendor/new-model:free";}
  return {config,policy};
}
function storage(){
  let value={key:"synthetic-old",version:"versions/1"};
  const store:CredentialStore={read:async()=>value,write:vi.fn(async key=>{value={key,version:"versions/2"};})};return store;
}
test("manual models preserve snapshot verification without relaxing other providers or embedding",()=>{
  const {config,policy}=fixture(),snapshot=candidate(config,policy);expect(verifySnapshot(snapshot,hash(snapshot),policy)).toEqual(snapshot);
  for(const model of ["", "white space", "vendor/model?key=secret"]){const bad=structuredClone(config);bad.models[0].model=model;expect(()=>candidate(bad,policy)).toThrow();}
  const vertex=structuredClone(config);vertex.models[0].provider="google";vertex.models[0].model="gemini-not-approved";expect(()=>candidate(vertex,policy)).toThrow(/not approved/);
  const embedding=structuredClone(config);embedding.models.at(-1)!.provider="openrouter";expect(()=>candidate(embedding,policy)).toThrow();
  const endpoint=structuredClone(config);(endpoint.providers.at(-1) as typeof provider).baseUrl="https://other.example/v1";expect(()=>candidate(endpoint,policy)).toThrow();
});
test("invalid key cannot replace a working credential and responses never echo keys",async()=>{
  const store=storage();await expect(updateCredential("synthetic-new",store,async()=>new Response("synthetic-new",{status:401}))).rejects.toThrow("validation failed");
  expect(store.write).not.toHaveBeenCalled();expect((await store.read()).key).toBe("synthetic-old");
  expect(await updateCredential("synthetic-new",store,async()=>Response.json({data:{label:"ignored"}}))).toEqual({providerId:"openrouter",configured:true});
  expect((await store.read()).key).toBe("synthetic-new");
});
test("same client reads rotated credentials and preserves required JSON routing",async()=>{
  const {config}=fixture(),store=storage(),bodies:any[]=[],keys:string[]=[];
  const client=new OpenAICompatibleClient(provider,config.models[1],async(_url,init)=>{
    keys.push(new Headers(init?.headers).get("Authorization")!);bodies.push(JSON.parse(String(init?.body)));
    return Response.json({choices:[{finish_reason:"stop",message:{content:'{"ok":true}'}}]});
  },managedCredentials("unused",store));
  await client.generate("test",{}, {},AbortSignal.timeout(2000));await store.write("synthetic-new");invalidateCredential("unused");await client.generate("test",{}, {},AbortSignal.timeout(2000));
  expect(keys).toEqual(["Bearer synthetic-old","Bearer synthetic-new"]);expect(bodies[0]).toMatchObject({response_format:{type:"json_object"},provider:{require_parameters:true}});
});
const stream=()=>new Response('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"ping","arguments":"{\\"value\\":\\"ok\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n');
test("validation deduplicates JSON probes and requires streamed tool calls",async()=>{
  const {config,policy}=fixture(),store=storage();
  const transport=vi.fn(async(_url:any,init:any)=>JSON.parse(init.body).stream?stream():Response.json({choices:[{message:{content:'{"ok":true}'}}]}));
  expect(await validateOpenRouter(candidate(config,policy),undefined,store,transport)).toBe("versions/1");expect(transport).toHaveBeenCalledTimes(2);
  await expect(probeNative(config.models[0],"synthetic",async()=>Response.json({choices:[{message:{content:"ok"}}]}))).rejects.toThrow();
});
test("credential API protects authentication, admin and origin boundaries",async()=>{
  const {policy}=fixture(),store={policy} as ControlStore;
  for(const [identity,origin,status] of [[null,"https://app.example",401],[{principal:"other"},"https://app.example",403],[{principal:"deployment-admin"},"https://foreign.example",403]] as const){
    const api=controlApi(store,{authenticate:()=>identity as any});
    const response=await api(new Request("https://app.example/api/admin/llm/providers/openrouter/credential",{method:"PUT",headers:{Origin:origin},body:JSON.stringify({apiKey:"synthetic-secret"})}));
    expect(response.status).toBe(status);expect(response.headers.get("Cache-Control")).toBe("no-store");expect(await response.text()).not.toContain("synthetic-secret");
  }
});

test("Python Host and TypeScript accept the same manual-model snapshot",async()=>{
  const {spawnSync}=await import("node:child_process");
  const {config,policy}=fixture(),snapshot=candidate(config,policy);
  const result=spawnSync(process.env.HERMES_PYTHON??"../../.venv/bin/python",["-c",`
import sys,json
from hermes_agui.core.managed_llm import validate_snapshot
v=json.load(sys.stdin)
validate_snapshot(v['snapshot'],v['fingerprint'],v['policy'])
print('accepted')
`],{cwd:"../..",encoding:"utf8",input:JSON.stringify({snapshot,fingerprint:hash(snapshot),policy:{approved:policy.approved,taskFingerprint:snapshot.codeTaskFingerprint}})});
  expect(result.stderr).toBe("");expect(result.status).toBe(0);expect(result.stdout.trim()).toBe("accepted");
});

test("managed OpenRouter never falls back to an ambient key",async()=>{
  const old=process.env.OPENROUTER_API_KEY;process.env.OPENROUTER_API_KEY="ambient-key";
  try{await expect(managedCredentials(undefined,{read:async()=>{throw new Error("storage unavailable");},write:async()=>{}})(provider)).rejects.toThrow("storage unavailable");}
  finally{if(old===undefined)delete process.env.OPENROUTER_API_KEY;else process.env.OPENROUTER_API_KEY=old;}
});
