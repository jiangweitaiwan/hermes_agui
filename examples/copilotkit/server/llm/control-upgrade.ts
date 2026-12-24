/** Historical snapshots are readable only by the upgrade tool, never by Runtime. */
import { canonical, RegistryConfig } from "./config";
import { candidate, ControlError, hash, verifySnapshot } from "./control-contract";
import { promptRegression } from "./prompt-regression";
import type { ControlStore, Release } from "./control-store";

const TASK_RENAME_MAP: Readonly<Record<string, string>> = Object.freeze({
  "v5-parser": "ingest-parser",
  "v3-query": "retrieve-parser",
  "v4-story": "retrieve-storyteller",
  "v5-verifier": "dreaming-verifier",
  "v5-rewriter": "dreaming-rewriter",
});

const RETIRED_TASKS = new Set([
  "v5-relations", "ingest-abstractor",
  "v4-planner",
  "retrieve-planner",
  "analysis",
  "generation",
  "merge",
  "v2-parser",
  "v2-subject-disambiguation",
  "v2-relations",
  "v3-story",
]);

const CURRENT_PROMPT_KEYS = new Set([
  ...Object.values(TASK_RENAME_MAP),
  "agent_primary",
]);

export function migratePromptOverrides(rawPrompts: unknown): {
  prompts: Record<string, string>;
  migratedKeys: Array<{ from: string; to: string }>;
  removedKeys: string[];
} {
  if (rawPrompts == null) return { prompts: {}, migratedKeys: [], removedKeys: [] };
  if (typeof rawPrompts !== "object" || Array.isArray(rawPrompts)) {
    throw new ControlError(422, "Invalid historical prompt override structure");
  }
  const source = rawPrompts as Record<string, unknown>;
  const prompts: Record<string, string> = {};
  const migratedKeys: Array<{ from: string; to: string }> = [];
  const removedKeys: string[] = [];

  // Copy already-current keys first so conflicts against renamed legacy keys are detected explicitly.
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (typeof value !== "string") throw new ControlError(422, `Invalid prompt override value for ${key}`);
    if (CURRENT_PROMPT_KEYS.has(key)) {
      prompts[key] = value;
    }
  }
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || CURRENT_PROMPT_KEYS.has(key)) continue;
    if (typeof value !== "string") throw new ControlError(422, `Invalid prompt override value for ${key}`);
    if (RETIRED_TASKS.has(key)) {
      removedKeys.push(key);
      continue;
    }
    const target = TASK_RENAME_MAP[key];
    if (!target) {
      throw new ControlError(422, `Unknown historical prompt key: ${key}`);
    }
    if (Object.hasOwn(prompts, target) && prompts[target] !== value) {
      throw new ControlError(409, `Prompt override conflict between ${key} and ${target}; resolve explicitly before upgrading`);
    }
    prompts[target] = value;
    migratedKeys.push({ from: key, to: target });
  }
  return { prompts, migratedKeys, removedKeys: removedKeys.sort() };
}

export function historical(row: Release) {
  const raw = row.snapshot as any;
  // Check the persisted value/shape before normalization. Corruption is not incompatibility.
  if (!raw || hash(raw) !== row.release_fingerprint || raw.version !== 1 ||
      !["management-part-1", "management-part-2"].includes(raw.contract) ||
      hash(raw.tasks) !== raw.taskFingerprint || raw.taskFingerprint !== row.task_fingerprint ||
      hash(RegistryConfig.parse(raw.llm)) !== raw.modelFingerprint || raw.modelFingerprint !== row.model_fingerprint) {
    throw new ControlError(503, "Release integrity failure; restore verified data before upgrading");
  }
  const fields = ["version", "contract", "llm", "modelFingerprint", "taskFingerprint", "tasks",
    ...(raw.contract === "management-part-2" ? ["prompts", "codeTaskFingerprint"] : [])].sort();
  if (canonical(Object.keys(raw).sort()) !== canonical(fields) ||
      (raw.contract === "management-part-2" && (!raw.prompts || !/^[a-f0-9]{64}$/.test(raw.codeTaskFingerprint)))) {
    throw new ControlError(503, "Unknown historical release shape");
  }
  return raw;
}

