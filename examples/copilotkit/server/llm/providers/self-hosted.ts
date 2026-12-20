import { GoogleAuth } from "google-auth-library";
import { ModelRegistry, type ProviderConfig, type ModelConfig } from "../config";
import type { Encoder } from "../../graph/embedding";
import { assertVector } from "../../graph/embedding";
import { bounded, ProviderError, providerFetch, responseJSON, retryProvider } from "./http";
import type { TokenSource } from "./vertex";
type Provider = Extract<ProviderConfig,{driver:"self-hosted"}>;
const auth = new GoogleAuth();
const clients = new Map<string, ReturnType<GoogleAuth["getIdTokenClient"]>>();
export function idTokenSource(audience:string):TokenSource {
  return signal=>bounded(signal,async()=>{
    let pending=clients.get(audience);
    if(!pending){pending=auth.getIdTokenClient(audience);clients.set(audience,pending);pending.catch(()=>clients.delete(audience));}
    const headers=await (await pending).getRequestHeaders();
    const bearer=headers.get("authorization");
    if(!bearer?.startsWith("Bearer "))throw new ProviderError("auth");
    return bearer.slice(7);
  });
}
export class SelfHostedEmbeddingClient implements Encoder {
  readonly model:string; readonly dimension:number; readonly version:string; readonly fingerprint:string;
  readonly token:TokenSource;
  constructor(readonly provider:Provider,readonly options:ModelConfig,readonly transport:typeof fetch=fetch,token?:TokenSource){
    new ModelRegistry({version:1,providers:[provider],models:[options]});
    this.model=options.model;this.dimension=options.dimension!;this.version=options.version!;
    this.token=token??idTokenSource(provider.audience);
    this.fingerprint=JSON.stringify(["self-hosted",provider.id,provider.baseUrl,provider.audience,this.model,
      provider.modelRevision,provider.inferenceRevision,this.dimension,this.version,"cls","normalize:true","truncate:false","utf8-unmodified-v1"]);
  }
  get timeoutMs(){return this.options.timeoutMs;}
  async embed(texts:string[],signal:AbortSignal):Promise<number[][]>{
    // Conservative UTF-8 byte budget; TEI checks exact tokenizer length and never truncates.
    if(!texts.length || texts.length>32 || texts.some(t=>!t || Buffer.byteLength(t)>8190) || texts.reduce((n,t)=>n+Buffer.byteLength(t)+2,0)>32768)throw new Error("Embedding batch/token limit");
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(this.timeoutMs)]);
    return bounded(deadline,()=>retryProvider(this.options.retries,deadline,async()=>{
      const token=await this.token(deadline);
      deadline.throwIfAborted();
      const vectors=await responseJSON(await providerFetch(this.transport,`${this.provider.baseUrl}/embed`,{
        method:"POST",redirect:"error",signal:deadline,headers:{"Content-Type":"application/json",Authorization:`Bearer ${token}`},
        body:JSON.stringify({inputs:texts,normalize:true,truncate:false}),
      }),4194304);
      if(!Array.isArray(vectors) || vectors.length!==texts.length)throw new ProviderError("format");
      for(const vector of vectors){
        assertVector(vector,this.dimension);
        const norm=Math.hypot(...vector);
        if(!Number.isFinite(norm) || Math.abs(norm-1)>0.001)throw new ProviderError("format");
      }
      return vectors;
    }));
  }
}
