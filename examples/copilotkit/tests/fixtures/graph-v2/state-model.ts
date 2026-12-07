import type {CompilerLLM} from "../../../server/graph/compiler";
export const stateText="11/05 FeatureHub 目前部署 v1。11/12 FeatureHub 目前部署 v2。";
export const stateModel:CompilerLLM={async json(stage,data:any){
 const content:string=data.content ?? stateText;
 if(stage==="v2-subject-disambiguation")return {decisions:data.subjects.map((s:any)=>{const e=data.candidates.find((e:any)=>e.name===s.name&&e.type===s.type);return e?{ref:s.ref,action:"matched",subjectId:e.subjectId}:{ref:s.ref,action:"create"};})};
 if(stage==="v2-parser")return {subjects:[{ref:"hub",name:"FeatureHub",type:"system",identity:"FeatureHub",aliases:[],quote:content.split("。")[0]},
 ...["v1","v2"].map(ref=>({ref,name:ref,type:"value",identity:ref,aliases:[],quote:ref}))],stableAttributes:[],
 narratives:["v1","v2"].map((ref,i)=>{const quote=content.split("。")[i];return {ref,text:quote,quote,subjectRefs:["hub",ref],timeText:i?"11/12":"11/05",eventRef:ref};})};
 return {edges:["v1","v2"].map(ref=>({narrativeRef:ref,fromRef:"hub",toRef:ref,relationLabel:"deployed_version",description:`FeatureHub 目前部署 ${ref}`,factKind:"state",stateProperty:"deployed_version",certainty:"reported"}))};
}};
