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
import { V5ParsedSchema, V5ParserLLMOutputSchema, type V5Parsed } from "../llm/schema/v5-parser";

export function evidence(source: RawSource, item: { quote: string; position: number }) {
  if (item.quote.trim() !== item.quote || item.quote.length > 1000) throw new ValidationError(result("ingest-parser", [issue("ingest-parser", "evidence", "SPAN_INVALID")]));
  requireAccepted(validateSpan(source, item));
  let attribution: "document_reported" | "user_stated" | "assistant_unverified" = "document_reported";
  if (source.provenance) {
    const inUser = source.evidence?.user.includes(item.quote);
    const inAssistant = source.evidence?.assistants.some(text => text.includes(item.quote));
    attribution = inUser && !inAssistant ? "user_stated" : "assistant_unverified";
  }
  return EvidenceSchema.parse({ sourceId: source.id, sourceVersion: source.version, quote: item.quote, position: item.position, quoteHash: digest(item.quote), attribution });
}

export async function parseV5Source(llm: CompilerLLM, source: RawSource, signal: AbortSignal): Promise<V5Parsed> {
  const value = await llm.json("ingest-parser", {
    schema: V5ParserLLMOutputSchema.description,
    rule: promptFor("ingest-parser").rule,
    content: source.content,
  }, signal);
  if (Buffer.byteLength(JSON.stringify(value)) > CANDIDATE_BYTES) {
    throw new GenerationError("OUTPUT_SIZE_LIMIT_EXCEEDED");
  }
  return validateV5ParserCandidate(value, source);
}

export async function validateV5ParserCandidate(
  value: unknown,
  source: RawSource,
  corrections: Record<string, number> = {},
): Promise<V5Parsed> {
  await stageCandidate(value);
  const raw = V5ParserLLMOutputSchema.parse(value);
  // Validate the unfiltered contract first: missing evidence may never hide a bad ref/time.
  validateParserRefs(raw);
  const issues: Issue[] = [];
  const diagnostics: QuoteDiagnostic[] = [];
  const locate = <T extends { quote: string }>(item: T, path: string, optional = false): (T & { position: number }) | undefined => {
    const category = path.includes(".attributes[") ? "attribute" : path.includes(".states[") ? "state" : path.startsWith("narratives[") ? "narrative" : "wiki";
    const selected = corrections[path];
    const resolved = selected === undefined ? resolveQuote(source, item.quote) : { quote: item.quote, position: selected, match: "exact" as const };
    if (resolved && selected !== undefined) requireAccepted(validateSpan(source, resolved));
    if (resolved) {
      diagnostics.push({ category, code: "QUOTE_RESOLVED", path, disposition: resolved.match, reason: resolved.match === "exact" ? "Original source span" : "Unique conservative normalized source span" });
      return { ...item, quote: resolved.quote, position: resolved.position };
    }
    diagnostics.push({ category, code: "QUOTE_EXCLUDED", path, disposition: "excluded", reason: "No unambiguous valid source span" });
    if (!optional) issues.push({ ...issue("ingest-parser", "evidence", "SPAN_INVALID"), path });
    return undefined;
  };
  const candidate = {
    events: raw.events,
    wikis: raw.wikis.map((w, i) => {
      const attributes = w.attributes.flatMap((a, j) => { const item = locate(a, `wikis[${i}].attributes[${j}].evidence`, true); return item ? [item] : []; });
      const states = w.states.flatMap((s, j) => { const item = locate({ ...s, timeText: s.timeText ?? "" }, `wikis[${i}].states[${j}].evidence`, true); return item ? [item] : []; });
      return locate({ ...w, aliases: w.aliases ?? [], attributes, states }, `wikis[${i}].evidence`);
    }),
    narratives: raw.narratives.map((n, i) => locate({ ...n, timeText: n.timeText ?? "" }, `narratives[${i}].evidence`)),
  };
  await stageDiagnostics(diagnostics);
  requireAccepted(result("ingest-parser", issues, ["evidence", "domain"]));
  const parsed = V5ParsedSchema.parse(candidate);
  await stageCandidate(parsed);
  for (const w of parsed.wikis) {
    evidence(source, w);
    for (const a of w.attributes) evidence(source, a);
    for (const s of w.states) evidence(source, s);
  }
  for (const n of parsed.narratives) evidence(source, n);
  return parsed;
}
