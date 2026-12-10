import {expect,test,vi} from "vitest";
import {validateOpenRouter} from "../server/llm/openrouter-validation";
import {OpenAIEmbeddingClient} from "../server/llm/providers/openai-compatible";
import {controlApi} from "../server/llm/control-api";
import type {ControlStore} from "../server/llm/control-store";
import {OpenAICompatibleClient} from "../server/llm/providers/openai-compatible";
import {candidate} from "../server/llm/control-contract";
import {controlFixture} from "./fixtures/llm-control";
const provider={id:"openrouter",driver:"openai-compatible" as const,baseUrl:"https://openrouter.ai/api/v1",keyEnv:"UNUSED",capabilities:["chat" as const,"structured_output" as const,"embedding" as const]};
const store={read:async()=>({key:"synthetic-secret",version:"v1"}),write:async()=>{}};
function fixture(){
 const {llm,policy}=controlFixture();policy.approved.providers.push(provider);
 const config=structuredClone(llm) as typeof policy.approved;config.providers.push(provider);
 for(const model of config.models)if(model.alias!=="graph_embedding"){model.provider="openrouter";model.model="vendor/reasoning:free";}
 return candidate(config,policy);
}
test("capability probes accept automatic streamed tools and budget for reasoning before JSON",async()=>{
 let native=0,json=0;
 expect(await validateOpenRouter(fixture(),undefined,store,async(_url,init)=>{
  const body=JSON.parse(String(init?.body));
  // This endpoint supports tools, but not forcing a specific named function.
  if(body.tool_choice)return new Response(null,{status:404});
  if(body.max_tokens<179)return Response.json({choices:[{finish_reason:"length",message:{content:""}}]});
  if(body.stream){native++;return new Response('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"ping","arguments":"{\\"value\\":\\"ok\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n');}
  json++;expect(body.response_format).toEqual({type:"json_object"});expect(body.provider.require_parameters).toBe(true);
  return Response.json({choices:[{finish_reason:"stop",message:{content:'{"ok":true}'}}]});
 })).toBe("v1");
 expect([native,json]).toEqual([1,1]);
});
test("incompatible models identify the task, model, capability and HTTP status without response secrets",async()=>{
 await expect(validateOpenRouter(fixture(),undefined,store,async()=>new Response('synthetic-secret provider-body',{status:404})))
  .rejects.toThrow("agent_primary (vendor/reasoning:free), native: HTTP 404; no compatible endpoint");
});
test("free embedding routes accept only their canonical model while retaining dimension checks",async()=>{
 const model={...fixture().llm.models.find(m=>m.alias==="graph_embedding")!,provider:"openrouter",model:"vendor/embed:free"};
 const embed=(returned:string,vector:number[])=>new OpenAIEmbeddingClient(provider,model,async()=>Response.json({model:returned,data:[{index:0,embedding:vector}]}),async()=>"synthetic").embed(["Synthetic"],AbortSignal.timeout(1000));
 expect(await embed("vendor/embed",[1,0,0])).toEqual([[1,0,0]]);
 await expect(embed("other/embed",[1,0,0])).rejects.toThrow();
 await expect(embed("vendor/embed",[1,0])).rejects.toThrow();
});

test("provider synthetic probe also leaves room for reasoning within configured limits",async()=>{
 const snapshot=fixture(),{policy}=controlFixture();
 const store={policy,draft:async()=>({revision:1,config:snapshot.llm}),audit:async()=>{},pool:{}} as unknown as ControlStore;
 const generate=vi.spyOn(OpenAICompatibleClient.prototype,"generate").mockImplementation(async function(this:OpenAICompatibleClient){
  expect(this.model.maxTokens).toBeGreaterThanOrEqual(179);
  expect(this.model.maxTokens).toBeLessThanOrEqual(1024);
  return {ok:true};
 });
 try{
  const api=controlApi(store,{authenticate:()=>({principal:"deployment-admin",ownerId:"owner",projectId:"workspace"})});
  const response=await api(new Request("http://localhost/api/admin/llm/providers/test",{method:"POST",body:JSON.stringify({providerId:"openrouter",draftRevision:1})}));
  expect((await response.json()).status).toBe("ok");expect(generate).toHaveBeenCalledOnce();
 }finally{generate.mockRestore();}
});
