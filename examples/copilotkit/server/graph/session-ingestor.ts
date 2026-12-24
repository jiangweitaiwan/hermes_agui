import { renderSessionMessages } from "./session-messages";
import type { RunAgentInput } from "@ag-ui/core";
import type { RuntimeSettings } from "../runtime";
import type { IngestStore } from "./ingest-store";
import type { RawSource } from "./ingest-queue";
import { DocumentIngestor } from "./ingest-queue";
import { digest, namespaceKey } from "./wiki-store";
import type { Namespace } from "./types";

// Deliberately conservative: reject the entire source instead of persisting secrets around a mask.
export function sensitive(text: string) {
  return /(?:\b(?:sk-[a-z0-9_-]{8,}|AKIA[A-Z0-9]{16})\b|-----BEGIN .*PRIVATE KEY|(?:password|api[_ -]?key|authorization|密碼|金鑰)\s*[:=]\s*\S+|Bearer\s+\S+)/i.test(text);
}
export interface Completion {
  namespace: Namespace; threadId: string; runId: string; messageId: string;
  referenceTime?: RawSource["referenceTime"]; user: string; assistants: { id: string; text: string }[];
}
export class SessionIngestor<Q extends IngestStore = DocumentIngestor> {
  readonly metrics = { accepted: 0, skipped: 0, errors: 0, resumeSkipped: 0, skipped_empty: 0, skipped_sensitive: 0, skipped_unauthorized: 0 };
  constructor(readonly queue: Q, readonly authorized: (ns: Namespace) => boolean = () => true) {}
  ingest(value: Completion): ReturnType<Q["enqueue"]> | undefined {
    try {
      const result = this.enqueue(value);
      if (result instanceof Promise) return result.catch(() => { this.metrics.errors++; return undefined; }) as ReturnType<Q["enqueue"]>;
      return result;
    }
    catch { this.metrics.errors++; return undefined; }
  }
  enqueue(value: Completion): ReturnType<Q["enqueue"]> | undefined {
    const { namespace: ns, user, assistants } = value;
    if (ns.visibility !== "bot_private" || !this.authorized(ns)) return this.skip("skipped_unauthorized");
    const answer = assistants.map(a => a.text).join("\n\n");
    if (!user.trim() || !answer.trim()) return this.skip("skipped_empty");
    if (sensitive(user + "\n" + answer)) return this.skip("skipped_sensitive");
    const confirmed = /(?:\bI (?:confirm|decide|choose)\b|我確認|我決定|決定採用)/i.test(user);
    const { content, messages } = renderSessionMessages([
      { messageId: value.messageId, role: "user", content: user },
      ...assistants.map(a => ({ messageId: a.id, role: "assistant" as const, content: a.text })),
    ], { userConfirmed: confirmed });
    const provenance = { botId: ns.botId, threadId: value.threadId, runId: value.runId };
    const key = `session:${digest(JSON.stringify(provenance))}`;
    const id = this.queue.enqueue(ns, { title: `Session ${digest(key).slice(0, 24)}`, content, mime: "text/plain", idempotencyKey: key },
        { provenance, ...(value.referenceTime ? {referenceTime:value.referenceTime} : {}), classification: "user-stated / assistant-unverified", knowledgeHash: digest(JSON.stringify([user.trim(), answer.trim()])), evidence: { user, confirmed, assistants: assistants.map(a => a.text), messages } });
    this.metrics.accepted++; return id as ReturnType<Q["enqueue"]>;
  }
  private skip(reason: "skipped_empty" | "skipped_sensitive" | "skipped_unauthorized"): undefined { this.metrics.skipped++; this.metrics[reason]++; return undefined; }
  /** Trusted local administrator operation: copy only the original source, never a mixed private wiki page. */
  share(ns: Namespace, sourceId: string): ReturnType<Q["enqueue"]> {
    if (ns.visibility !== "bot_private" || !this.authorized(ns)) throw new Error("Share denied");
    const share = (source: RawSource) => {
      if (!source.provenance || sensitive(source.content)) throw new Error("Source unavailable or sensitive");
      return this.queue.enqueue({ ...ns, visibility: "project_shared" }, {
        title: source.title, content: source.content, mime: "text/plain", idempotencyKey: `share:${sourceId}:${source.version}`,
      }, { provenance: source.provenance, ...(source.referenceTime ? {referenceTime:source.referenceTime} : {}), classification: source.classification!, ...(source.evidence ? { evidence: source.evidence } : {}) });
    };
    const source = this.queue.latestSource(ns, sourceId);
    return (source instanceof Promise ? source.then(share) : share(source)) as ReturnType<Q["enqueue"]>;
  }

}

