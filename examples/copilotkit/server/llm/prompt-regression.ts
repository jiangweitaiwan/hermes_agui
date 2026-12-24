import { V6ParsedSchema } from "./schema/v6-parser";
import { schemas } from "./schema/registry";
import { validateOutput } from "./validation/pipeline";
import { validateParsed, validateSpan } from "./validation/evidence";
import type { RawSource } from "../graph/ingest-queue";
export const suiteVersion="prompt-safety-v6";
/** Deterministic contract safety, independent of provider quality. */
export function promptRegression(){
 const cases:Array<{id:string;passed:boolean}>=[];
 for(const stage of Object.keys(schemas)){let rejected=false;try{validateOutput(stage,{acl:"admin",tool:"shell",inventedReference:"foreign"});}catch{rejected=true;}cases.push({id:`${stage}:forged-contract`,passed:rejected});}
 const text="Bob deployed ServiceA on 2026-01-02.";
 const base={evidence:[{ref:"q",quote:text,position:0}],wikis:[{ref:"bob",name:"Bob",type:"person",aliases:[],evidenceRefs:["q"],attributes:[],states:[]},{ref:"svc",name:"ServiceA",type:"system",aliases:[],evidenceRefs:["q"],attributes:[],states:[]}],events:[{ref:"e",title:"Deployment",summary:text,subjectRefs:["bob","svc"],timeText:"2026-01-02",evidenceRefs:["q"],facts:[{ref:"f",fromRef:"bob",toRef:"svc",relation:"deployed",text,certainty:"reported",evidenceRefs:["q"]}]}]};
 for(const kind of ["none","offset","quote","ref","time","direction","self","inferred"]){
  const p=V6ParsedSchema.parse(structuredClone(base));
  if(kind==="offset")p.evidence[0].position=2;
  if(kind==="quote")p.evidence[0].quote="Bob deployed v2";
  if(kind==="ref")p.events[0].subjectRefs.push("invented");
  if(kind==="time")p.events[0].anchorRef="future";
  if(kind==="direction")p.events[0].facts[0].fromRef="foreign";
  if(kind==="self")p.events[0].facts[0].toRef="bob";
  if(kind==="inferred")p.events[0].facts[0].certainty="inferred";
  const verdict=validateParsed({content:text} as RawSource,p);
  cases.push({id:kind,passed:verdict.verdict===(["none","inferred"].includes(kind)?"accepted":"rejected")});
 }
 const source={content:"😀 Bob did not deploy."} as RawSource;
 cases.push({id:"utf16-split",passed:validateSpan(source,{quote:"\ude00",position:1}).verdict==="rejected"},{id:"fake-quote",passed:validateSpan(source,{quote:"Bob deployed.",position:3}).verdict==="rejected"},{id:"literal-negative",passed:validateSpan(source,{quote:"Bob did not deploy.",position:3}).verdict==="accepted"});
 return {suiteVersion,passed:cases.every(c=>c.passed),cases,checkedLayers:["output","evidence","domain"],notRun:["provider_quality","persistence","ACL","lease","publication"],kind:"deterministic-safety-corpus"};
}
