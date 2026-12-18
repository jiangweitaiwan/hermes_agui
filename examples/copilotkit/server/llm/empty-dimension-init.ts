import { candidate, ControlError, hash } from "./control-contract";
import { canonical, ModelRegistry } from "./config";
import { historical } from "./control-upgrade";
import type { ControlStore } from "./control-store";

/** One-time empty-space initialization under the existing deployment and embedding fences. */
export async function initializeEmpty2048(store: ControlStore, baseline: unknown) {
  const target = new ModelRegistry(baseline);
  if (target.model("graph_embedding").dimension !== 2048) throw new ControlError(422,"Target dimension must be 2048");
  return store.transaction(async client => {
    const fence = await client.query("SELECT closed AND jobs_closed AS closed FROM hermes_agui_runtime.deployment_fence WHERE singleton");
    if (!fence.rows[0]?.closed) throw new ControlError(409,"Close deployment and job admission before dimension initialization");
    await client.query("SELECT pg_advisory_xact_lock(92017012)");
    const columns = await client.query(`SELECT count(*)::int AS count FROM pg_attribute
      WHERE attrelid IN ('hermes_agui_runtime.graph_event_embeddings'::regclass,'hermes_agui_runtime.graph_wiki_identity_embeddings'::regclass)
      AND attname='vector' AND atttypid='public.vector'::regtype AND atttypmod=2048`);
    if(columns.rows[0]?.count!==2)throw new ControlError(409,"Apply the 2048 vector migration before identity initialization");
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
    // Keep all model choices, provider identities and prompts; only update the approved embedding
    // identity and target Graph execution timeouts from the deployment configuration.
    const nextConfig = structuredClone(raw.llm);
    nextConfig.models = nextConfig.models.map((model: any) => {
      if (model.alias === "graph_embedding") return {...model,...target.model("graph_embedding")};
      if (["graph_parser","graph_matcher","graph_relations","graph_query","graph_story"].includes(model.alias)) {
        return {...model,timeoutMs:target.model(model.alias).timeoutMs};
      }
      return model;
    });
    const next = candidate(nextConfig,store.policy,raw.prompts??{});
    if (hash(next)===prior.release_fingerprint) return {status:"CURRENT",release_id:prior.release_id};
    const id = `release-2048-${hash(next)}`;
    await store.insert(client,next,"cli:empty-2048","Initialize empty Graph vector space to 2048",prior.release_id,id);
    await client.query(`UPDATE hermes_agui_runtime.llm_active_release SET release_id=$1,generation=generation+1,
      updated_by='cli:empty-2048',updated_at=clock_timestamp() WHERE scope=$2`,[id,store.policy.scope]);
    await client.query(`UPDATE hermes_agui_runtime.llm_drafts SET config=$1,revision=revision+1,
      updated_by='cli:empty-2048',updated_at=clock_timestamp() WHERE scope=$2`,[next.llm,store.policy.scope]);
    await store.audit(client,"publish","cli:empty-2048","Initialize empty Graph vector space to 2048",prior.release_id,id);
    return {status:"INITIALIZED",release_id:id,parent:prior.release_id};
  });
}
