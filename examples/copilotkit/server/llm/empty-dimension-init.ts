import { candidate, ControlError, hash } from "./control-contract";
import { canonical, ModelRegistry } from "./config";
import { validateSelfHosted } from "./self-hosted-validation";
import { historical } from "./control-upgrade";
import type { ControlStore } from "./control-store";

/** One-time empty-space initialization under the existing deployment and embedding fences. */
export async function initializeEmpty1024(store: ControlStore, baseline: unknown) {
  const target = new ModelRegistry(baseline);
  if (target.model("graph_embedding").dimension !== 1024 || target.provider(target.model("graph_embedding").provider).driver !== "self-hosted") throw new ControlError(422,"Target dimension must be 1024");
  return store.transaction(async client => {
    await client.query("SET LOCAL idle_in_transaction_session_timeout=0");
    const fence = await client.query("SELECT closed AND jobs_closed AS closed FROM hermes_agui_runtime.deployment_fence WHERE singleton");
    if (!fence.rows[0]?.closed) throw new ControlError(409,"Close deployment and job admission before dimension initialization");
    await client.query("SELECT pg_advisory_xact_lock(92017012)");
    await client.query("SELECT hermes_agui_runtime.initialize_empty_1024()");
    const columns = await client.query(`SELECT count(*)::int AS count FROM pg_attribute
      WHERE attrelid IN ('hermes_agui_runtime.graph_event_embeddings'::regclass,'hermes_agui_runtime.graph_wiki_identity_embeddings'::regclass)
      AND attname='vector' AND atttypid='public.vector'::regtype AND atttypmod=1024`);
    if(columns.rows[0]?.count!==2)throw new ControlError(409,"Apply the 1024 vector migration before identity initialization");
    const status = await client.query("SELECT hermes_agui_runtime.embedding_switch_status() AS reason");
    if (status.rows[0]?.reason) throw new ControlError(409,`Embedding locked: ${status.rows[0].reason}`);
    const prior = (await client.query(`SELECT r.* FROM hermes_agui_runtime.llm_active_release a
      JOIN hermes_agui_runtime.llm_releases r USING(scope,release_id) WHERE a.scope=$1 FOR UPDATE OF a`,[store.policy.scope])).rows[0];
    if (!prior) throw new ControlError(409,"Bootstrap an empty deployment using the existing bootstrap command");
    const raw = historical(prior);
    const draft = (await client.query("SELECT * FROM hermes_agui_runtime.llm_drafts WHERE scope=$1 FOR UPDATE",[store.policy.scope])).rows[0];
    if (!draft || canonical(draft.config)!==canonical(raw.llm) || canonical(draft.prompts??{})!==canonical(raw.prompts??{})) {
      throw new ControlError(409,"Resolve unpublished draft changes before dimension initialization");
    }
    // Preserve non-embedding routes, tuning, prompts and historical pins.
    const nextConfig = structuredClone(raw.llm);
    const embedding=target.model("graph_embedding"),provider=target.provider(embedding.provider);
    nextConfig.providers=nextConfig.providers.filter((p:any)=>p.id!==provider.id);
    nextConfig.providers.push(provider);
    nextConfig.models=nextConfig.models.map((model:any)=>model.alias==="graph_embedding"?embedding:model);
    const next = candidate(nextConfig,store.policy,raw.prompts??{});
    if (hash(next)===prior.release_fingerprint) return {status:"CURRENT",release_id:prior.release_id};
    await validateSelfHosted(next);
    const id = `release-1024-${hash(next)}`;
    await store.insert(client,next,"cli:empty-1024","Initialize empty Graph vector space to 1024",prior.release_id,id);
    await client.query(`UPDATE hermes_agui_runtime.llm_active_release SET release_id=$1,generation=generation+1,
      updated_by='cli:empty-1024',updated_at=clock_timestamp() WHERE scope=$2`,[id,store.policy.scope]);
    await client.query(`UPDATE hermes_agui_runtime.llm_drafts SET config=$1,revision=revision+1,
      updated_by='cli:empty-1024',updated_at=clock_timestamp() WHERE scope=$2`,[next.llm,store.policy.scope]);
    await store.audit(client,"publish","cli:empty-1024","Initialize empty Graph vector space to 1024",prior.release_id,id);
    return {status:"INITIALIZED",release_id:id,parent:prior.release_id};
  });
}
