import { buildCanonicalKnowledge, type KnowledgeSnapshot } from "./canonical-wiki-knowledge";
import { publishWithArtifact } from "./publication-artifact";
import { MAX_OUTPUT_TOKENS, decodeGeneration, reserveGeneration, knownToken } from "../llm/generation";
import { MAX_MODEL_TIMEOUT_MS } from "../llm/generation-limits";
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
    validateBudget(options.timeoutMs ?? 30000, MAX_MODEL_TIMEOUT_MS);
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
  constructor(readonly queue: IngestStore, readonly llm: CompilerLLM, readonly timeoutMs = 720000) {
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
        compileGraph(this.queue, scoped, ns, source, combined));
      combined.throwIfAborted();
      await publishWithArtifact(this.queue, ns, job, source, publication, combined);
      if (!publication.subjects.length && !publication.attributes.length && !publication.edges.length && !publication.events.length) {
        console.error(JSON.stringify({ event: "graph_ingest", outcome: "completed_no_knowledge", jobId: job.id }));
      }
      observe(execution("graph_assembly", started, result("graph_assembly", [], ["output", "evidence", "domain", "persistence"]), {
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
    return JSON.stringify(Object.fromEntries(Object.entries({ parser: "graph_parser" }).map(([stage, role]) => {
      const model = registry.model(role);
      return [stage, { model, provider: registry.provider(model.provider), fallback: model.fallback.map(alias => registry.model(alias)) }];
    })));
  }
  return llm instanceof OpenAICompilerLLM ? JSON.stringify(llm.options) : taskFingerprint();
}


import { ingestStage, sourceAdmissionInput, stageCandidate } from "./stage-runtime";
import { validateIntegrity } from "../llm/validation/integrity";
import { parseSource } from "./ingest-parser";
import { assembleGraph } from "./graph-assembler";
import { renderCanonicalWiki, sourceProvenance } from "./wiki-renderer";
import { namespaceKey } from "./wiki-store";
import type { GraphPublication } from "./graph-types";
export async function compileGraph(queue:IngestStore,llm:CompilerLLM,ns:Namespace,source:RawSource,signal:AbortSignal):Promise<GraphPublication>{
  signal.throwIfAborted();
  await ingestStage("source_admission",source,sourceAdmissionInput(source),async()=>({id:source.id,version:source.version,hash:source.hash,messageCount:source.evidence?.messages?.length??0,snapshot:source.snapshot,referenceTime:source.referenceTime,decision:"admitted"}));
  const parsed=await ingestStage("parser",source,{compilerVersion:"v6"},()=>domainStage("ingest-parser","REF_INVALID",()=>parseSource(llm,source,signal)));
  const publication=await ingestStage("graph_assembly",source,{compilerVersion:"v6"},async()=>{const p=assembleGraph(ns,source,parsed);await stageCandidate({counts:{subjects:p.subjects.length,events:p.events.length,facts:p.edges.length,edges:p.edges.length,attributes:p.attributes.length,states:p.states?.length??0,memberships:p.memberships?.length??0,evidence:p.evidence.length},graph:p});requireAccepted(validateIntegrity(p,source));return p;});
  const byId=new Map(publication.evidence.map(e=>[e.evidenceId!,e]));
  const expand=<T extends {evidenceRefs?:string[];evidence:import("./graph-types").Evidence}>(claim:T)=>claim.evidenceRefs?.map(ref=>({...claim,evidence:byId.get(ref)!}))??[claim];
  const attributes=publication.attributes.flatMap(expand).sort((a,b)=>a.attributeId.localeCompare(b.attributeId)||(a.evidence.evidenceId??"").localeCompare(b.evidence.evidenceId??""));
  const states=(publication.states??[]).flatMap(expand).sort((a,b)=>a.stateId.localeCompare(b.stateId)||(a.evidence.evidenceId??"").localeCompare(b.evidence.evidenceId??""));
  publication.knowledge=publication.subjects.map(subject=>buildCanonicalKnowledge({ns:namespaceKey(ns),root:subject,memberIds:[subject.subjectId],identities:[...new Set([subject.canonicalName,...subject.aliases].map(a=>a.normalize("NFKC").toLowerCase()))].sort().map(alias=>({subjectId:subject.subjectId,alias,sourceId:source.id,version:source.version,hash:source.hash,...(subject.identity?{identity:subject.identity}:{})})),attributes:attributes.filter(a=>a.subjectId===subject.subjectId),states:states.filter(s=>s.subjectId===subject.subjectId)} satisfies KnowledgeSnapshot));
  publication.pages=await ingestStage("wiki_renderer",source,{compilerVersion:"v6"},async()=>{
    const pages=[];const prov=sourceProvenance(source,ns);
    for(const subject of publication.subjects){signal.throwIfAborted();const current=await queue.current(ns,subject.wikiPageId);const page=renderCanonicalWiki(publication.knowledge!.find(k=>k.subjectId===subject.subjectId)!,subject,(publication.states??[]).filter(s=>s.subjectId===subject.subjectId),[...(current?.page.sources??[]),prov],current);if(page)pages.push(page);}
    return pages;
  },false);
  requireAccepted(validateIntegrity(publication,source));return publication;
}
