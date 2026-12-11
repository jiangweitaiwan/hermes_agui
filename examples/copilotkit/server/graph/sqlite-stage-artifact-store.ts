import { randomUUID } from "node:crypto";
import type { WikiStore } from "./wiki-store";
import type { Job } from "./ingest-queue";
import type { StageArtifact, StageArtifactStore } from "./stage-artifact-store";
import { GenerationError } from "../llm/generation";
export class SqliteStageArtifactStore implements StageArtifactStore {
  constructor(readonly store:WikiStore) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS ingest_stage_artifacts(id TEXT PRIMARY KEY,job TEXT,stage TEXT,attempt INTEGER,data TEXT,UNIQUE(job,stage,attempt)); CREATE TABLE IF NOT EXISTS ingest_call_budgets(job TEXT,identity TEXT,calls INTEGER,PRIMARY KEY(job,identity));`);
  }
  private check(job:Job) { if(!this.store.db.prepare("SELECT 1 FROM ingest_jobs WHERE id=? AND token=? AND state IN ('running','completed','failed','needs_review','cancelled') AND lease>?").get(job.id,job.token,Date.now()))throw new Error("Lost job lease"); }
  async start(job:Job,input:Parameters<StageArtifactStore["start"]>[1]) {
    return this.store.transaction(()=>{
      this.check(job);
      const row=this.store.db.prepare("SELECT COALESCE(max(attempt),0)+1 AS attempt FROM ingest_stage_artifacts WHERE job=? AND stage=?").get(job.id,input.stage)!;
      const a:StageArtifact={...input,id:randomUUID(),jobId:job.id,attempt:Number(row.attempt),status:"running",rawOutput:null,startedAt:new Date().toISOString()};
      this.store.db.prepare("INSERT INTO ingest_stage_artifacts VALUES(?,?,?,?,?)").run(a.id,job.id,a.stage,a.attempt,JSON.stringify(a));return a;
    });
  }
  async update(job:Job,a:StageArtifact) {this.check(job);this.store.db.prepare("UPDATE ingest_stage_artifacts SET data=? WHERE id=? AND job=?").run(JSON.stringify(a),a.id,job.id);}
  async list(job:string,summary=false) {return this.store.db.prepare("SELECT data FROM ingest_stage_artifacts WHERE job=? ORDER BY rowid").all(job).map(r=>JSON.parse(String(r.data)) as StageArtifact).map(a=>summary?{...a,rawOutput:null,normalizedOutput:undefined,checkpoint:undefined}:a);}
  async get(jobId:string,id:string) {const row=this.store.db.prepare("SELECT data FROM ingest_stage_artifacts WHERE job=? AND id=?").get(jobId,id);return row?JSON.parse(String(row.data)) as StageArtifact:undefined;}
  async reserve(job:Job,identity:string) {
    this.store.transaction(()=>{this.check(job);const row=this.store.db.prepare("SELECT calls FROM ingest_call_budgets WHERE job=? AND identity=?").get(job.id,identity);if(Number(row?.calls??0)>=3)throw new GenerationError("CALL_BUDGET_EXHAUSTED");this.store.db.prepare("INSERT INTO ingest_call_budgets VALUES(?,?,1) ON CONFLICT(job,identity) DO UPDATE SET calls=calls+1").run(job.id,identity);});
  }
}
