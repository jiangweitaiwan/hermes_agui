import { expect,test,vi } from "vitest";
import { controlFixture } from "./fixtures/llm-control";
import { controlApi } from "../server/llm/control-api";
import { ControlStore } from "../server/llm/control-store";
import { candidate,hash } from "../server/llm/control-contract";

const state=vi.hoisted(()=>({key:"synthetic-old",version:"version/1",valid:true,writeFailed:false,readFailed:false}));
vi.mock("../server/llm/managed-transport",()=>({managedTransport:async()=>state.valid?Response.json({data:{label:"ignored"}}):new Response("synthetic-new",{status:401})}));
vi.mock("../server/llm/credentials",async original=>({...(await original<any>()),secretCredentials:()=>({
  read:async()=>{if(state.readFailed)throw new Error("unavailable");return {key:state.key,version:state.version};},
  write:async(key:string)=>{if(state.writeFailed)throw new Error("storage unavailable");state.key=key;state.version="version/2";},
})}));
function fixture(){
  const {llm,policy}=controlFixture();
  const provider={id:"openrouter",driver:"openai-compatible" as const,baseUrl:"https://openrouter.ai/api/v1",keyEnv:"OPENROUTER_API_KEY",capabilities:["chat" as const,"structured_output" as const]};
  policy.approved.providers.push(provider);policy.credentialSecret="projects/demo/secrets/openrouter";
  return {llm,policy,provider};
}
test("admin credential update is safe, audited and independent of draft/release",async()=>{
  const {policy}=fixture(),audit=vi.fn();
  const store={policy,pool:{},audit} as unknown as ControlStore;
  const api=controlApi(store,{authenticate:()=>({principal:"deployment-admin",ownerId:"owner",projectId:"project"})});
  const request=()=>new Request("https://app.example/api/admin/llm/providers/openrouter/credential",{method:"PUT",headers:{Origin:"https://app.example"},body:JSON.stringify({apiKey:"synthetic-new"})});
  state.valid=false;
  const failed=await api(request());expect(failed.status).toBe(422);expect(state.key).toBe("synthetic-old");expect(await failed.text()).not.toContain("synthetic-new");
  state.valid=true;state.writeFailed=true;expect((await api(request())).status).toBe(503);expect(state.key).toBe("synthetic-old");
  state.writeFailed=false;const response=await api(request());expect(response.status).toBe(200);expect(await response.json()).toEqual({providerId:"openrouter",configured:true});expect(state.key).toBe("synthetic-new");
  expect(JSON.stringify(audit.mock.calls)).not.toMatch(/synthetic-old|synthetic-new/);
  expect(audit.mock.calls.at(-1)?.slice(1)).toEqual(["probe","deployment-admin","credential_update openrouter: succeeded"]);
});
test("metadata exposes manual input even without approved models; unset secrets do not block Vertex",async()=>{
  const {policy}=fixture();state.readFailed=true;
  const api=controlApi({policy} as ControlStore,{authenticate:()=>({principal:"deployment-admin",ownerId:"owner",projectId:"project"})});
  const response=await api(new Request("https://app.example/api/admin/llm/providers"));
  expect(response.status).toBe(200);const providers=await response.json();
  expect(providers.find((p:any)=>p.id==="openrouter")).toMatchObject({modelInputMode:"manual",credentialAvailable:false,models:[],supportedRoles:expect.arrayContaining(["agent_primary","graph_parser"])});
  expect(providers.find((p:any)=>p.id==="google").modelInputMode).toBe("select");state.readFailed=false;
});
test("publish refuses a validation from a previous credential version",async()=>{
  const {llm,policy,provider}=fixture(),config:any=structuredClone(llm);config.providers.push(provider);config.models[0]={...config.models[0],provider:"openrouter",model:"vendor/new-model"};
  const snapshot=candidate(config,policy),store=new ControlStore("postgresql://test@localhost/test",policy);
  const query=vi.fn(async(sql:string)=>sql.includes("SELECT config,prompts,revision")?{rows:[{config,prompts:{},revision:1}]}:{rows:[{result:{passed:true,openrouterVersion:"version/old"}}]});
  vi.spyOn(store,"transaction").mockImplementation(async run=>run({query} as any));
  try{await expect(store.publish(1,1,hash(snapshot),"deployment-admin","test")).rejects.toThrow("Credential changed; validate again");}
  finally{await store.close();}
});

test("static provider metadata retains environment-key compatibility",async()=>{
  const {policy}=fixture();policy.mode="static";state.readFailed=true;
  const old=process.env.OPENROUTER_API_KEY;process.env.OPENROUTER_API_KEY="synthetic-static";
  try{
    const api=controlApi({policy} as ControlStore,{authenticate:()=>({principal:"deployment-admin",ownerId:"owner",projectId:"project"})});
    const providers=await (await api(new Request("https://app.example/api/admin/llm/providers"))).json();
    expect(providers.find((p:any)=>p.id==="openrouter").credentialAvailable).toBe(true);
  }finally{state.readFailed=false;if(old===undefined)delete process.env.OPENROUTER_API_KEY;else process.env.OPENROUTER_API_KEY=old;}
});
