import { validateParserRefs } from "../../graph/parser-refs";
import type { RawSource } from "../../graph/ingest-queue";
import type { V5Parsed } from "../schema/v5-parser";
import { issue, result, type Issue } from "./pipeline";
/** JavaScript offsets are UTF-16 code units, including astral characters. */
export function validateSpan(source: RawSource, item: { quote: string; position: number }, stage = "ingest-parser") {
  const valid = Number.isSafeInteger(item.position) && item.position >= 0 && item.quote.length > 0 && utf16Boundary(source.content, item.position) && utf16Boundary(source.content, item.position + item.quote.length) && source.content.slice(item.position, item.position + item.quote.length) === item.quote;
  return result(stage, valid ? [] : [issue(stage, "evidence", "SPAN_INVALID")]);
}
export function validateParsed(source: RawSource, parsed: V5Parsed) {
  const stage = "ingest-parser", issues: Issue[] = [];
  try { validateParserRefs(parsed); } catch { issues.push(issue(stage, "domain", "REF_INVALID")); }
  const refs = new Set(parsed.wikis.map(w => w.ref));
  const narrativeRefs = new Set(parsed.narratives.map(n => n.ref));
  if (refs.size !== parsed.wikis.length || narrativeRefs.size !== parsed.narratives.length) issues.push(issue(stage, "domain", "REF_INVALID"));
  for (const w of parsed.wikis) {
    issues.push(...validateSpan(source, w, stage).issues);
    if (w.parentRef && (!refs.has(w.parentRef) || w.parentRef === w.ref)) issues.push(issue(stage, "domain", "REF_INVALID"));
    for (const a of w.attributes) issues.push(...validateSpan(source, a, stage).issues);
    for (const s of w.states) {
      issues.push(...validateSpan(source, s, stage).issues);
      if (s.narrativeRef && !narrativeRefs.has(s.narrativeRef)) issues.push(issue(stage, "domain", "REF_INVALID"));
    }
  }
  for (const n of parsed.narratives) {
    issues.push(...validateSpan(source, n, stage).issues);
    if (n.subjectRefs.some(r => !refs.has(r))) issues.push(issue(stage, "domain", "REF_INVALID"));
    if (n.timeText && !n.quote.includes(n.timeText)) issues.push(issue(stage, "domain", "TEMPORAL_INVALID"));
    if (n.anchorRef === n.ref || (n.anchorRef && !narrativeRefs.has(n.anchorRef))) issues.push(issue(stage, "domain", "TEMPORAL_INVALID"));
  }
  return result(stage, issues, ["evidence", "domain"]);
}

function utf16Boundary(text: string, position: number): boolean {
  const before = text.charCodeAt(position - 1), after = text.charCodeAt(position);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}
