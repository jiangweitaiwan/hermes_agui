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
  if (Buffer.byteLength(JSON.stringify(value)) > 131072) throw new Error("Parser output budget");
  const parsed = normalizeParserOutput(ParserLLMOutputSchema.parse(value), source);
  requireAccepted(validateParsed(source,parsed));
  const refs = new Set(parsed.subjects.map(s => s.ref));
  if (refs.size !== parsed.subjects.length || new Set(parsed.narratives.map(n => n.ref)).size !== parsed.narratives.length) throw new Error("Duplicate refs");
  for (const item of [...parsed.subjects, ...parsed.narratives, ...parsed.stableAttributes]) evidence(source, { quote: item.quote, position: item.position });
  for (const s of parsed.subjects) if (s.parentRef && (!refs.has(s.parentRef) || s.parentRef === s.ref || s.grouping !== "component-of")) throw new Error("Invalid parent ref");
  for (const s of parsed.subjects) if (s.parentRef) {
    const parent = parsed.subjects.find(p => p.ref === s.parentRef)!;
    if (!s.quote.includes(parent.name)) throw new Error("Grouping requires parent evidence in source span");
  }
  for (const n of parsed.narratives) if (n.subjectRefs.some(r => !refs.has(r))) throw new Error("Unknown subject ref");
  if (parsed.stableAttributes.some(a => !refs.has(a.subjectRef))) throw new Error("Unknown attribute subject");
  return parsed;
}

/** Ambiguous repeated quotes cannot be located safely without more source context. */
export function resolveQuotePosition(source: string, quote: string): number {
  const position = source.indexOf(quote);
  if (!quote || position < 0) throw new ValidationError(result("v2-parser", [issue("v2-parser", "evidence", "SPAN_INVALID")]));
  if (source.indexOf(quote, position + 1) >= 0) throw new ValidationError(result("v2-parser", [issue("v2-parser", "evidence", "SEMANTIC_UNCERTAIN", "needs_review")]));
  return position;
}
export function normalizeParserOutput(raw: z.infer<typeof ParserLLMOutputSchema>, source: RawSource): Parsed {
  const locate = <T extends { quote: string }>(item: T) => ({ ...item, position: resolveQuotePosition(source.content, item.quote) });
  return ParsedSchema.parse({
    subjects: raw.subjects.map(s => locate({ ...s, aliases: s.aliases ?? [], grouping: s.parentRef ? "component-of" : "independent" })),
    narratives: raw.narratives.map(n => locate({ ...n, timeText: n.timeText ?? "" })),
    stableAttributes: raw.stableAttributes.map(locate),
  });
}
