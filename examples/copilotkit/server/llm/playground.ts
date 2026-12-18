import { environmentCredentials, managedCredentials } from "./credentials";
import { z } from "zod";
import { candidate, hash, ControlError, type Snapshot } from "./control-contract";
import type { ControlStore, Release } from "./control-store";
import { RegistryLLM, type ClientDependencies } from "./client";
import { withRelease } from "./execution-release";
import { parseV5Source } from "../graph/ingest-parser";
import { assembleV5Events, abstractV5Relations } from "../graph/relation-abstractor";
import { QueryParser } from "../graph/query-parser";
import { MemoryPlanner } from "../memory/planner";
import { V4Storyteller } from "../memory/storyteller";
import { verifyWikiPair } from "../graph/dreaming-verifier";
import { rewriteMergedWiki } from "../graph/dreaming-rewriter";
import type { V4MemoryNet } from "../graph/memory-net";
import type { Subject } from "../graph/graph-types";
import { failure, result, issue } from "./validation/pipeline";
import type { ExecutionRecord } from "./observability";
export const PlaygroundInput=z.object({draftRevision:z.number().int().positive(),
  mode:z.enum(["ingest-parser","ingest-abstractor","retrieve-planner","retrieve-parser","retrieve-storyteller","dreaming-verifier","dreaming-rewriter","ingest","retrieval"]),
  input:z.string().min(1).max(4000),vendorEgressAcknowledged:z.literal(true)}).strict();
