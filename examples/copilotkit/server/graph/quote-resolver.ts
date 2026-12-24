import { validateSessionMessages } from "./session-messages";
import { validateSpan } from "../llm/validation/evidence";
import type { RawSource } from "./ingest-queue";

export type ResolvedQuote = { quote: string; position: number; match: "exact" | "normalized"; messageId?: string };
type Unit = { text: string; start: number; end: number };
const punctuation: Record<string, string> = { "，": ",", "。": ".", "：": ":", "；": ";", "！": "!", "？": "?", "（": "(", "）": ")", "「": "\"", "」": "\"", "『": "'", "』": "'" };

/** Conservative presentation normalization with original UTF-16 spans. Code is never rewritten. */
function normalize(input: string): Unit[] {
  const units: Unit[] = [];
  for (const part of new Intl.Segmenter("und", { granularity: "grapheme" }).segment(input)) {
    const text = part.segment.normalize("NFC");
    const insideNumber = /[0-9０-９]/u.test(input[part.index - 1] ?? "") && /[0-9０-９]/u.test(input[part.index + part.segment.length] ?? "");
    units.push({ text: insideNumber ? text : punctuation[text] ?? text, start: part.index, end: part.index + part.segment.length });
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

/** A session message ID scopes matching before normalization, never afterwards. */
export function resolveQuote(source: RawSource, quote: string, messageId?: string): ResolvedQuote | undefined {
  if (source.evidence?.messages) {
    let messages;
    try { messages = validateSessionMessages(source.content, source.evidence.messages); } catch { return; }
    if (messageId !== undefined) {
      const message = messages.find(m => m.messageId === messageId);
      if (!message) return;
      const found = resolveText(message.content, quote, true, true);
      if (!found) return;
      return { ...found, position: message.start + found.position, messageId };
    }
    // Legacy callers may only use a unique exact span, wholly inside a message.
    const matches: ResolvedQuote[] = [];
    for (const message of messages) {
      for (let at = message.content.indexOf(quote); quote && at >= 0; at = message.content.indexOf(quote, at + 1)) {
        const found = { quote, position: message.start + at, match: "exact" as const, messageId: message.messageId };
        if (quote.length <= 1000 && quote.trim() === quote && validateSpan(source, found).verdict === "accepted") matches.push(found);
        if (matches.length > 1) return;
      }
    }
    return matches.length === 1 ? matches[0] : undefined;
  }
  if (messageId !== undefined) return;
  return resolveText(source.content, quote, !source.provenance, Boolean(source.provenance));
}

function resolveText(content: string, quote: string, allowNormalized: boolean, rejectAmbiguous = false): ResolvedQuote | undefined {
  const source = { content } as RawSource;
  const valid = (value: string, position: number) => value.length <= 1000 && value.trim() === value && validateSpan(source, { quote: value, position }).verdict === "accepted";
  const exact: ResolvedQuote[] = [];
  for (let at = source.content.indexOf(quote); quote && at >= 0; at = source.content.indexOf(quote, at + 1)) {
    if (valid(quote, at)) {
      if (!rejectAmbiguous) return { quote, position: at, match: "exact" };
      exact.push({ quote, position: at, match: "exact" });
    }
    if (exact.length > 1) return;
  }
  if (exact.length === 1) return exact[0];
  if (!allowNormalized || !quote.trim() || quote.length > 1000 || /`|^ {4}|^\t|^\s*~~~|<\/?(?:pre|code)\b/im.test(source.content) || quote.includes("`")) return;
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
