import { ValidationError, result, issue, type IssueCode } from "../llm/validation/pipeline";
function invalid(code: IssueCode = "REF_INVALID"): never {
  throw new ValidationError(result("ingest-parser", [issue("ingest-parser", "domain", code)]));
}

/** Shared by provider validation and accepted checkpoint validation. */
export function validateParserRefs(raw: import("../llm/schema/v5-parser").V5ParserLLMOutput) {
  const unique = (refs: string[]) => { if (new Set(refs).size !== refs.length) invalid(); return new Set(refs); };
  const wikis = unique(raw.wikis.map(w => w.ref));
  const events = unique(raw.events.map(e => e.ref));
  unique(raw.narratives.map(n => n.ref));
  const narratives = new Map(raw.narratives.map(n => [n.ref, n]));
  for (const event of events) if (!raw.narratives.some(n => n.eventRef === event)) invalid();
  for (const w of raw.wikis) {
    const parents = new Set([w.ref]);
    let parent = w.parentRef;
    while (parent) {
      if (!wikis.has(parent) || parents.has(parent)) invalid();
      parents.add(parent); parent = raw.wikis.find(other => other.ref === parent)?.parentRef;
    }
    for (const state of w.states) {
      const n = narratives.get(state.narrativeRef);
      if (!n || !n.subjectRefs.includes(w.ref)) invalid();
      if (state.timeText && !state.quote.includes(state.timeText) && !n.quote.includes(state.timeText)) invalid("TEMPORAL_INVALID");
    }
  }
  const seen = new Set<string>();
  for (const n of raw.narratives) {
    if (!events.has(n.eventRef) || n.subjectRefs.some(r => !wikis.has(r))) invalid();
    if (n.anchorRef && (!seen.has(n.anchorRef) || n.anchorRef === n.ref)) invalid();
    if (n.timeText && !n.quote.includes(n.timeText)) invalid("TEMPORAL_INVALID");
    seen.add(n.ref);
  }
}
