import {resolveDraftTimes} from "./ingest-times";
import { validateSessionMessages } from "./session-messages";
import { validateParserRefs } from "./parser-refs";
import { resolveQuote } from "./quote-resolver";
import { CANDIDATE_BYTES, GenerationError } from "../llm/generation";
import { stageCandidate, stageDiagnostics } from "./stage-runtime";
import { validateSpan } from "../llm/validation/evidence";
import { ValidationError, result, issue, requireAccepted, type Issue, type QuoteDiagnostic } from "../llm/validation/pipeline";
import { promptFor } from "../llm/prompts/registry";
import type { CompilerLLM } from "./compiler";
import type { RawSource } from "./ingest-queue";
import { digest } from "./wiki-store";
import { EvidenceSchema } from "./graph-types";
import { V6ParsedSchema, V6ParserOutputSchema, type V6Parsed } from "../llm/schema/v6-parser";

export function evidence(source: RawSource, item: { quote: string; position: number; messageId?: string }) {
  if (item.quote.trim() !== item.quote || item.quote.length > 1000) throw new ValidationError(result("ingest-parser", [issue("ingest-parser", "evidence", "SPAN_INVALID")]));
  requireAccepted(validateSpan(source, item));
  let messageId: string | undefined;
  let attribution: "document_reported" | "user_stated" | "assistant_unverified" = "document_reported";
  if (source.provenance) {
    if (source.evidence?.messages) {
      const message = validateSessionMessages(source.content, source.evidence.messages).find(m =>
        item.position >= m.start && item.position + item.quote.length <= m.end &&
        (item.messageId === undefined || item.messageId === m.messageId));
      if (!message) throw new ValidationError(result("ingest-parser", [issue("ingest-parser", "evidence", "SPAN_INVALID")]));
      messageId = message.messageId;
      attribution = message.role === "user" ? "user_stated" : "assistant_unverified";
    } else {
      // Historical sources without a trustworthy boundary map cannot prove a user role.
      attribution = "assistant_unverified";
    }
  }
  return EvidenceSchema.parse({ ...(messageId ? { messageId } : {}), sourceId: source.id, sourceVersion: source.version, quote: item.quote, position: item.position, quoteHash: digest(item.quote), attribution });
}

export async function parseSource(llm: CompilerLLM, source: RawSource, signal: AbortSignal): Promise<V6Parsed> {
  const value = await llm.json("ingest-parser", {
    schema: V6ParserOutputSchema.description, rule: promptFor("ingest-parser").rule,
    ...(source.evidence?.messages ? { messages: validateSessionMessages(source.content, source.evidence.messages).map(({start:_,end:__,...m})=>m) } : {content:source.content}),
    referenceTime: source.referenceTime,
  }, signal);
  return validateParserCandidate(value, source);
}
export async function validateParserCandidate(value: unknown, source: RawSource, corrections: Record<string, number> = {}): Promise<V6Parsed> {
  await stageCandidate(value);
  if(Buffer.byteLength(JSON.stringify(value))>CANDIDATE_BYTES)throw new GenerationError("OUTPUT_SIZE_LIMIT_EXCEEDED");
  const raw = V6ParserOutputSchema.parse(value);
  validateParserRefs(raw);
  resolveDraftTimes(raw,source);
  const diagnostics: QuoteDiagnostic[] = [];
  const resolved = new Map<string, V6Parsed["evidence"][number]>();
  for(const [i,e] of raw.evidence.entries()){
    const path=`evidence[${i}]`, selected=corrections[path];
    const session=Boolean(source.provenance), mapped=Boolean(source.evidence?.messages);
    const validId = session ? !mapped || e.messageId!==undefined : e.messageId===undefined;
    const found = validId ? selected===undefined ? resolveQuote(source,e.quote,e.messageId)
      : validateSpan(source,{...e,position:selected}).verdict==="accepted" ? {quote:e.quote,position:selected,match:"exact" as const} : undefined : undefined;
    if(found)resolved.set(e.ref,{...e,quote:found.quote,position:found.position});
    diagnostics.push({category:"evidence",code:found?"QUOTE_RESOLVED":"QUOTE_EXCLUDED",path,disposition:found?.match??"excluded",reason:found?"Verified original message/source span":"No unique authorized original span"});
  }
  const issues: Issue[]=[];
  const required=(refs:string[],path:string)=>{if(refs.some(r=>!resolved.has(r)))issues.push({...issue("ingest-parser","evidence","SPAN_INVALID"),path});};
  for(const [i,e] of raw.events.entries()){required(e.evidenceRefs,`events[${i}]`);for(const f of e.facts)required(f.evidenceRefs,`events[${i}].facts`);}
  const claim=<T extends {evidenceRefs:string[]}>(item:T,path:string,category:"attribute"|"state"):T[]=>{
    const refs=item.evidenceRefs.filter(r=>resolved.has(r));
    if(!refs.length)diagnostics.push({category,code:"QUOTE_EXCLUDED",path,disposition:"excluded",reason:"Claim has no valid evidence"});
    return refs.length?[{...item,evidenceRefs:refs}]:[];
  };
  const wikis=raw.wikis.map((w,i)=>{required(w.evidenceRefs,`wikis[${i}]`);return {...w,attributes:w.attributes.flatMap((a,j)=>claim(a,`wikis[${i}].attributes[${j}]`,"attribute")),states:w.states.flatMap((s,j)=>claim(s,`wikis[${i}].states[${j}]`,"state"))};});
  await stageDiagnostics(diagnostics);requireAccepted(result("ingest-parser",issues,["evidence","domain"]));
  const parsed=V6ParsedSchema.parse({...raw,wikis,evidence:[...resolved.values()]});
  for(const e of parsed.evidence)evidence(source,e);
  await stageCandidate(parsed);return parsed;
}
