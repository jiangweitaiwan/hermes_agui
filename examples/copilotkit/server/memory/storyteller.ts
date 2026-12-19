import { validateRetrieval } from "../llm/validation/retrieval";
import { promptFor } from "../llm/prompts/registry";
import { V4StorySchema } from "../llm/schema/v4-story";
import type { CompilerLLM } from "../graph/compiler";
import type { V4MemoryNet } from "../graph/memory-net";
import { namespaceKey } from "../graph/wiki-store";

export type V4StoryResult =
  | { status: "skipped"; story: ""; eventRefs: []; wikiRefs: [] }
  | { status: "model" | "deterministic_fallback"; story: string; eventRefs: string[]; wikiRefs: string[] };

const MAX_INPUT_BYTES = 65536;

/** Grounded deterministic Event facts list used when LLM Storyteller fails, times out, or cites invalid refs. */
export function deterministicEventFacts(net: V4MemoryNet): string {
  if (!net.events.length) return "";
  const lines = ["[Deterministic Event Facts — not LLM story]"];
  const edgeByKey = new Map(net.edges.map(e => [`${namespaceKey(e.namespace)}:${e.edgeId}`, e]));
  for (const ev of net.events) {
    const timeLabel = ev.time.occurredFrom
      ? (ev.time.occurredTo ? `${ev.time.occurredFrom}..${ev.time.occurredTo}` : ev.time.occurredFrom)
      : (ev.time.originalTimeText ?? "time unknown");
    const nsKey = namespaceKey(ev.namespace);
    const facts = ev.edgeIds
      .map(id => edgeByKey.get(`${nsKey}:${id}`))
      .filter((e): e is NonNullable<typeof e> => !!e)
      .map(e => `${e.description} (${e.view})`);
    lines.push(`- [${timeLabel}] (${ev.ref}) ${facts.length ? facts.join("; ") : ev.narrative}`);
  }
  return lines.join("\n");
}

function buildStorytellerPayload(query: string, net: V4MemoryNet) {
  const subjectNames = new Map(net.subjects.map(s => [`${namespaceKey(s.namespace)}:${s.subjectId}`, s.canonicalName]));
  for (const k of net.subjectKnowledge) subjectNames.set(`${namespaceKey(k.namespace)}:${k.subjectId}`,k.subjectName);
  const edgeByKey = new Map(net.edges.map(e => [`${namespaceKey(e.namespace)}:${e.edgeId}`, e]));
  return {
    rule: promptFor("retrieve-storyteller").rule,
    query,
    temporal: net.temporal,
    events: net.events.map(ev => {
      const nsKey = namespaceKey(ev.namespace);
      return {
        ref: ev.ref,
        time: ev.time,
        narrative: ev.narrative,
        facts: ev.edgeIds
          .map(id => edgeByKey.get(`${nsKey}:${id}`))
          .filter((e): e is NonNullable<typeof e> => !!e)
          .map(e => ({
            from: subjectNames.get(`${nsKey}:${e.fromSubjectId}`) ?? e.fromSubjectId,
            to: subjectNames.get(`${nsKey}:${e.toSubjectId}`) ?? e.toSubjectId,
            relation: e.relationLabel ?? e.relation,
            description: e.description,
            factKind: e.factKind,
            view: e.view,
            time: e.time,
            certainty: e.certainty,
            attribution: e.attribution,
          })),
      };
    }),
    wikiBackground: net.subjectKnowledge.map(k => ({
      ref:k.ref, revision:k.revision, subjects:[k.subjectName],
      identity:k.identity, aliases:k.aliases, summary:k.summary,
      attributes:k.attributes.map(a => ({kind:a.kind,text:a.text})),
    })),
  };
}

export function validateV4StoryOutput(raw: unknown, net: V4MemoryNet): { story: string; eventRefs: string[]; wikiRefs: string[] } {
  const parsed = V4StorySchema.parse(raw);
  const validEventRefs = new Set(net.events.map(e => e.ref));
  const validWikiRefs = new Set(net.subjectKnowledge.map(w => w.ref));
  const eventRefs = [...new Set(parsed.eventRefs)];
  const wikiRefs = [...new Set(parsed.wikiRefs)];
  if (eventRefs.some(ref => !validEventRefs.has(ref))) throw new Error("Invalid eventRef in V4 story");
  if (wikiRefs.some(ref => !validWikiRefs.has(ref))) throw new Error("Invalid wikiRef in V4 story");
  const story = parsed.story.trim();
  if (story.length > 0 && eventRefs.length === 0) throw new Error("Non-empty V4 story must cite at least one eventRef");
  return { story, eventRefs, wikiRefs };
}

/** V4 grounded free-form Storyteller. Skips LLM completely on wiki-only nets; falls back to deterministic facts on error. */
export class V4Storyteller {
  private pending = 0;

  constructor(
    readonly llm?: CompilerLLM,
    readonly timeoutMs: number | null = 1500,
    readonly concurrency = 2,
  ) {
    if ((timeoutMs !== null && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000)) ||
      !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) {
      throw new Error("Invalid v4 storyteller budget");
    }
  }

  async tell(query: string, net: V4MemoryNet, signal: AbortSignal): Promise<V4StoryResult> {
    if (!net.events.length) {
      return { status: "skipped", story: "", eventRefs: [], wikiRefs: [] };
    }
    const fallback = (): V4StoryResult => ({
      status: "deterministic_fallback",
      story: deterministicEventFacts(net),
      eventRefs: net.events.map(e => e.ref),
      wikiRefs: [],
    });
    if (!this.llm || this.pending >= this.concurrency) return fallback();

    const bounded = this.timeoutMs === null ? signal : AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]);
    let onAbort: (() => void) | undefined;
    this.pending++;
    let started = false;
    try {
      bounded.throwIfAborted();
      const input = buildStorytellerPayload(query, net);
      if (Buffer.byteLength(JSON.stringify(input)) > MAX_INPUT_BYTES) throw new Error("V4 story input budget");
      started = true;
      const call = Promise.resolve()
        .then(() => this.llm!.json("retrieve-storyteller", input, bounded))
        .finally(() => { this.pending--; });
      const output = await Promise.race([
        call,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(new Error("V4 story deadline"));
          bounded.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      bounded.throwIfAborted();
      const validated = validateRetrieval("retrieve-storyteller", output, () => validateV4StoryOutput(output, net));
      if (!validated.story) return fallback();
      return { status: "model", ...validated };
    } catch {
      return fallback();
    } finally {
      if (!started) this.pending--;
      if (onAbort) bounded.removeEventListener("abort", onAbort);
    }
  }
}
