import type { Pool } from "pg";
export function artifactRetentionDays(value=process.env.GRAPH_INGEST_ARTIFACT_RETENTION_DAYS??"30") {
 const days=Number(value);if(!Number.isInteger(days)||days<1||days>3650)throw new Error("Invalid artifact retention days");return days;
}
/** Safe to repeat. Active/review jobs and failed-job accepted checkpoints retain their candidates. */
export async function pruneIngestArtifacts(pool:Pool,days=artifactRetentionDays()) {
 artifactRetentionDays(String(days));
 const result=await pool.query(`UPDATE hermes_agui_runtime.graph_ingest_stage_artifacts a SET raw_output=NULL,
  data=jsonb_set(data,'{rawOutput}','null'::jsonb)-'normalizedOutput'
  FROM hermes_agui_runtime.graph_jobs j WHERE j.id=a.job_id AND a.raw_output IS NOT NULL
  AND a.created_at<clock_timestamp()-$1*interval '1 day'
  AND (j.state='completed' OR (j.state='failed' AND a.status IN ('failed','rejected','superseded')))
  AND a.status<>'needs_review'`,[days]);
 return {pruned:result.rowCount??0,retentionDays:days};
}
