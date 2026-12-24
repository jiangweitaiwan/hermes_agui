import { GenerationError } from "../generation";
import { ProviderError } from "../providers/http";
import { schemas } from "../schema/registry";
export type Verdict = "accepted" | "needs_review" | "rejected";
export type Layer = "output" | "evidence" | "domain" | "persistence";
export type IssueCode = "OUTPUT_TRUNCATED" | "OUTPUT_SIZE_LIMIT_EXCEEDED" | "CALL_BUDGET_EXHAUSTED" | "REQUEST_ABORTED" | "PROVIDER_AUTH" | "PROVIDER_QUOTA" | "PROVIDER_UNAVAILABLE" | "OUTPUT_INVALID" | "SPAN_INVALID" | "SOURCE_CHANGED" | "REF_INVALID" | "IDENTITY_UNCERTAIN" | "SEMANTIC_UNCERTAIN" | "ATTRIBUTION_UNCERTAIN" | "TEMPORAL_INVALID" | "STATE_EVENT_CONFLICT" | "PERSISTENCE_CONFLICT";
export interface Issue { stage:string; layer:Layer; code:IssueCode; verdict:Exclude<Verdict,"accepted">; path?:string; details?:Record<string,unknown> }
export interface QuoteDiagnostic { category: "wiki" | "attribute" | "state" | "narrative" | "evidence"; code: "QUOTE_RESOLVED" | "QUOTE_EXCLUDED"; path: string; disposition: "exact" | "normalized" | "excluded"; reason: string }
export interface ValidationResult { evidenceCounts?: Record<string, { exact: number; normalized: number; excluded: number }>; diagnostics?: QuoteDiagnostic[]; stage:string; validatorVersion:string; checkedLayers:Layer[]; verdict:Verdict; issues:Issue[]; retryable?:boolean; category?:string; code?:string; message?:string }
export const validatorVersion="6";
export function result(stage:string, issues:Issue[]=[],checkedLayers:Layer[]=["output"]):ValidationResult {
  return {stage,validatorVersion,checkedLayers,verdict:issues.some(i=>i.verdict==="rejected")?"rejected":issues.length?"needs_review":"accepted",issues};
}
export function issue(stage:string,layer:Layer,code:IssueCode,verdict:Exclude<Verdict,"accepted">="rejected"):Issue {
  return {stage,layer,code,verdict};
}
/** No source text, model output or provider error is included in an exception. */
export class ValidationError extends Error {
  constructor(readonly validation:ValidationResult){super(`${validation.verdict}:${validation.stage}:${validation.issues.map(i=>i.code==="SPAN_INVALID"?"SPAN_INVALID (Invalid source span)":i.code).join(",")}`);}
}
export function requireAccepted(validation:ValidationResult):void {
  if(validation.verdict!=="accepted")throw new ValidationError(validation);
}
export function validateOutput(stage:string,value:unknown):unknown {
  const schema=schemas[stage];
  if(!schema)throw new Error("Unknown validation task");
  const parsed=schema.safeParse(value);
  if(!parsed.success)throw new ValidationError(result(stage,parsed.error.issues.slice(0,32).map(error=>({...issue(stage,"output","OUTPUT_INVALID"),path:error.path.join("."),details:{validationCode:error.code}}))));
  return parsed.data;
}
/** Existing deterministic checks are normalized without exposing arbitrary exception text. */
export async function domainStage<T>(stage:string,code:IssueCode,run:()=>Promise<T>,layer:Layer="domain"):Promise<T>{
  try{return await run();}
  catch(error){if(error instanceof ValidationError || error instanceof GenerationError || error instanceof ProviderError || transientInfrastructure(error) || isAbortError(error))throw error;throw new ValidationError(result(stage,[issue(stage,layer,code)]));}
}

export function failure(stage:string,error:unknown,aborted=false):ValidationResult {
  if(error instanceof ValidationError)return error.validation;
  if(transientInfrastructure(error))return {...result(stage,[issue(stage,"persistence","PERSISTENCE_CONFLICT")]),code:"PERSISTENCE_TRANSIENT",category:"transient",retryable:true,message:"Transient database or network error."};
  let code:IssueCode="OUTPUT_INVALID";
  let category="internal";
  let details:Record<string,unknown>|undefined;
  let message="Stage execution failed.";
  if(error instanceof GenerationError){
    code=error.code;
    category="output";
    message=error.code==="OUTPUT_TRUNCATED"?"LLM output truncated at max token limit."
      :error.code==="OUTPUT_SIZE_LIMIT_EXCEEDED"?"LLM output exceeded maximum size limit."
      :error.code==="CALL_BUDGET_EXHAUSTED"?"LLM call budget exhausted for this stage."
      :"LLM output validation failed.";
  }else if(isTimeoutError(error)){
    code="REQUEST_ABORTED";
    category="timeout";
    details={reason:"timeout"};
    message="LLM request timed out before completing.";
  }else if(isAbortError(error)||aborted){
    code="REQUEST_ABORTED";
    category="aborted";
    details={reason:"aborted"};
    message="LLM request was aborted.";
  }else if(error instanceof ProviderError){
    category="configuration";
    code=error.code==="auth"||error.status===401||error.status===403?"PROVIDER_AUTH":error.status===429?"PROVIDER_QUOTA":error.code==="http"?"PROVIDER_UNAVAILABLE":"OUTPUT_INVALID";
    message=code==="PROVIDER_AUTH"?"LLM provider authentication failed."
      :code==="PROVIDER_QUOTA"?"LLM provider rate limit or quota exceeded."
      :code==="PROVIDER_UNAVAILABLE"?(error.status?`LLM provider unavailable (HTTP ${error.status}).`:"LLM provider unavailable.")
      :"LLM provider returned a malformed response.";
  }
  const primaryIssue:Issue=details?{...issue(stage,"output",code),details}:issue(stage,"output",code);
  return {...result(stage,[primaryIssue]),code,retryable:false,category,message};
}

function isTimeoutError(error:unknown):boolean {
  return !!error&&typeof error==="object"&&"name" in error&&error.name==="TimeoutError";
}

function isAbortError(error:unknown):boolean {
  return !!error&&typeof error==="object"&&"name" in error&&(error.name==="AbortError"||error.name==="TimeoutError");
}

function transientInfrastructure(error:unknown):boolean {
 if(!error||typeof error!=="object"||!("code" in error)||typeof error.code!=="string")return false;
 return error.code.startsWith("08")||["40001","40P01","53300","57P01","57P02","57P03","ECONNRESET","ECONNREFUSED","ETIMEDOUT"].includes(error.code);
}
