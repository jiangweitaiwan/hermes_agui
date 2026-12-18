import { bounded } from "../llm/providers/http";
import { z } from "zod";

export const EmbeddingConfig = z.object({ baseUrl: z.string().url(), model: z.string().min(1), keyEnv: z.string().min(1),
  dimension: z.number().int().min(1).max(4096), version: z.string().min(1).max(100),
  timeoutMs: z.number().int().min(1).max(120000).default(30000), retries: z.number().int().min(0).max(2).default(1),
}).strict();
export interface Encoder {
  model: string; dimension: number; version: string; readonly fingerprint?: string; readonly timeoutMs?: number;
  embed(texts: string[], signal: AbortSignal): Promise<number[][]>;
}
export function validVector(value: unknown, dimension: number): value is number[] {
  return Array.isArray(value) && value.length === dimension && value.every(n => typeof n === "number" && Number.isFinite(n)) && value.some(n => n !== 0);
}
export class OpenAIEncoder implements Encoder {
  readonly options: z.infer<typeof EmbeddingConfig>;
  readonly model: string; readonly dimension: number; readonly version: string;
  constructor(options: unknown, readonly transport: typeof fetch = fetch) {
    this.options = EmbeddingConfig.parse(options);
    const url = new URL(this.options.baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Invalid embedding URL");
    this.model = this.options.model; this.dimension = this.options.dimension; this.version = this.options.version;
  }
  get timeoutMs() { return this.options.timeoutMs; }
  async embed(texts: string[], signal: AbortSignal): Promise<number[][]> {
    if (!process.env[this.options.keyEnv]) throw new Error("Embedding key required");
    if (!texts.length || texts.length > 32 || texts.some(t => Buffer.byteLength(t) > 16384)) throw new Error("Embedding batch limit");
    const response = await this.transport(`${this.options.baseUrl.replace(/\/$/, "")}/embeddings`, {
      method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(this.options.timeoutMs)]),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env[this.options.keyEnv] ?? ""}` },
      body: JSON.stringify({ model: this.model, dimensions: this.dimension, input: texts }),
    });
    if (!response.ok || !response.body) throw new Error("Embedding unavailable");
    const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
    try {
      while (true) {
        const chunk = await reader.read(); if (chunk.done) break;
        size += chunk.value.byteLength; if (size > 4194304) throw new Error("Embedding response limit");
        chunks.push(chunk.value);
      }
    } finally { await reader.cancel(); }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.model !== this.model || !Array.isArray(body.data) || body.data.length !== texts.length) throw new Error("Embedding model mismatch");
    const data = body.data.sort((a: any, b: any) => a.index - b.index);
    for (const row of data) assertVector(row?.embedding, this.dimension);
    if (data.some((v: any, i: number) => v.index !== i || !validVector(v.embedding, this.dimension))) throw new Error("Invalid embedding vector");
    return data.map((v: any) => v.embedding);
  }
}

export async function boundedEmbedding(encoder: Encoder, texts: string[], signal: AbortSignal, deadlineMs = 750, operation = "retrieve") {
  const effectiveTimeoutMs = Math.min(encoder.timeoutMs ?? deadlineMs, deadlineMs);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(effectiveTimeoutMs)]);
  const started = Date.now();
  try {
    const vectors = await bounded(deadline, () => encoder.embed(texts, deadline));
    deadline.throwIfAborted();
    for (const vector of vectors) assertVector(vector, encoder.dimension);
    return vectors;
  } catch (error) {
    console.error(JSON.stringify({event:"graph_embedding_failure",stage:"graph_embedding",operation,
      providerTimeoutMs:encoder.timeoutMs??null,operationDeadlineMs:deadlineMs,effectiveTimeoutMs,elapsedMs:Date.now()-started,result:deadline.aborted?"timeout":"failed"}));
    throw error;
  }
}
export function assertVector(value: unknown, expected: number): asserts value is number[] {
  if (Array.isArray(value) && value.length !== expected) {
    console.error(JSON.stringify({event:"embedding_dimension_mismatch",expectedDimension:expected,actualDimension:value.length}));
    throw new Error(`Embedding dimension mismatch: expected ${expected}, actual ${value.length}`);
  }
  if (!validVector(value, expected)) throw new Error("Invalid embedding vector");
}
