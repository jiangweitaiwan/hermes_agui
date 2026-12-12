import { CANDIDATE_BYTES,GenerationError } from "../llm/generation";
import { stageCandidate } from "./stage-runtime";
import { validateParsed, validateSpan } from "../llm/validation/evidence";
import { ValidationError, result, issue, requireAccepted } from "../llm/validation/pipeline";
import { promptFor } from "../llm/prompts/registry";
import { z } from "zod";
import type { CompilerLLM } from "./compiler";
import type { RawSource } from "./ingest-queue";
import { digest } from "./wiki-store";
import { EvidenceSchema } from "./v2-types";
import { ParsedSchema, ParserLLMOutputSchema } from "../llm/schema/parser";
export type Parsed = z.infer<typeof ParsedSchema>;
export function evidence(source: RawSource, item: { quote: string; position: number }) {
  requireAccepted(validateSpan(source,item));
  let attribution: "document_reported" | "user_stated" | "assistant_unverified" = "document_reported";
  if (source.provenance) {
    const inUser = source.evidence?.user.includes(item.quote);
    const inAssistant = source.evidence?.assistants.some(text => text.includes(item.quote));
    attribution = inUser && !inAssistant ? "user_stated" : "assistant_unverified";
  }
  return EvidenceSchema.parse({ sourceId: source.id, sourceVersion: source.version, ...item, quoteHash: digest(item.quote), attribution });
}
export async function parseSource(llm: CompilerLLM, source: RawSource, signal: AbortSignal): Promise<Parsed> {
  const value = await llm.json("v2-parser", { schema: ParserLLMOutputSchema.description,
    rule: promptFor("v2-parser").rule, content: source.content }, signal);
  if (Buffer.byteLength(JSON.stringify(value)) > CANDIDATE_BYTES) throw new GenerationError("OUTPUT_SIZE_LIMIT_EXCEEDED");
  return validateParserCandidate(value,source);
}
export async function validateParserCandidate(value:unknown,source:RawSource,corrections:Record<string,number>={}):Promise<Parsed> {
  await stageCandidate(value);
  const normalized=parserCandidate(ParserLLMOutputSchema.parse(value),source,corrections);
  await stageCandidate(normalized.candidate);
  requireAccepted(normalized.validation);
  const parsed=ParsedSchema.parse(normalized.candidate);
  requireAccepted(validateParsed(source,parsed));
  const refs = new Set(parsed.subjects.map(s => s.ref));
  if (refs.size !== parsed.subjects.length || new Set(parsed.narratives.map(n => n.ref)).size !== parsed.narratives.length) throw new Error("Duplicate refs");
  for (const item of [...parsed.subjects, ...parsed.narratives, ...parsed.stableAttributes]) evidence(source, { quote: item.quote, position: item.position });
  for (const s of parsed.subjects) if (s.parentRef && (!refs.has(s.parentRef) || s.parentRef === s.ref || s.grouping !== "component-of")) throw new Error("Invalid parent ref");
  for (const n of parsed.narratives) if (n.subjectRefs.some(r => !refs.has(r))) throw new Error("Unknown subject ref");
  if (parsed.stableAttributes.some(a => !refs.has(a.subjectRef))) throw new Error("Unknown attribute subject");
  return parsed;
}

/** Select the first exact span with valid UTF-16 boundaries. */
export function resolveQuotePosition(source: string, quote: string): number {
  if (quote) for (let at=source.indexOf(quote);at>=0;at=source.indexOf(quote,at+1)) {
    if(validateSpan({content:source} as RawSource,{quote,position:at}).verdict==="accepted")return at;
  }
  throw new ValidationError(result("v2-parser",[issue("v2-parser","evidence","SPAN_INVALID")]));
}
function parserCandidate(raw: z.infer<typeof ParserLLMOutputSchema>, source: RawSource, corrections:Record<string,number>={}) {
  const issues:import("../llm/validation/pipeline").Issue[]=[];
  const locate = <T extends {quote:string}>(item:T,path:string) => {
    const selected=corrections[path];
    if(selected!==undefined){requireAccepted(validateSpan(source,{quote:item.quote,position:selected}));return {...item,position:selected};}
    try{return {...item,position:resolveQuotePosition(source.content,item.quote)};}
    catch(error){if(!(error instanceof ValidationError))throw error;issues.push({...issue("v2-parser","evidence","SPAN_INVALID"),path});return {...item,position:-1};}
  };
  const candidate={
    subjects:raw.subjects.map((s,i)=>locate({...s,aliases:s.aliases??[],grouping:s.parentRef?"component-of":"independent"},`subjects[${i}].evidence`)),
    narratives:raw.narratives.map((n,i)=>locate({...n,timeText:n.timeText??""},`narratives[${i}].evidence`)),
    stableAttributes:raw.stableAttributes.map((a,i)=>locate(a,`stableAttributes[${i}].evidence`)),
  };
  return {candidate,validation:result("v2-parser",issues,["evidence"])};
}

export function normalizeParserOutput(raw:z.infer<typeof ParserLLMOutputSchema>,source:RawSource,corrections:Record<string,number>={}):Parsed {
 const normalized=parserCandidate(raw,source,corrections);requireAccepted(normalized.validation);return ParsedSchema.parse(normalized.candidate);
}
