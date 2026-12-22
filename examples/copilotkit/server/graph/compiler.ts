import { buildCanonicalKnowledge, type KnowledgeSnapshot } from "./canonical-wiki-knowledge";
import { publishWithArtifact } from "./publication-artifact";
import { MAX_OUTPUT_TOKENS, decodeGeneration, reserveGeneration, knownToken } from "../llm/generation";
import { withStageArtifacts } from "./stage-runtime";
import { taskFingerprint, ModelRegistry } from "../llm/config";
import { executionRelease, withGraphRelease } from "../llm/execution-release";
import { CompilerTimeout } from "./budgets";
import { bounded, responseJSON } from "../llm/providers/http";
import { callCompiler } from "../llm/validation/compiler";
import { validatePersistence } from "../llm/validation/persistence";
import { domainStage, requireAccepted, result, failure, ValidationError, issue } from "../llm/validation/pipeline";
import { execution, observe, withExecutionContext } from "../llm/observability";
import { systemPrompt } from "../llm/prompts/registry";
import { z } from "zod";
import { type Job, type RawSource } from "./ingest-queue";
import type { IngestStore } from "./ingest-store";
import { NamespaceSchema, type Namespace } from "./types";

export const WORKER_SHUTDOWN = Symbol("worker shutdown");
export interface CompilerLLM { json(stage: string, data: unknown, signal: AbortSignal): Promise<unknown> }

/** Independent adapter. Server config selects behavior; env contains only the secret. */
export class OpenAICompilerLLM implements CompilerLLM {
  readonly metrics = { calls: 0, promptTokens: 0, completionTokens: 0 };
  constructor(readonly options: { baseUrl: string; model: string; keyEnv: string; timeoutMs?: number; maxTokens?: number },
    readonly transport: typeof fetch = fetch) {
    const url = new URL(options.baseUrl);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Invalid compiler URL");
    if (!options.model || !options.keyEnv || !process.env[options.keyEnv]) throw new Error("Compiler model/key required");
    validateBudget(options.timeoutMs ?? 30000, 120000);
    validateBudget(options.maxTokens ?? 4096, MAX_OUTPUT_TOKENS);
  }
  async json(stage: string, data: unknown, signal: AbortSignal) {
    await reserveGeneration();
    const started = Date.now();
    this.metrics.calls++;
    const response = await this.transport(`${this.options.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(this.options.timeoutMs ?? 30000)]),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env[this.options.keyEnv]}` },
      body: JSON.stringify({ model: this.options.model, max_tokens: this.options.maxTokens ?? 4096,
        response_format: { type: "json_object" }, messages: [{ role: "system", content: systemPrompt(stage) },
          { role: "user", content: JSON.stringify(data) }] }),
    });
    const body = await responseJSON(response);
    for (const [field, metric] of [["prompt_tokens", "promptTokens"], ["completion_tokens", "completionTokens"]] as const) {
      const value = body.usage?.[field];
      if (Number.isSafeInteger(value) && value >= 0) this.metrics[metric] += value;
    }
    return decodeGeneration(body.choices?.[0]?.message?.content ?? "", {
      provider: "legacy-openai-compatible",
      model: this.options.model,
      requestedMaxTokens: this.options.maxTokens ?? 4096,
      durationMs: Date.now() - started,
      finishReason: body.choices?.[0]?.finish_reason,
      usage: {
        inputTokens: knownToken(body.usage?.prompt_tokens),
        outputTokens: knownToken(body.usage?.completion_tokens),
        reasoningTokens: knownToken(body.usage?.completion_tokens_details?.reasoning_tokens),
        totalTokens: knownToken(body.usage?.total_tokens),
        visibleOutputTokens: Number.isSafeInteger(body.usage?.completion_tokens) && Number.isSafeInteger(body.usage?.completion_tokens_details?.reasoning_tokens) && body.usage.completion_tokens >= body.usage.completion_tokens_details.reasoning_tokens
          ? body.usage.completion_tokens - body.usage.completion_tokens_details.reasoning_tokens
          : undefined,
      },
    });
  }
}

function validateBudget(value: number, maximum: number) {
  if (!Number.isInteger(value) || value < 1 || value > maximum) throw new Error("Invalid compiler budget");
}

