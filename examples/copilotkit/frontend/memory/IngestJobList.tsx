import { useEffect,useState } from "react";
import { ingest,type IngestJobSummary } from "../api/ingest";
import { IngestJobDetail } from "./IngestJobDetail";
export function IngestJobList({bot,scope}:{bot:string;scope:string}) {
 const [visibility,setVisibility]=useState(scope==="all"?"bot_private":scope),[status,setStatus]=useState(""),[sourceType,setSourceType]=useState(""),[q,setQ]=useState(""),[after,setAfter]=useState(""),[next,setNext]=useState<string>(),[jobs,setJobs]=useState<IngestJobSummary[]>([]),[error,setError]=useState(""),[selected,setSelected]=useState<string>(),[refresh,setRefresh]=useState(0);
 useEffect(()=>{
  if(selected)return;const controller=new AbortController();let timer:ReturnType<typeof setTimeout>;
  const load=async()=>{try{const result=await ingest<{jobs:IngestJobSummary[];nextCursor?:string}>(bot,"",visibility,controller.signal,undefined,new URLSearchParams({status,sourceType,q,after,limit:"25"}));if(controller.signal.aborted)return;setJobs(result.jobs);setNext(result.nextCursor);setError("");if(result.jobs.some(j=>["pending","running"].includes(j.state)||["pending","running"].includes(j.embeddingStatus??"")))timer=setTimeout(()=>void load(),5000);}catch(e){if(!controller.signal.aborted){setJobs([]);setError((e as Error).message);}}};void load();return()=>{controller.abort();clearTimeout(timer);};
 },[bot,visibility,status,sourceType,q,after,selected,refresh]);
 if(selected)return <IngestJobDetail key={selected} bot={bot} id={selected} visibility={visibility} onBack={()=>setSelected(undefined)}/>;
 return <section aria-label="Ingest Jobs"><h3>Ingest Jobs</h3><label>Scope<select value={visibility} onChange={e=>{setAfter("");setVisibility(e.target.value);}}><option value="bot_private">Bot Private</option><option value="project_shared">Shared · owned sources</option></select></label>
 <label>Status<select value={status} onChange={e=>{setAfter("");setStatus(e.target.value);}}><option value="">All</option>{["pending","running","needs_review","failed","completed","cancelled"].map(s=><option key={s}>{s}</option>)}</select></label>
 <label>Source Type<select value={sourceType} onChange={e=>{setAfter("");setSourceType(e.target.value);}}><option value="">All</option><option value="session">Session</option><option value="document">Document</option></select></label>
 <label>Source Search<input type="search" value={q} maxLength={512} onChange={e=>{setAfter("");setQ(e.target.value);}}/></label><button onClick={()=>setRefresh(n=>n+1)}>Refresh jobs</button>
 {error&&<p role="alert">{error}</p>}<div style={{overflowX:"auto"}}><table><thead><tr>{["Source / Job ID","Bot","Status","Stage","Attempt","Duration","Error","Updated At"].map(h=><th key={h}>{h}</th>)}</tr></thead><tbody>{jobs.map(j=><tr key={j.id}><td><button onClick={()=>setSelected(j.id)}>{j.title}</button><br/><code>{j.id}</code> · {j.sourceType}{j.threadId&&<small> · Thread {j.threadId}</small>}</td><td>{bot}</td><td>{j.state}{j.embeddingStatus&&` · embedding ${j.embeddingStatus}`}</td><td>{j.currentStage??"Unknown"}</td><td>{j.attempt}</td><td>{j.updatedAt!==j.createdAt?`${Date.parse(j.updatedAt)-Date.parse(j.createdAt)} ms`:"Unknown"}</td><td>{j.error??"—"}</td><td>{j.updatedAt}</td></tr>)}</tbody></table></div>
 {!jobs.length&&!error&&<p>No ingest jobs.</p>}{after&&<button onClick={()=>setAfter("")}>First page</button>}{next&&<button onClick={()=>setAfter(next)}>Next page</button>}
 </section>;
}
