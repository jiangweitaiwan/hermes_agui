import { resolveCredential, type CredentialResolver } from "../credentials";
import { isOpenRouter } from "../config";
import { usage, type Usage } from "../usage";
import type {ProviderConfig,ModelConfig} from "../config";
import {ProviderError,responseJSON,retryProvider} from "./http";
import {assertVector,validVector,type Encoder} from "../../graph/embedding";
type Provider=Extract<ProviderConfig,{driver:"openai-compatible"}>;
export class OpenAICompatibleClient {
  usage:Usage=usage(null,null);
  constructor(readonly provider:Provider,readonly model:ModelConfig,readonly transport:typeof fetch=fetch,readonly credential:CredentialResolver=resolveCredential,readonly reasoningEffort?:"low"){}
  async headers(){const key=await this.credential(this.provider);if(!key)throw new ProviderError("auth");return {"Content-Type":"application/json",Authorization:`Bearer ${key}`};}
  url(method:string){return `${this.provider.baseUrl.replace(/\/$/,"")}/${method}`;}
  async generate(system:string,data:unknown,schema:Record<string,unknown>,signal:AbortSignal){
    const body=await responseJSON(await this.transport(this.url("chat/completions"),{method:"POST",redirect:"error",signal,headers:await this.headers(),
      body:JSON.stringify({...(isOpenRouter(this.provider)?{provider:{require_parameters:true}}:{}),...(this.reasoningEffort===undefined?{}:{reasoning:{effort:this.reasoningEffort}}),model:this.model.model,max_tokens:this.model.maxTokens,response_format:{type:"json_object"},messages:[
        {role:"system",content:system+"\nOutput JSON schema: "+JSON.stringify(schema)},{role:"user",content:JSON.stringify(data)}]})}));
    this.usage=usage(body.usage?.prompt_tokens,body.usage?.completion_tokens);
    // OpenRouter reports when reasoning exhausted the total output budget before JSON.
    // Only that explicit signal enables a bounded reasoning budget on a configured retry.
    if(isOpenRouter(this.provider) && body.choices?.[0]?.finish_reason==="length" &&
      body.usage?.completion_tokens_details?.reasoning_tokens>=this.model.maxTokens*0.9)throw new ProviderError("reasoning");
    if(body.choices?.[0]?.finish_reason && body.choices[0].finish_reason!=="stop")throw new ProviderError("format");
    try{return JSON.parse(body.choices[0].message.content);}catch{throw new ProviderError("format");}
  }
}
export class OpenAIEmbeddingClient implements Encoder {
  readonly model:string;readonly dimension:number;readonly version:string;readonly fingerprint:string;
  readonly client:OpenAICompatibleClient;
  constructor(provider:Provider,readonly options:ModelConfig,transport:typeof fetch=fetch,credential:CredentialResolver=resolveCredential){
    this.client=new OpenAICompatibleClient(provider,options,transport,credential);this.model=options.model;this.dimension=options.dimension!;this.version=options.version!;
    this.fingerprint=JSON.stringify([provider.driver,provider.id,provider.baseUrl.replace(/\/$/,""),this.model,this.dimension,this.version,"symmetric","raw"]);
  }
  get timeoutMs(){return this.options.timeoutMs;}
  async embed(texts:string[],signal:AbortSignal):Promise<number[][]>{
    if(!texts.length||texts.length>32||texts.some(t=>!t||Buffer.byteLength(t)>16384))throw new Error("Embedding batch limit");
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(this.options.timeoutMs)]);
    return retryProvider(this.options.retries,deadline,async()=>{
      const request=async(dimensions:boolean)=>this.client.transport(this.client.url("embeddings"),{method:"POST",redirect:"error",signal:deadline,headers:await this.client.headers(),
        body:JSON.stringify({model:this.model,...(dimensions?{dimensions:this.dimension}:{}),encoding_format:"float",input:texts})});
      let response=await request(true);
      if(isOpenRouter(this.client.provider) && [400,422].includes(response.status)){
        await response.body?.cancel();response=await request(false);
      }
      const body=await responseJSON(response,4194304);
      // OpenRouter free routes return the canonical model ID without the routing suffix.
      const sameModel=body.model===this.model || (isOpenRouter(this.client.provider) && this.model.endsWith(":free") && body.model===this.model.slice(0,-5));
      if(!sameModel||!Array.isArray(body.data)||body.data.length!==texts.length)throw new ProviderError("format");
      const rows=body.data.sort((a:any,b:any)=>(a?.index??-1)-(b?.index??-1));
      for (const row of rows) assertVector(row?.embedding,this.dimension);
      if(rows.some((r:any,i:number)=>!r || r.index!==i||!validVector(r.embedding,this.dimension)))throw new ProviderError("format");
      return rows.map((r:any)=>r.embedding);
    });
  }
}
