import type { Snapshot } from "./control-contract";
import { ControlError } from "./control-contract";
import { ModelRegistry, type RegistrySettings } from "./config";
import { SelfHostedEmbeddingClient } from "./providers/self-hosted";
import { ProviderError } from "./providers/http";
import { managedTransport } from "./managed-transport";
import type { TokenSource } from "./providers/vertex";
export async function validateSelfHosted(snapshot:Snapshot,transport:typeof fetch=managedTransport,token?:TokenSource){
  return probeSelfHosted(snapshot.llm,transport,token);
}
export async function probeSelfHosted(settings:RegistrySettings,transport:typeof fetch=managedTransport,token?:TokenSource){
  const registry=new ModelRegistry(settings),model=registry.model("graph_embedding"),provider=registry.provider(model.provider);
  if(provider.driver!=="self-hosted")return null;
  try{
    await new SelfHostedEmbeddingClient(provider,{...model,retries:0,timeoutMs:Math.min(model.timeoutMs,30000)},transport,token)
      .embed(["Synthetic cache incident", "Synthetic service rollback"],AbortSignal.timeout(Math.min(model.timeoutMs,30000)));
    return {status:"ok",inferenceRevision:provider.inferenceRevision};
  }catch(error){
    const reason=error instanceof ProviderError ? error.code==="auth"||error.status===401||error.status===403?"IAM denied":error.code==="format"?"invalid vector":`endpoint HTTP ${error.status}`
      : error instanceof Error && error.message.startsWith("Embedding dimension mismatch")?"dimension mismatch"
      : error instanceof Error && error.message==="Invalid embedding vector"?"invalid vector"
      : error instanceof Error && ["AbortError","TimeoutError"].includes(error.name)?"timeout":"endpoint unreachable or probe failed";
    throw new ControlError(422,`Self-hosted capability validation failed: ${reason}`);
  }
}
