import { validateSpan } from "../llm/validation/evidence";
import type { RawSource } from "./ingest-queue";

export type ResolvedQuote = { quote: string; position: number; match: "exact" | "normalized" };
type Unit = { text: string; start: number; end: number };
const punctuation: Record<string, string> = { "，": ",", "。": ".", "：": ":", "；": ";", "！": "!", "？": "?", "（": "(", "）": ")", "「": "\"", "」": "\"", "『": "'", "』": "'" };

/** Conservative presentation normalization with original UTF-16 spans. Code is never rewritten. */
function normalize(input: string): Unit[] {
  const units: Unit[] = [];
  for (const part of new Intl.Segmenter("und", { granularity: "grapheme" }).segment(input)) {
    const text = part.segment.normalize("NFC");
    const adjacentNumber = /[0-9０-９]/u.test(input[part.index - 1] ?? "") || /[0-9０-９]/u.test(input[part.index + part.segment.length] ?? "");
    units.push({ text: adjacentNumber ? text : punctuation[text] ?? text, start: part.index, end: part.index + part.segment.length });
  }
  // Only paired emphasis on a single line, with non-whitespace content and no nested delimiters.
  if (!input.includes("`")) {
    for (let i = 0; i < units.length; i++) {
      if (!["*", "_"].includes(units[i].text) || (i && /[\p{L}\p{N}_*]/u.test(units[i - 1].text))) continue;
      const marker = units[i].text;
      const width = units[i + 1]?.text === marker ? 2 : 1;
      const begin = i + width;
      if (!units[begin] || /\s/.test(units[begin].text)) continue;
      let end = begin;
      while (end < units.length && !/[\n\r*_]/.test(units[end].text)) end++;
      if (end === begin || /\s/.test(units[end - 1].text) || units[end]?.text !== marker) continue;
      if (width === 2 && units[end + 1]?.text !== marker) continue;
      if (units[end + width] && /[\p{L}\p{N}_*]/u.test(units[end + width].text)) continue;
      units[begin].start = units[i].start;
      units[end - 1].end = units[end + width - 1].end;
      units.splice(end, width); units.splice(i, width); i--;
    }
  }
  const out: Unit[] = [];
  for (const unit of units) {
    const text = /^\s+$/u.test(unit.text) ? " " : unit.text;
    if (text === " " && out.at(-1)?.text === " ") out[out.length - 1].end = unit.end;
    else out.push({ ...unit, text });
  }
  return out;
}

export function resolveQuote(source: RawSource, quote: string): ResolvedQuote | undefined {
  const valid = (value: string, position: number) => value.length <= 1000 && value.trim() === value && validateSpan(source, { quote: value, position }).verdict === "accepted";
  for (let at = source.content.indexOf(quote); quote && at >= 0; at = source.content.indexOf(quote, at + 1)) {
    if (valid(quote, at)) return { quote, position: at, match: "exact" };
  }
  // Session rendering is not a provenance boundary map. Only exact matches are safe there.
  if (source.provenance || !quote.trim() || quote.length > 1000 || /`|^ {4}|^\t|^\s*~~~|<\/?(?:pre|code)\b/im.test(source.content) || quote.includes("`")) return;
  const mapped = normalize(source.content), target = normalize(quote).map(u => u.text).join("");
  if (!target || target.trim() !== target) return;
  const text = mapped.map(u => u.text).join("");
  const offsets = new Map<number, number>();
  let offset = 0;
  mapped.forEach((unit, i) => { offsets.set(offset, i); offset += unit.text.length; });
  offsets.set(offset, mapped.length);
  const matches: ResolvedQuote[] = [];
  for (let at = text.indexOf(target); at >= 0; at = text.indexOf(target, at + 1)) {
    const first = offsets.get(at), after = offsets.get(at + target.length);
    if (first === undefined || after === undefined || after <= first) return;
    const position = mapped[first].start, slice = source.content.slice(position, mapped[after - 1].end);
    // Never join paragraphs, headings or separate list/message blocks.
    if (/\r?\n\s*\r?\n|\n\s*(?:#|[-*>]|\d+\.)/.test(slice)) return;
    if (!valid(slice, position) || normalize(slice).map(u => u.text).join("") !== target) return;
    matches.push({ quote: slice, position, match: "normalized" });
    if (matches.length > 1) return;
  }
  return matches.length === 1 ? matches[0] : undefined;
}
