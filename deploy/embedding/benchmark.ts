/** Synthetic only. Run using the application tsx; never print text, tokens or vectors. */
import {readFile} from "node:fs/promises";
import {SelfHostedEmbeddingClient} from "../../examples/copilotkit/server/llm/providers/self-hosted";
import {ModelRegistry} from "../../examples/copilotkit/server/llm/config";
const registry=new ModelRegistry(JSON.parse(await readFile(process.argv[2],"utf8"))),model=registry.model("graph_embedding"),provider=registry.provider(model.provider);
if(provider.driver!=="self-hosted")throw Error("Self-hosted registry required");
const client=new SelfHostedEmbeddingClient(provider,model);
async function measure(count:number,batch:number){
 const durations:number[]=[];let failures=0;
 for(let i=0;i<count;i++){
  const started=performance.now();
  try{await client.embed(Array.from({length:batch},(_,j)=>`Synthetic service ${j} cache incident and rollback. 測試服務快取與回復。`),AbortSignal.timeout(model.timeoutMs));durations.push(performance.now()-started);}catch{failures++;}
 }
 durations.sort((a,b)=>a-b);
 return {count,batch,failures,p50Ms:durations[Math.ceil(durations.length*.5)-1]??null,p95Ms:durations[Math.ceil(durations.length*.95)-1]??null};
}
const results=[];
for(const batch of [1,8,16,32])results.push(await measure(30,batch));
const mixed=await Promise.all([measure(30,1),measure(30,8)]);
console.log(JSON.stringify({inferenceRevision:provider.inferenceRevision,results,mixed}));
