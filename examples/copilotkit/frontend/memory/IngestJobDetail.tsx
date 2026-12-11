import { useEffect,useState } from "react";
import { ingest,type StageArtifact } from "../api/ingest";
import { StageTimeline } from "./StageTimeline";
import { StageInspector,type Correction } from "./StageInspector";
interface Detail {job:{id:string;state:string;version:number;title:string;source:string;attempt:number;error:string|null;embeddingStatus?:string};stages:StageArtifact[]}
export function IngestJobDetail({bot,id,visibility,onBack}:{bot:string;id:string;visibility:string;onBack:()=>void}) {
 const [detail,setDetail]=useState<Detail>(),[focus,setFocus]=useState<StageArtifact>(),[artifact,setArtifact]=useState<StageArtifact>(),[error,setError]=useState(""),[refresh,setRefresh]=useState(0),[busy,setBusy]=useState(false),[corrections,setCorrections]=useState<Correction[]>([]),[source,setSource]=useState<string>();
 useEffect(()=>{
  const controller=new AbortController();let timer:ReturnType<typeof setTimeout>;
  const load=async()=>{try{const value=await ingest<Detail>(bot,`/${id}`,visibility,controller.signal);if(controller.signal.aborted)return;setDetail(value);if(["pending","running"].includes(value.job.state)||["pending","running"].includes(value.job.embeddingStatus??"")||value.stages.some(s=>s.status==="running"))timer=setTimeout(()=>void load(),5000);}catch(e){if(!controller.signal.aborted){setDetail(undefined);setArtifact(undefined);setSource(undefined);setError((e as Error).message);}}};
  void load();return()=>{controller.abort();clearTimeout(timer);};
 },[bot,id,visibility,refresh]);
 useEffect(()=>{setArtifact(undefined);setCorrections([]);if(!focus)return;const c=new AbortController();void ingest<StageArtifact>(bot,`/${id}/artifacts/${focus.id}`,visibility,c.signal).then(setArtifact).catch(e=>{if(!c.signal.aborted)setError(e.message);});return()=>c.abort();},[focus,refresh,bot,id,visibility]);
 async function action(name:string){if(!detail)return;setBusy(true);setError("");try{await ingest(bot,`/${id}/${name}`,visibility,undefined,{expectedSourceVersion:detail.job.version,artifactId:artifact?.id,stage:artifact?.stage,corrections:name==="revalidate"?corrections:undefined});}catch(e){setError((e as Error).message);}finally{setBusy(false);setRefresh(n=>n+1);}}
 const actionable=artifact&&["failed","needs_review"].includes(artifact.status)&&["failed","needs_review","cancelled"].includes(detail?.job.state??"");
 return <section aria-label="Ingest Job Detail"><button onClick={onBack}>Back to jobs</button>{error&&<p role="alert">{error}</p>}{detail&&<>
 <h3>{detail.job.title}</h3><p>{id} · {detail.job.state} · v{detail.job.version} · Attempt {detail.job.attempt}</p><pre>{detail.job.error}</pre>
 <button disabled={busy} onClick={()=>void ingest<{content:string}>(bot,`/${id}/source`,visibility).then(value=>setSource(value.content)).catch(e=>setError(e.message))}>View Source</button>{source&&<pre style={{whiteSpace:"pre-wrap",maxHeight:300,overflow:"auto"}}>{source}</pre>}
 {!detail.stages.length?<p>Stage details unavailable. This job was created before Ingest Inspector was enabled.</p>:<StageTimeline artifacts={detail.stages} onSelect={setFocus}/>}
 {focus&&<label>Historical Attempt<select value={focus.id} onChange={e=>setFocus(detail.stages.find(a=>a.id===e.target.value))}>{detail.stages.filter(a=>a.stage===focus.stage).map(a=><option key={a.id} value={a.id}>Attempt {a.attempt} · {a.status}</option>)}</select></label>}
 {artifact&&<StageInspector key={artifact.id} artifact={artifact} onCorrections={setCorrections}/>}
 <div><button disabled={busy||!actionable||artifact?.stage!=="parser"} onClick={()=>void action("revalidate")}>Revalidate Evidence</button>
 <button disabled={busy||!actionable||!["parser","subject_matcher","relation_abstractor"].includes(artifact?.stage??"")} onClick={()=>void action("regenerate")}>Regenerate Stage</button>
 <button disabled={busy||!["failed","cancelled"].includes(detail.job.state)} onClick={()=>void action("resume")}>Resume Job</button>
 <button disabled={busy||detail.job.state!=="completed"||detail.job.embeddingStatus==="running"} onClick={()=>void action("retry-embedding")}>Retry Embedding</button></div>
 </>}</section>;
}
