import { CANDIDATE_BYTES, GenerationError } from "../llm/generation";
import { stageCandidate } from "./stage-runtime";
import { validateSpan } from "../llm/validation/evidence";
import { ValidationError, result, issue, requireAccepted, type Issue } from "../llm/validation/pipeline";
import { promptFor } from "../llm/prompts/registry";
import type { CompilerLLM } from "./compiler";
import type { RawSource } from "./ingest-queue";
import { evidence, resolveQuotePosition } from "./parser";
import { V5ParsedSchema, V5ParserLLMOutputSchema, type V5Parsed } from "../llm/schema/v5-parser";

export async function parseV5Source(llm: CompilerLLM, source: RawSource, signal: AbortSignal): Promise<V5Parsed> {
  const value = await llm.json("v5-parser", {
    schema: V5ParserLLMOutputSchema.description,
    rule: promptFor("v5-parser").rule,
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
  const issues: Issue[] = [];
  const locate = <T extends { quote: string }>(item: T, path: string): T & { position: number } => {
    const selected = corrections[path];
    if (selected !== undefined) {
      requireAccepted(validateSpan(source, { quote: item.quote, position: selected }));
      return { ...item, position: selected };
    }
    try {
      return { ...item, position: resolveQuotePosition(source.content, item.quote) };
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      issues.push({ ...issue("v5-parser", "evidence", "SPAN_INVALID"), path });
      return { ...item, position: -1 };
    }
  };

  const candidate = {
    wikis: raw.wikis.map((w, i) => locate({
      ...w,
      aliases: w.aliases ?? [],
      attributes: w.attributes.map((a, j) => locate(a, `wikis[${i}].attributes[${j}].evidence`)),
      states: w.states.map((s, j) => locate({ ...s, timeText: s.timeText ?? "" }, `wikis[${i}].states[${j}].evidence`)),
    }, `wikis[${i}].evidence`)),
    narratives: raw.narratives.map((n, i) => locate({ ...n, timeText: n.timeText ?? "" }, `narratives[${i}].evidence`)),
  };

  await stageCandidate(candidate);
  requireAccepted(result("v5-parser", issues, ["evidence"]));
  const parsed = V5ParsedSchema.parse(candidate);

  // Ref uniqueness and referential integrity
  const wikiRefs = new Set<string>();
  for (const w of parsed.wikis) {
    if (wikiRefs.has(w.ref)) throw new Error(`Duplicate wiki ref: ${w.ref}`);
    wikiRefs.add(w.ref);
  }
  const narrativeRefs = new Set<string>();
  for (const n of parsed.narratives) {
    if (narrativeRefs.has(n.ref)) throw new Error(`Duplicate narrative ref: ${n.ref}`);
    narrativeRefs.add(n.ref);
  }

  // Validate quotes & parent/narrative refs
  for (const w of parsed.wikis) {
    evidence(source, { quote: w.quote, position: w.position });
    if (w.parentRef && (!wikiRefs.has(w.parentRef) || w.parentRef === w.ref)) {
      throw new Error(`Invalid parentRef on wiki ${w.ref}`);
    }
    for (const a of w.attributes) evidence(source, { quote: a.quote, position: a.position });
    for (const s of w.states) {
      evidence(source, { quote: s.quote, position: s.position });
      if (s.narrativeRef && !narrativeRefs.has(s.narrativeRef)) {
        throw new Error(`Unknown state narrativeRef: ${s.narrativeRef}`);
      }
    }
  }
  const seenNarratives = new Set<string>();
  for (const n of parsed.narratives) {
    evidence(source, { quote: n.quote, position: n.position });
    if (n.subjectRefs.some(r => !wikiRefs.has(r))) {
      throw new Error(`Unknown narrative subjectRef in ${n.ref}`);
    }
    if (n.anchorRef && (!seenNarratives.has(n.anchorRef) || n.anchorRef === n.ref)) {
      throw new Error(`Invalid temporal anchorRef in ${n.ref}`);
    }
    seenNarratives.add(n.ref);
  }

  return parsed;
}
