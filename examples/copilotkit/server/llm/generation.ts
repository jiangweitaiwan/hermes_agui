import { AsyncLocalStorage } from "node:async_hooks";
import { CANDIDATE_BYTES } from "./generation-limits";
export { MAX_OUTPUT_TOKENS,CANDIDATE_BYTES } from "./generation-limits";
export interface GenerationMetadata {
  provider: string; model: string; requestId?: string; finishReason?: string; nativeFinishReason?: string;
  usage?: { inputTokens?: number; outputTokens?: number; reasoningTokens?: number; visibleOutputTokens?: number; totalTokens?: number };
  outputBytes?:number; capturedBytes?:number; truncated?:boolean; envelopeBytes?:number;
  requestedMaxTokens?: number; durationMs: number;
}
interface Capture { captured?:boolean; reserve(metadata?:GenerationMetadata): Promise<void>; save(raw: string, metadata: GenerationMetadata): Promise<void>; fail?(error:unknown):Promise<void> }
const captures = new AsyncLocalStorage<Capture>();
export const withGenerationCapture = <T>(capture: Capture, run: () => Promise<T>) => captures.run(capture, run);
export async function reserveGeneration(metadata?:GenerationMetadata) { const active=captures.getStore();if(active){active.captured=false;await active.reserve(metadata);} }
export class GenerationError extends Error {
  constructor(readonly code: "OUTPUT_TRUNCATED" | "OUTPUT_SIZE_LIMIT_EXCEEDED" | "OUTPUT_INVALID" | "CALL_BUDGET_EXHAUSTED") { super(code); }
}
export async function captureGeneration(raw: string, metadata: GenerationMetadata) {
  const bytes = Buffer.byteLength(raw);
  const active=captures.getStore();if(active)active.captured=true;
  const fragment=new TextDecoder("utf-8",{fatal:false}).decode(Buffer.from(raw).subarray(0,CANDIDATE_BYTES),{stream:bytes>CANDIDATE_BYTES});
  await captures.getStore()?.save(fragment, {
    ...metadata, ...(bytes > CANDIDATE_BYTES ? { outputBytes:bytes,capturedBytes:Buffer.byteLength(fragment), truncated:true } : {}),
  });
  if (bytes > CANDIDATE_BYTES) throw new GenerationError("OUTPUT_SIZE_LIMIT_EXCEEDED");
  if (metadata.finishReason === "length") throw new GenerationError("OUTPUT_TRUNCATED");
  if (metadata.finishReason && !["stop","unknown"].includes(metadata.finishReason))throw new GenerationError("OUTPUT_INVALID");
}
export async function decodeGeneration(raw: string, metadata: GenerationMetadata) {
  await captureGeneration(raw,metadata);
  try { return JSON.parse(raw); } catch { throw new GenerationError("OUTPUT_INVALID"); }
}
export function knownToken(value: unknown): number | undefined { return Number.isSafeInteger(value) && (value as number)>=0 ? value as number : undefined; }

export async function captureGeneratedObject(output:unknown) { if(captures.getStore() && !captures.getStore()!.captured)await captureGeneration(JSON.stringify(output)??"",{provider:"unknown",model:"unknown",durationMs:0}); }

export async function failGeneration(error:unknown) { await captures.getStore()?.fail?.(error); }
