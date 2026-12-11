import type { Job } from "./ingest-queue";
import type { GenerationMetadata } from "../llm/generation";
import type { ValidationResult } from "../llm/validation/pipeline";
export const ingestStages = ["source_admission","parser","subject_matcher","relation_abstractor","wiki_merge","publication","embedding"] as const;
export type IngestStage = typeof ingestStages[number];
export interface StageArtifact {
  id: string; jobId: string; stage: IngestStage; attempt: number; status: string;
  identity: string; sourceVersion: number; sourceHash: string; upstreamArtifactIds: string[];
  rawOutput: string | null; normalizedOutput?: unknown; checkpoint?: unknown; validation?: ValidationResult;
  metadata?: GenerationMetadata; releaseId?:string; promptHash?:string; schemaVersion?:string; validatorVersion?:string; taskConfigHash?:string; errorCode?: string; startedAt: string; finishedAt?: string;
  reused?: boolean; operation?: { actor:string; at:string; originalArtifactId:string; corrections:unknown };
}
export interface StageArtifactStore {
  start(job:Job, input:Omit<StageArtifact,"id"|"jobId"|"attempt"|"startedAt"|"rawOutput"|"status">):Promise<StageArtifact>;
  update(job:Job, artifact:StageArtifact):Promise<void>;
  list(jobId:string,summary?:boolean):Promise<StageArtifact[]>;
  get(jobId:string,id:string):Promise<StageArtifact|undefined>;
  reserve(job:Job, identity:string):Promise<void>;
}
