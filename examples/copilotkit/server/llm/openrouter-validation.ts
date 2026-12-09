import type { Snapshot } from "./control-contract";
import { ControlError } from "./control-contract";
import { isOpenRouter, ModelRegistry, type ModelConfig } from "./config";
import { secretCredentials, type CredentialStore } from "./credentials";
import { managedTransport } from "./managed-transport";
import { OpenAICompatibleClient, OpenAIEmbeddingClient } from "./providers/openai-compatible";
import { boundedText } from "../http-body";

/** Chat-only success is insufficient: native agents require streamed tool calls. */
export async function probeNative(model:ModelConfig,key:string,transport:typeof fetch=managedTransport){
  const response=await transport("https://openrouter.ai/api/v1/chat/completions",{
    method:"POST",redirect:"error",signal:AbortSignal.timeout(5000),headers:{"Content-Type":"application/json",Authorization:`Bearer ${key}`},
    body:JSON.stringify({model:model.model,max_tokens:128,stream:true,provider:{require_parameters:true},
      messages:[{role:"user",content:"Call the ping tool with value ok."}],
      tools:[{type:"function",function:{name:"ping",description:"Synthetic connectivity check",parameters:{type:"object",properties:{value:{type:"string",enum:["ok"]}},required:["value"],additionalProperties:false}}}],
      tool_choice:{type:"function",function:{name:"ping"}}})});
  if(!response.ok){await response.body?.cancel();throw new Error("Native probe failed");}
  const text=await boundedText(response as unknown as Request,65536);
  let name="",args="",finished=false;
  for(const line of (text??"").split(/\r?\n/)){
    if(!line.startsWith("data:") || line.slice(5).trim()==="[DONE]")continue;
    const choice=JSON.parse(line.slice(5)).choices?.[0];
    for(const call of choice?.delta?.tool_calls??[]){if(call.index===0){name+=call.function?.name??"";args+=call.function?.arguments??"";}}
    if(choice?.finish_reason==="tool_calls")finished=true;
  }
  if(!finished || name!=="ping" || JSON.parse(args).value!=="ok")throw new Error("Native streaming/tool probe failed");
}
export async function validateOpenRouter(snapshot:Snapshot,secret?:string,store:CredentialStore=secretCredentials(secret),transport:typeof fetch=managedTransport){
  const registry=new ModelRegistry(snapshot.llm),models=registry.config.models.filter(m=>isOpenRouter(registry.provider(m.provider)));
  if(!models.length)return null;
  const credential=await store.read(),seen=new Set<string>();
  try {
    for(const model of models){
      const kind=model.alias==="graph_embedding"?"embedding":model.alias==="agent_primary"?"native":"json",id=`${model.model}:${kind}:${kind==="embedding"?model.dimension:""}`;
      if(seen.has(id))continue;
      if(seen.size>=16)throw new Error("Too many probe targets");
      seen.add(id);
      if(kind==="native")await probeNative(model,credential.key,transport);
      else if(kind==="embedding"){
        const provider=registry.provider(model.provider);
        if(provider.driver!=="openai-compatible")throw new Error("Invalid provider");
        await new OpenAIEmbeddingClient(provider,{...model,retries:0,timeoutMs:5000},transport,async()=>credential.key).embed(["Synthetic subject","Synthetic narrative"],AbortSignal.timeout(5000));
      } else {
        const provider=registry.provider(model.provider);
        if(provider.driver!=="openai-compatible")throw new Error("Invalid provider");
        const client=new OpenAICompatibleClient(provider,{...model,maxTokens:128,retries:0},transport,async()=>credential.key);
        const output=await client.generate('Return {"ok":true}.',{synthetic:true},{type:"object",properties:{ok:{type:"boolean"}},required:["ok"],additionalProperties:false},AbortSignal.timeout(5000));
        if(output?.ok!==true || Object.keys(output).length!==1)throw new Error("Invalid structured output");
      }
    }
    if((await store.read()).version!==credential.version)throw new Error("Credential changed");
    return credential.version;
  }catch{throw new ControlError(422,"OpenRouter model capability validation failed; check model and credential, then validate again");}
}