function release(snapshot:Snapshot):Release{return {snapshot,release_id:`playground-${hash(snapshot)}`,release_fingerprint:hash(snapshot),model_fingerprint:snapshot.modelFingerprint,task_fingerprint:snapshot.taskFingerprint};}
/** No store, queue, tools or publication capability is supplied to this runner. */
export async function playgroundSnapshot(snapshot:Snapshot,input:z.infer<typeof PlaygroundInput>,signal:AbortSignal,deps:ClientDependencies={}){
  const records:ExecutionRecord[]=[],raw:Array<{stage:string;output:unknown}>=[];
  const started=Date.now(),bounded=AbortSignal.any([signal,AbortSignal.timeout(10000)]);
  const config=structuredClone(snapshot.llm);
  config.models=config.models.map(m=>m.alias==="graph_embedding"?m:{...m,timeoutMs:Math.min(m.timeoutMs,3000),retries:0,maxTokens:Math.min(m.maxTokens,2048),fallback:[]});
  return withRelease(release(snapshot),async()=>{
    const client=new RegistryLLM(config,"graph_parser",{...deps,observe:r=>records.push(r)});
    const llm={json:async(stage:string,data:unknown,s:AbortSignal)=>{const output=await client.json(stage,data,s);if(Buffer.byteLength(JSON.stringify(output))>65536){throw new ControlError(422,"Playground output budget");}raw.push({stage,output});return output;}};
    const source={id:"synthetic",ns:"playground",version:1,hash:"synthetic",title:"Synthetic input",content:input.input,deleted:0};
    const emptyNet:V4MemoryNet={query:{subjects:[],narratives:[],temporal:{kind:"unknown"}},temporal:{kind:"unknown"},seeds:[],subjects:[],events:[],edges:[],wikiSections:[],wikiAttributes:[],wikiStates:[],provenance:[],activationPaths:[],truncated:false,truncationReasons:[],stats:{querySubjectCount:0,matchedSeedCount:0,matchKinds:{exact:0,normalized_exact:0,partial:0},depthCandidates:[],missingVectorEvents:0}};
    try{
      let output:unknown;
      if(input.mode==="retrieve-planner"){
        output=await new MemoryPlanner(llm,3000).plan(input.input,[],bounded);
      }else if(input.mode==="retrieve-parser"||input.mode==="retrieval"){
        const query=await new QueryParser(llm,3000).parse(input.input,bounded);
        output=input.mode==="retrieval"?{query,story:await new V4Storyteller(llm,3000).tell(input.input,{...emptyNet,query:query.plan},bounded)}:query;
      }else if(input.mode==="retrieve-storyteller"){
        output=await new V4Storyteller(llm,3000).tell(input.input,emptyNet,bounded);
      }else if(input.mode==="dreaming-verifier"){
        const subjA:Subject={subjectId:"subj_a",canonicalName:"Synthetic A",type:"person",wikiPageId:"page_subj_a",sectionKey:"subj_a",identityKey:"v5:subj_a",identity:input.input.slice(0,120),aliases:[]};
        const subjB:Subject={subjectId:"subj_b",canonicalName:"Synthetic B",type:"person",wikiPageId:"page_subj_b",sectionKey:"subj_b",identityKey:"v5:subj_b",identity:input.input.slice(0,120),aliases:[]};
        output=await verifyWikiPair(llm,{subject:subjA,aliases:[],attributes:[],states:[],revision:"rev-a"},{subject:subjB,aliases:[],attributes:[],states:[],revision:"rev-b"},bounded);
      }else if(input.mode==="dreaming-rewriter"){
        const winner:Subject={subjectId:"subj_a",canonicalName:"Synthetic",type:"person",wikiPageId:"page_subj_a",sectionKey:"subj_a",identityKey:"v5:subj_a",identity:input.input.slice(0,120),aliases:[]};
        const loser:Subject={subjectId:"subj_b",canonicalName:"Synthetic Alias",type:"person",wikiPageId:"page_subj_b",sectionKey:"subj_b",identityKey:"v5:subj_b",aliases:[]};
        output=await rewriteMergedWiki(llm,{winner,loser,attributes:[],aliases:[]},bounded);
      }else {
        const parsed=await parseV5Source(llm,source,bounded);
        if(input.mode==="ingest-parser")output=parsed;
        else {
          const subjectsByRef=new Map<string,Subject>(parsed.wikis.map((w,i)=>[w.ref,{subjectId:`subj_${i}`,canonicalName:w.name,type:w.type,wikiPageId:`page_subj_${i}`,sectionKey:`subj_${i}`,identityKey:`v5:subj_${i}`,...(w.identity?{identity:w.identity}:{}),aliases:w.aliases}]));
          const assembled=assembleV5Events(parsed,subjectsByRef,source,undefined);
          const edges=await abstractV5Relations(llm,parsed,subjectsByRef,assembled,source,undefined,bounded);
          output=input.mode==="ingest-abstractor"?{events:assembled.events,edges}:{parsed,events:assembled.events,edges};
        }
      }
      if(Buffer.byteLength(JSON.stringify(raw))>65536)throw new ControlError(422,"Playground output budget");
      const serialized=output as {status?:string;query?:{status?:string};story?:{status?:string}};
      const fallback=serialized?.status==="fallback"||serialized?.status==="deterministic_fallback"||serialized?.query?.status==="fallback"||serialized?.story?.status==="deterministic_fallback";
      return envelope(output,result(input.mode,fallback?[issue(input.mode,"domain","SEMANTIC_UNCERTAIN","needs_review")]:[],["output","evidence","domain"]));
    }catch(error){return envelope(null,failure(input.mode,error,bounded.aborted));}
    function envelope(output:unknown,validation:ReturnType<typeof result>|null){
      return {output,raw,validation,records,latencyMs:Date.now()-started,candidateHash:hash(snapshot),
        taskFingerprint:snapshot.taskFingerprint,modelFingerprint:snapshot.modelFingerprint,
        checkedLayers:validation?.checkedLayers??[],
        notRun:["persistence","ACL","lease","publication","vector search","native agent harness"],publication:false,
        context:"synthetic upstream context; empty store / empty memory net",estimatedCost:null};
    }
  });
}
export async function playground(store:ControlStore,body:unknown,signal:AbortSignal,deps:ClientDependencies={}){
  const input=PlaygroundInput.parse(body),draft=await store.draft();
  if(input.draftRevision!==draft.revision)throw new ControlError(409,"Draft changed; reload");
  const active=await store.active(),snapshot=candidate(draft.config,store.policy,draft.prompts??undefined);
  // Sequential arms bound total inference concurrency. Both use the identical input and synthetic context.
  return {baseline:await playgroundSnapshot(active.snapshot,input,signal,{credential:store.policy.mode==="managed"?managedCredentials(store.policy.credentialSecret):environmentCredentials,transport: (await import("./managed-transport")).managedTransport,...deps}),
    candidate:await playgroundSnapshot(snapshot,input,signal,{credential:store.policy.mode==="managed"?managedCredentials(store.policy.credentialSecret):environmentCredentials,transport:(await import("./managed-transport")).managedTransport,...deps})};
}
