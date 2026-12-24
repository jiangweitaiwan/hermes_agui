import { validateSessionMessages } from "../../graph/session-messages";
import { validateParserRefs } from "../../graph/parser-refs";
import type { RawSource } from "../../graph/ingest-queue";
import { issue, result, type Issue } from "./pipeline";
/** JavaScript offsets are UTF-16 code units, including astral characters. */
export function validateSpan(source: RawSource, item: { quote: string; position: number; messageId?: string }, stage = "ingest-parser") {
  let messageValid = item.messageId === undefined;
  if (source.evidence?.messages) {
    try {
      messageValid = validateSessionMessages(source.content, source.evidence.messages).some(message =>
        (item.messageId === undefined || item.messageId === message.messageId) &&
        item.position >= message.start && item.position + item.quote.length <= message.end);
    } catch { messageValid = false; }
  }
  const valid = messageValid && Number.isSafeInteger(item.position) && item.position >= 0 && item.quote.length > 0 && utf16Boundary(source.content, item.position) && utf16Boundary(source.content, item.position + item.quote.length) && source.content.slice(item.position, item.position + item.quote.length) === item.quote;
  return result(stage, valid ? [] : [issue(stage, "evidence", "SPAN_INVALID")]);
}
export function validateParsed(source: RawSource, parsed: import("../schema/v6-parser").V6Parsed) {
  const issues: Issue[]=[];
  try{validateParserRefs(parsed);}catch{issues.push(issue("ingest-parser","domain","REF_INVALID"));}
  for(const e of parsed.evidence)issues.push(...validateSpan(source,e).issues);
  return result("ingest-parser",issues,["evidence","domain"]);
}

function utf16Boundary(text: string, position: number): boolean {
  const before = text.charCodeAt(position - 1), after = text.charCodeAt(position);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}
