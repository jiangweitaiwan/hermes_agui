import {expect,test,vi} from "vitest";
import {RegistryLLM} from "../server/llm/client";
import {controlFixture} from "./fixtures/llm-control";
function fixture(retries:number){
 const {llm}=controlFixture();const config:any=structuredClone(llm);
 config.providers.push({id:"openrouter",driver:"openai-compatible",baseUrl:"https://openrouter.ai/api/v1",keyEnv:"UNUSED",capabilities:["chat","structured_output"]});
 Object.assign(config.models.find((m:any)=>m.alias==="graph_parser"),{provider:"openrouter",model:"vendor/reasoning:free",maxTokens:8192,retries,fallback:[]});
 return config;
}
const exhausted=()=>Response.json({choices:[{finish_reason:"length",message:{content:null}}],usage:{completion_tokens:8192,completion_tokens_details:{reasoning_tokens:8190}}});
test("a configured retry reserves output space after explicit reasoning exhaustion",async()=>{
 const requests:any[]=[];
 const llm=new RegistryLLM(fixture(1),"graph_parser",{credential:async()=>"synthetic",observe:()=>{},transport:async(_url,init)=>{
  const body=JSON.parse(String(init?.body));requests.push(body);
  return requests.length===1?exhausted():Response.json({choices:[{finish_reason:"stop",message:{content:JSON.stringify({subjects:[],narratives:[],stableAttributes:[]})}}]});
 }});
 expect(await llm.json("v2-parser",{},AbortSignal.timeout(3000))).toEqual({subjects:[],narratives:[],stableAttributes:[]});
 expect(requests).toHaveLength(2);expect(requests[0].reasoning).toBeUndefined();
 expect(requests[1]).toMatchObject({max_tokens:8192,reasoning:{effort:"low"},provider:{require_parameters:true},response_format:{type:"json_object"}});
});
test("reasoning exhaustion does not add requests when retries are disabled",async()=>{
 const transport=vi.fn(async()=>exhausted());
 const llm=new RegistryLLM(fixture(0),"graph_parser",{credential:async()=>"synthetic",observe:()=>{},transport});
 await expect(llm.json("v2-parser",{},AbortSignal.timeout(3000))).rejects.toThrow();expect(transport).toHaveBeenCalledOnce();
});