function migrateRegistry(raw:unknown){
 const config=RegistryConfig.parse(raw);
 if(config.models.some(m=>m.alias!=="graph_relations"&&m.fallback.includes("graph_relations")))throw new ControlError(409,"Retired Abstractor route is used as a fallback; resolve explicitly before upgrade");
 return {...config,models:config.models.filter(m=>m.alias!=="graph_relations")};
}

/** Runs during the fenced maintenance window. Insert + pointer + draft + audit are atomic.
 * A failed transaction never leaves a prepared orphan or an ambiguous pointer.
 */
export async function upgradeRelease(store: ControlStore, baseline: unknown) {
  return store.transaction(async client => {
    if (!(await client.query("SELECT (closed AND jobs_closed) AS closed FROM hermes_agui_runtime.deployment_fence WHERE singleton")).rows[0]?.closed) {
      throw new ControlError(503, "Release deployment requires a closed maintenance fence");
    }
    const prior = (await client.query(`SELECT r.*,a.generation FROM hermes_agui_runtime.llm_active_release a
      JOIN hermes_agui_runtime.llm_releases r USING(scope,release_id) WHERE a.scope=$1`, [store.policy.scope])).rows[0];
    if (!prior) {
      // Bootstrap has the same advisory lock, but needs its own transaction.
      return { status: "EMPTY" as const };
    }
    const raw = historical(prior);
    const activePromptMigration = migratePromptOverrides(raw.prompts ?? {});
    const next = candidate(migrateRegistry(raw.llm), store.policy, activePromptMigration.prompts);
    const draft = (await client.query(`SELECT * FROM hermes_agui_runtime.llm_drafts WHERE scope=$1`, [store.policy.scope])).rows[0];
    if (!draft) throw new ControlError(503, "Active release has no draft; restore verified state");
    if (hash(next) === prior.release_fingerprint) {
      verifySnapshot(raw, prior.release_fingerprint, store.policy);
      return { status: "CURRENT" as const, release_id: prior.release_id, removedKeys: [] as string[], migratedKeys: [] as Array<{ from: string; to: string }> };
    }
    const pinned=await client.query("SELECT 1 FROM hermes_agui_runtime.graph_jobs WHERE state IN ('pending','running','needs_review','failed') LIMIT 1");
    if(pinned.rowCount)throw new ControlError(409,"Drain incompatible pinned Graph jobs before upgrading the release; historical pins are immutable");
    // Preserve unpublished edits too; migrate renamed task keys, drop retired keys, fail-fast on conflict.
    const draftPromptMigration = migratePromptOverrides(draft.prompts ?? {});
    const nextDraft = candidate(migrateRegistry(draft.config), store.policy, draftPromptMigration.prompts);
    if (!promptRegression().passed) throw new ControlError(422, "Upgrade prompt safety regression failed");
    const id = `release-upgrade-${hash({ parent: prior.release_id, snapshot: next })}`;
    await store.insert(client, next, "system:deployment", "Release contract upgrade", prior.release_id, id);
    await client.query(`UPDATE hermes_agui_runtime.llm_active_release SET release_id=$1,generation=generation+1,
      updated_by='system:deployment',updated_at=clock_timestamp() WHERE scope=$2`, [id, store.policy.scope]);
    await client.query(`UPDATE hermes_agui_runtime.llm_drafts SET config=$1,prompts=$2,revision=revision+1,
      updated_by='system:deployment',updated_at=clock_timestamp() WHERE scope=$3`, [nextDraft.llm, nextDraft.prompts, store.policy.scope]);
    await store.audit(client, "publish", "system:deployment", "Release contract upgrade", prior.release_id, id);
    const removedKeys = [...new Set([...activePromptMigration.removedKeys, ...draftPromptMigration.removedKeys])].sort();
    return { status: "UPGRADED" as const, release_id: id, parent: prior.release_id, removedKeys, migratedKeys: activePromptMigration.migratedKeys };
  }).then(async result => {
    if (result.status !== "EMPTY") return result;
    const initialized = await store.bootstrap(baseline, "system:deployment", true);
    return { status: initialized.applied ? "BOOTSTRAPPED" as const : "CURRENT" as const, release_id: (await store.active()).release_id, removedKeys: [] as string[], migratedKeys: [] as Array<{ from: string; to: string }> };
  });
}
