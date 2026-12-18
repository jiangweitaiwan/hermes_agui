import { ingestStage } from "./stage-runtime";
import { domainStage, requireAccepted } from "../llm/validation/pipeline";
import { validateIntegrity } from "../llm/validation/integrity";
import type { CompilerLLM } from "./compiler";
import type { IngestStore } from "./ingest-store";
import type { RawSource } from "./ingest-queue";
import type { Namespace } from "./types";
import { evidence } from "./parser";
import { parseV5Source } from "./v5-parser";
import { assembleV5Events, abstractV5Relations } from "./v5-relations";
import { renderV5Wiki } from "./v5-wiki-renderer";
import { sourceProvenance } from "./wiki-rewriter";
import { resolveTime } from "./temporal-resolver";
import { digest, namespaceKey } from "./wiki-store";
import { SubjectSchema, AttributeSchema, type Attribute, type GraphPublication, type Subject } from "./v2-types";
import { WikiStateClaimSchema, normalizeStateProperty, normalizeStateScope, type WikiStateClaim } from "./v5-types";

/**
 * Graph Memory V5 Wiki-first Compiler:
 * - Zero synchronous Subject Matcher calls and zero full-namespace graphSubjects scans.
 * - Deterministic per-(ns, source, version, local ref) Subject & independent Wiki Page IDs.
 * - Independent Event Assembler (0-edge events legal) + cross-subject-only Relation Abstractor.
 * - Deterministic initial Wiki rendering (Identity + Attributes + States); no initial Rewriter LLM.
 */
export async function compileV5(
  queue: IngestStore,
  llm: CompilerLLM,
  ns: Namespace,
  source: RawSource,
  signal: AbortSignal,
): Promise<GraphPublication> {
  signal.throwIfAborted();
  await ingestStage("source_admission", source, {
    classification: source.classification,
    referenceTime: source.referenceTime,
    compilerVersion: "v5",
  }, async () => ({ hash: source.hash }));

  const parsed = await ingestStage("parser", source, { compilerVersion: "v5" }, () =>
    domainStage("v5-parser", "REF_INVALID", () => parseV5Source(llm, source, signal)),
  );

  if (!parsed.wikis.length && !parsed.narratives.length) {
    return {
      compilerVersion: "v5",
      pages: [],
      subjects: [],
      attributes: [],
      states: [],
      events: [],
      memberships: [],
      edges: [],
    };
  }

  signal.throwIfAborted();
  const nsKey = namespaceKey(ns);

  // Allocate deterministic Subject IDs and independent 1:1 Wiki Page IDs without reading existing graphSubjects.
  const idByRef = new Map<string, string>();
  for (const w of parsed.wikis) {
    const subjectId = `subj_${digest(JSON.stringify(["v5", nsKey, source.id, source.version, w.ref])).slice(0, 32)}`;
    idByRef.set(w.ref, subjectId);
  }

  const subjects: Subject[] = [];
  const subjectsByRef = new Map<string, Subject>();
  for (const w of parsed.wikis) {
    const subjectId = idByRef.get(w.ref)!;
    const wikiPageId = `page_${subjectId}`;
    const subject = SubjectSchema.parse({
      subjectId,
      canonicalName: w.name,
      type: w.type,
      wikiPageId,
      ...(w.parentRef ? { parentSubjectId: idByRef.get(w.parentRef)! } : {}),
      sectionKey: subjectId,
      // Storage key decoupled from semantic identity text so same-named entities from different sources never collide.
      identityKey: `v5:${subjectId}`,
      ...(w.identity ? { identity: w.identity } : {}),
      aliases: [...new Set(w.aliases.filter(a => a && a !== w.name))],
    });
    subjects.push(subject);
    subjectsByRef.set(w.ref, subject);
  }

  // Event Assembler (always runs for narratives, even with 0 edges)
  const assembled = assembleV5Events(parsed, subjectsByRef, source, source.referenceTime);

  // Attributes & States directly from Parser Wiki drafts
  const attributes: Attribute[] = [];
  const states: WikiStateClaim[] = [];
  const recordedAt = new Date().toISOString();

  for (const w of parsed.wikis) {
    const subject = subjectsByRef.get(w.ref)!;
    for (const a of w.attributes) {
      const ev = evidence(source, { quote: a.quote, position: a.position });
      const attributeId = `attr_${digest(JSON.stringify(["v5", subject.subjectId, a.kind, a.text, ev.quoteHash])).slice(0, 32)}`;
      attributes.push(
        AttributeSchema.parse({
          attributeId,
          subjectId: subject.subjectId,
          kind: a.kind,
          text: a.text,
          evidence: ev,
        }),
      );
    }

    for (const s of w.states) {
      const ev = evidence(source, { quote: s.quote, position: s.position });
      const property = normalizeStateProperty(s.property);
      const scope = normalizeStateScope(s.scope);
      const time = s.timeText
        ? resolveTime(s.timeText, source.referenceTime)
        : s.narrativeRef && assembled.narrativeTimes.has(s.narrativeRef)
          ? assembled.narrativeTimes.get(s.narrativeRef)!
          : resolveTime("", source.referenceTime);
      const eventId = s.narrativeRef ? assembled.narrativeEventIds.get(s.narrativeRef) : undefined;
      const stateId = `state_${digest(
        JSON.stringify(["v5", subject.subjectId, property, scope, s.value, time.occurredFrom ?? time.originalTimeText ?? "", ev.quoteHash]),
      ).slice(0, 32)}`;
      states.push(
        WikiStateClaimSchema.parse({
          stateId,
          subjectId: subject.subjectId,
          property,
          value: s.value,
          ...(scope ? { scope } : {}),
          time,
          certainty: s.certainty,
          status: s.certainty === "disputed" ? "disputed" : "active",
          ...(eventId ? { eventId } : {}),
          recordedAt,
          evidence: ev,
        }),
      );
    }
  }

  signal.throwIfAborted();

  // Relation Abstractor (skipped automatically when no narrative has >= 2 distinct subjects)
  const edges = await ingestStage("relation_abstractor", source, { compilerVersion: "v5", narrativeCount: parsed.narratives.length }, () =>
    domainStage("v5-relations", "TEMPORAL_INVALID", () =>
      abstractV5Relations(llm, parsed, subjectsByRef, assembled, source, source.referenceTime, signal),
    ),
  );

  // Deterministic initial Wiki rendering (1 page per subject, no Rewriter LLM)
  const pages = await ingestStage("wiki_merge", source, { compilerVersion: "v5", subjectCount: subjects.length }, async () => {
    const rendered = [];
    const prov = sourceProvenance(source, ns);
    for (const subject of subjects) {
      signal.throwIfAborted();
      const current = await queue.current(ns, subject.wikiPageId);
      const subjectAttrs = attributes.filter(a => a.subjectId === subject.subjectId);
      const subjectStates = states.filter(s => s.subjectId === subject.subjectId);
      const sources = [...(current?.page.sources ?? []), prov];
      const page = renderV5Wiki(subject, subjectAttrs, subjectStates, sources, current);
      if (page) rendered.push(page);
    }
    return rendered;
  }, false);

  signal.throwIfAborted();
  const publication: GraphPublication = {
    compilerVersion: "v5",
    pages,
    subjects,
    attributes,
    states,
    events: assembled.events,
    memberships: assembled.memberships,
    edges,
  };
  requireAccepted(validateIntegrity(publication, source));
  return publication;
}