export class WikiCompiler {
  constructor(readonly queue: IngestStore, readonly llm: CompilerLLM, readonly timeoutMs = 480000) {
    CompilerTimeout.parse(timeoutMs);
  }
  async runNext(namespace: Namespace, signal = new AbortController().signal): Promise<string | undefined> {
    return this.process(namespace, null, signal);
  }
  async processJob(namespace: Namespace, jobId: string, signal = new AbortController().signal): Promise<string | undefined> {
    return this.process(namespace, z.string().uuid().parse(jobId), signal);
  }
  private async process(namespace: Namespace, jobId: string | null, signal: AbortSignal) {
    const ns = NamespaceSchema.parse(namespace);
    const job = await this.queue.claim(ns, undefined, undefined, jobId);
    if (!job) return undefined;
    return this.compile(ns, job, signal);
  }
  private async compile(ns: Namespace, job: Job, signal: AbortSignal) {
    if (this.queue.releaseForJob) {
      try {
        const release = await this.queue.releaseForJob(job);
        if (release) return await withGraphRelease(release, () => withExecutionContext(job.id, job.attempt, () => this.compileAttempt(ns, job, signal), job.version));
      } catch (error) {
        await this.queue.fail(job, failure("ingest-parser", error));
        return job.id;
      }
    }
    return withExecutionContext(job.id, job.attempt, () => this.compileAttempt(ns, job, signal), job.version);
  }
  private async compileAttempt(ns: Namespace, job: Job, signal: AbortSignal) {
    const started = Date.now();
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = AbortSignal.any([signal, controller.signal, timeout]);
    let heartbeat: ReturnType<typeof setTimeout> | undefined;
    let renewing: Promise<void> | undefined;
    const renew = () => {
      heartbeat = setTimeout(() => {
        renewing = Promise.resolve().then(() => this.queue.heartbeat(job)).catch(() => controller.abort())
          .finally(() => { if (!combined.aborted) renew(); });
      }, 5000);
      heartbeat.unref();
    };
    renew();
    try {
      combined.throwIfAborted();
      const source = await domainStage("ingest-parser", "PERSISTENCE_CONFLICT", () => Promise.resolve(this.queue.source(job)), "persistence");
      await validatePersistence(this.queue, ns, job, source);
      const scoped = { json: (stage: string, data: unknown, signal: AbortSignal) => this.call(stage, data, signal) };
      const configHash = compilerConfigHash(this.llm);
      const publication = await withStageArtifacts(this.queue.artifacts, job, configHash, () =>
        compileV5(this.queue, scoped, ns, source, combined));
      combined.throwIfAborted();
      await publishWithArtifact(this.queue, ns, job, source, publication, combined);
      if (!publication.subjects.length && !publication.attributes.length && !publication.edges.length && !publication.events.length) {
        console.error(JSON.stringify({ event: "graph_ingest", outcome: "completed_no_knowledge", jobId: job.id }));
      }
      observe(execution("ingest-abstractor", started, result("ingest-abstractor", [], ["output", "evidence", "domain", "persistence"]), {
        phase: "publication", jobId: job.id, attempt: job.attempt, sourceVersion: job.version,
      }));
      return job.id;
    } catch (error) {
      console.error(JSON.stringify({
        event: "graph_compiler_failure", jobId: job.id, stage: "compiler",
        timeoutMs: this.timeoutMs, elapsedMs: Date.now() - started,
        result: timeout.aborted ? "timeout" : combined.aborted ? "aborted" : "failed",
      }));
      const validation = failure("ingest-parser", error, combined.aborted);
      observe(execution(validation.stage, started, validation, {
        phase: "publication", jobId: job.id, attempt: job.attempt, sourceVersion: job.version, outcome: "failed",
      }));
      // Shutdown leaves the job recoverable; it never converts interruption to permanent cancellation.
      if (signal.aborted && signal.reason !== WORKER_SHUTDOWN) await this.queue.cancelClaim(job);
      else await this.queue.fail(job, signal.reason === WORKER_SHUTDOWN ? { ...validation, retryable: true } : validation);
    } finally {
      controller.abort(); clearTimeout(heartbeat); await renewing;
    }
    return job.id;
  }
  private async call(stage: string, data: unknown, signal: AbortSignal) {
    const route = this.llm instanceof OpenAICompilerLLM ? { provider: "legacy-openai-compatible", model: this.llm.options.model } : {};
    signal.throwIfAborted();
    const output = await bounded(signal, () => callCompiler(this.llm, stage, data, signal, observe, route));
    signal.throwIfAborted();
    return output;
  }
}

export function compilerConfigHash(llm: CompilerLLM): string {
  if ("registry" in llm) {
    const registry = executionRelease() ? new ModelRegistry(executionRelease()!.snapshot.llm) : (llm as import("../llm/client").RegistryLLM).registry;
    return JSON.stringify(Object.fromEntries(Object.entries({ parser: "graph_parser", relation_abstractor: "graph_relations" }).map(([stage, role]) => {
      const model = registry.model(role);
      return [stage, { model, provider: registry.provider(model.provider), fallback: model.fallback.map(alias => registry.model(alias)) }];
    })));
  }
  return llm instanceof OpenAICompilerLLM ? JSON.stringify(llm.options) : taskFingerprint();
}