/** One observer per real invocation; replay/connect never construct this object. Tools/reasoning are excluded. */
export class RunCompletionObserver {
  private started = false;
  private finished = false;
  private invalid = false;
  private messages = new Map<string, { id: string; text: string; ended: boolean }>();
  private bytes = 0;
  private readonly completion?: Completion;
  constructor(botId: string, settings: RuntimeSettings, input: RunAgentInput, readonly service: SessionIngestor<IngestStore>) {
    if (input.resume?.length) { service.metrics.resumeSkipped++; return; }
    const last = input.messages.at(-1);
    if (!settings.memory || last?.role !== "user" || typeof last.content !== "string" || Buffer.byteLength(last.content) > 16384) return;
    this.completion = { namespace: { principal: settings.memory.principal, projectId: settings.memory.projectId,
      botId, visibility: "bot_private" }, threadId: input.threadId, runId: input.runId,
      referenceTime: {instant:new Date().toISOString(),timezone:"UTC"}, messageId: last.id, user: last.content, assistants: [] };
  }
  event(event: any) {
    if (!this.completion || this.invalid) return;
    if (this.finished) { if (["RUN_ERROR", "RUN_FINISHED", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_START"].includes(event.type)) this.invalid = true; return; }
    const handlers: Record<string, (event: any) => void> = {
      RUN_STARTED: event => this.start(event), RUN_ERROR: () => { this.invalid = true; },
      TEXT_MESSAGE_START: event => this.startMessage(event), TEXT_MESSAGE_CONTENT: event => this.content(event),
      TEXT_MESSAGE_END: event => this.endMessage(event), RUN_FINISHED: event => this.finish(event),
    };
    handlers[event.type]?.(event);
  }
  private start(event: any) {
    if (this.started || event.threadId !== this.completion!.threadId || event.runId !== this.completion!.runId) this.invalid = true;
    this.started = true;
  }
  private startMessage(event: any) {
    if (event.role !== "assistant") return;
    if (!this.started || typeof event.messageId !== "string" || this.messages.has(event.messageId) || this.messages.size >= 32) { this.invalid = true; return; }
    this.messages.set(event.messageId, { id: event.messageId, text: "", ended: false });
  }
  private content(event: any) {
    const message = this.messages.get(event.messageId);
    if (!message || message.ended || typeof event.delta !== "string") { this.invalid = true; return; }
    this.bytes += Buffer.byteLength(event.delta);
    if (this.bytes > 65536) { this.invalid = true; return; }
    message.text += event.delta;
  }
  private endMessage(event: any) {
    const message = this.messages.get(event.messageId);
    if (!message || message.ended) this.invalid = true;
    else message.ended = true;
  }
  private finish(event: any) {
    const c = this.completion!;
    if (!this.started || event.threadId !== c.threadId || event.runId !== c.runId ||
      (event.outcome && event.outcome.type !== "success")) { this.invalid = true; return; }
    this.finished = true;
  }
  complete() {
    const c = this.completion;
    if (!c || this.invalid || !this.finished || !this.messages.size || [...this.messages.values()].some(m => !m.ended)) return;
    this.invalid = true;
    this.service.ingest({ ...c, assistants: [...this.messages.values()].map(({ id, text }) => ({ id, text })) });
  }
}
