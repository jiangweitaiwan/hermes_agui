import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { Job } from "./ingest-queue";
import type { StageArtifact, StageArtifactStore } from "./stage-artifact-store";
import { GenerationError } from "../llm/generation";
const s="hermes_agui_runtime";
export class PostgresStageArtifactStore implements StageArtifactStore {
  constructor(readonly pool:Pool) {}
  async start(job:Job,input:Parameters<StageArtifactStore["start"]>[1]) {
    const client=await this.pool.connect();
    try {
      await client.query("BEGIN");
      const lock=await client.query(`SELECT id FROM ${s}.graph_jobs WHERE id=$1 AND ns=$2 AND token=$3 AND (state IN ('running','failed','needs_review','cancelled') OR (state='completed' AND $4='embedding')) AND lease>clock_timestamp() FOR UPDATE`,[job.id,job.ns,job.token,input.stage]);
      if(!lock.rowCount)throw new Error("Lost job lease");
      const count=await client.query(`SELECT COALESCE(max(attempt),0)+1 AS attempt FROM ${s}.graph_ingest_stage_artifacts WHERE job_id=$1 AND stage=$2`,[job.id,input.stage]);
      const artifact:StageArtifact={...input,id:randomUUID(),jobId:job.id,attempt:count.rows[0].attempt,status:"running",rawOutput:null,startedAt:new Date().toISOString()};
      await client.query(`INSERT INTO ${s}.graph_ingest_stage_artifacts(id,job_id,stage,attempt,status,identity,data) VALUES($1,$2,$3,$4,$5,$6,$7)`,[artifact.id,job.id,artifact.stage,artifact.attempt,artifact.status,artifact.identity,JSON.stringify(artifact)]);
      await client.query("COMMIT");return artifact;
    } catch(error){await client.query("ROLLBACK");throw error;} finally {client.release();}
  }
  async update(job:Job,a:StageArtifact) {
    const result=await this.pool.query(`UPDATE ${s}.graph_ingest_stage_artifacts a SET status=$4,raw_output=$5,data=$6 WHERE a.id=$1 AND a.job_id=$2 AND EXISTS (SELECT 1 FROM ${s}.graph_jobs j WHERE j.id=a.job_id AND j.token=$3 AND (j.state IN ('running','failed','needs_review','cancelled') OR (j.state='completed' AND a.stage='embedding')) AND j.lease>clock_timestamp())`,[a.id,job.id,job.token,a.status,a.rawOutput,JSON.stringify({...a,rawOutput:null})]);
    if(!result.rowCount)throw new Error("Lost job lease");
  }
  async list(jobId:string,summary=false) {
    const {rows}=await this.pool.query(`SELECT ${summary?"data - 'normalizedOutput' - 'checkpoint' AS data,NULL::text AS raw_output":"data,raw_output"} FROM ${s}.graph_ingest_stage_artifacts WHERE job_id=$1 ORDER BY created_at,stage,attempt`,[jobId]);
    return rows.map(r=>({...r.data,rawOutput:r.raw_output})) as StageArtifact[];
  }
  async get(jobId:string,id:string) {
    const {rows}=await this.pool.query(`SELECT data,raw_output FROM ${s}.graph_ingest_stage_artifacts WHERE job_id=$1 AND id=$2`,[jobId,id]);
    return rows[0]?{...rows[0].data,rawOutput:rows[0].raw_output} as StageArtifact:undefined;
  }
  async reserve(job:Job,identity:string) {
    const result=await this.pool.query(`INSERT INTO ${s}.graph_ingest_call_budgets(job_id,identity,calls) SELECT $1,$2,1 WHERE EXISTS (SELECT 1 FROM ${s}.graph_jobs WHERE id=$1 AND token=$3 AND state='running' AND lease>clock_timestamp()) ON CONFLICT(job_id,identity) DO UPDATE SET calls=graph_ingest_call_budgets.calls+1 WHERE graph_ingest_call_budgets.calls<3 RETURNING calls`,[job.id,identity,job.token]);
    if(!result.rowCount)throw new GenerationError("CALL_BUDGET_EXHAUSTED");
  }
}