import { ingestStage } from "./stage-runtime";
import { validateIntegrity } from "../llm/validation/integrity";
import { evidence, parseV5Source } from "./ingest-parser";
import { assembleV5Events, abstractV5Relations } from "./relation-abstractor";
import { renderCanonicalWiki, sourceProvenance } from "./wiki-renderer";
import { resolveTime } from "./temporal-resolver";
import { digest, namespaceKey } from "./wiki-store";
import { SubjectSchema, AttributeSchema, type Attribute, type GraphPublication, type Subject } from "./graph-types";
import { WikiStateClaimSchema, normalizeStateProperty, normalizeStateScope, type WikiStateClaim } from "./graph-types";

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
    domainStage("ingest-parser", "REF_INVALID", () => parseV5Source(llm, source, signal)),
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
      const supporting = parsed.narratives.find(n => n.ref === s.narrativeRef)!;
      const narrativeTime = assembled.narrativeTimes.get(s.narrativeRef)!;
      const eventId = assembled.narrativeEventIds.get(s.narrativeRef);
      if (!eventId) throw new Error("State requires eventId");
      const event = assembled.events.find(e => e.eventId === eventId)!;
      const anchor = supporting.anchorRef ? assembled.narrativeTimes.get(supporting.anchorRef)?.occurredFrom : undefined;
      const time = s.timeText
        ? s.timeText === supporting.timeText ? narrativeTime
          : supporting.anchorRef && !anchor ? { timePrecision: "relative" as const, confidence: "uncertain" as const, originalTimeText: s.timeText }
          : resolveTime(s.timeText, source.referenceTime, anchor)
        : narrativeTime.occurredFrom ? narrativeTime
          : event.time.confidence === "certain" && !event.time.occurredTo ? event.time : narrativeTime;
      const endOf = (t: typeof event.time) => {
        const end = t.occurredTo ?? t.occurredFrom;
        return end ? Date.parse(end) + (t.timePrecision === "day" ? 86400000 - 1 : 0) : undefined;
      };
      // A complete set of certain member observations establishes conservative bounds.
      const memberTimes = parsed.narratives.filter(n => n.eventRef === supporting.eventRef).map(n => assembled.narrativeTimes.get(n.ref)!);
      if (time.confidence === "certain" && time.occurredFrom && memberTimes.every(t => t.confidence === "certain" && t.occurredFrom)) {
        const from = Math.min(...memberTimes.map(t => Date.parse(t.occurredFrom!)));
        const to = Math.max(...memberTimes.map(t => endOf(t)!));
        if (Date.parse(time.occurredFrom) > to || endOf(time)! < from) throw new ValidationError(result("ingest-parser",[issue("ingest-parser","domain","TEMPORAL_INVALID")]));
      }
      const stateId = `state_${digest(
        JSON.stringify(["v5", subject.subjectId, eventId, property, scope, s.value, time.occurredFrom ?? time.originalTimeText ?? "", ev.quoteHash]),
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
    domainStage("ingest-abstractor", "TEMPORAL_INVALID", () =>
      abstractV5Relations(llm, parsed, subjectsByRef, assembled, source, source.referenceTime, signal),
    ),
  );

  const knowledge = subjects.map(subject => buildCanonicalKnowledge({
    ns: nsKey, root: subject, memberIds: [subject.subjectId],
    identities: [...new Set([subject.canonicalName, ...subject.aliases].map(a => a.normalize("NFKC").toLowerCase()))].sort().map(alias => ({subjectId:subject.subjectId,alias,sourceId:source.id,version:source.version,hash:source.hash,...(subject.identity ? {identity:subject.identity} : {})})),
    attributes: attributes.filter(a => a.subjectId === subject.subjectId).sort((a,b) => a.attributeId.localeCompare(b.attributeId)),
    states: states.filter(st => st.subjectId === subject.subjectId).sort((a,b) => a.stateId.localeCompare(b.stateId)),
  } satisfies KnowledgeSnapshot));

  // Deterministic initial Wiki rendering (1 page per subject, no Rewriter LLM)
  const pages = await ingestStage("wiki_merge", source, { compilerVersion: "v5", subjectCount: subjects.length }, async () => {
    const rendered = [];
    const prov = sourceProvenance(source, ns);
    for (const subject of subjects) {
      signal.throwIfAborted();
      const current = await queue.current(ns, subject.wikiPageId);
      const subjectStates = states.filter(s => s.subjectId === subject.subjectId);
      const sources = [...(current?.page.sources ?? []), prov];
      const page = renderCanonicalWiki(knowledge.find(k => k.subjectId === subject.subjectId)!, subject, subjectStates, sources, current);
      if (page) rendered.push(page);
    }
    return rendered;
  }, false);

  signal.throwIfAborted();
  const publication: GraphPublication = {
    compilerVersion: "v5",
    pages,
    knowledge,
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
