import type { V6ParserOutput } from "../../server/llm/schema/v6-parser";
/** Explicit synthetic V6 provider response; no production conversion or second model. */
export function deployment(data?:{messages?:Array<{messageId:string;role:string;content:string}>;content?:string}):V6ParserOutput {
 const lines=["Alice 是 FeatureHub 的主要維護者。","2026-12-22 Alice 將 FeatureHub 部署至 **v2.1**。"];
 const quote=(ref:string,text:string)=>{
  const m=data?.messages?.find(m=>m.content.includes(text));
  return {ref,quote:text,...(m?{messageId:m.messageId}:{})};
 };
 return {evidence:[quote("q1",lines[0]),quote("q2",lines[1])],
  events:[{ref:"e1",title:"FeatureHub v2.1 部署",summary:"2026-12-22，Alice 將 FeatureHub 部署至 v2.1。",subjectRefs:["s1","s2"],timeText:"2026-12-22",evidenceRefs:["q2"],facts:[{ref:"f1",fromRef:"s1",toRef:"s2",relation:"deployed",relationType:"action",text:"Alice 將 FeatureHub 部署至 v2.1。",certainty:"reported",evidenceRefs:["q2"]}]}],
  wikis:[{ref:"s1",name:"Alice",type:"person",aliases:[],evidenceRefs:["q1"],attributes:[{kind:"role",text:"FeatureHub 的主要維護者",evidenceRefs:["q1"]}],states:[]},{ref:"s2",name:"FeatureHub",type:"system",aliases:[],evidenceRefs:["q2"],attributes:[],states:[{property:"deployed_version",value:"v2.1",eventRef:"e1",timeText:"2026-12-22",certainty:"reported",evidenceRefs:["q2"]}]}]};
}
export const deploymentText="Alice 是 FeatureHub 的主要維護者。\n2026-12-22 Alice 將 FeatureHub 部署至 **v2.1**。";
