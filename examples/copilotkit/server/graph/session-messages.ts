import { z } from "zod";

/** Boundaries refer only to original message content, in UTF-16 code units. */
export const SessionMessageSchema = z.object({
  messageId: z.string().min(1).max(200),
  role: z.enum(["user", "assistant"]),
  timestamp: z.string().datetime({ offset: true }).optional(),
  content: z.string(),
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
}).strict();
export type SessionMessage = z.infer<typeof SessionMessageSchema>;
export type VisibleMessage = Omit<SessionMessage, "start" | "end">;

/** IDs are supplied by the host. Labels and separators never belong to a message. */
export function renderSessionMessages(input: VisibleMessage[], options: { userConfirmed?: boolean } = {}): { content: string; messages: SessionMessage[] } {
  let content = "";
  const messages = input.map(message => {
    const label = message.role === "user"
      ? `${options.userConfirmed ? "User-confirmed decision" : "User-stated request"} (not independently verified)`
      : "Assistant-unverified finding";
    content += `${content ? "\n\n" : ""}${label}, message ${message.messageId}:\n`;
    const start = content.length;
    content += message.content;
    return { ...message, start, end: content.length };
  });
  validateSessionMessages(content, messages);
  return { content, messages };
}

/** Fail closed on corrupted persisted maps; never infer boundaries from rendered labels. */
export function validateSessionMessages(content: string, value: unknown): SessionMessage[] {
  const messages = z.array(SessionMessageSchema).min(1).max(4096).parse(value);
  const ids = new Set<string>();
  let end = 0;
  for (const message of messages) {
    if (ids.has(message.messageId) || message.start < end || message.end < message.start ||
      !utf16Boundary(content, message.start) || !utf16Boundary(content, message.end) ||
      message.end > content.length || content.slice(message.start, message.end) !== message.content) {
      throw new Error("Invalid session message boundaries");
    }
    ids.add(message.messageId);
    end = message.end;
  }
  return messages;
}

function utf16Boundary(text: string, position: number): boolean {
  const before = text.charCodeAt(position - 1), after = text.charCodeAt(position);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}
