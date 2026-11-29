/** Historical isolation fixture retained for compatibility tests. CLI provisioning is disabled. */

export const LEGACY_ROLES=["hermes_host","hermes_runtime","hermes_llm_admin","hermes_llm_runtime","hermes_llm_reader","hermes_llm_host_reader"] as const;
export async function provision(client:import("pg").PoolClient, hostOwner:string) {
  if(!/^[a-z][a-z0-9_]{0,62}$/.test(hostOwner)) throw new Error("Invalid Host owner");
  const owner=(await client.query("SELECT current_user AS name")).rows[0].name;
  if(LEGACY_ROLES.includes(owner)) throw new Error("Provisioning identity must be separate from application roles");
  for(const role of LEGACY_ROLES) {
    const prior=(await client.query("SELECT rolsuper,rolcreaterole FROM pg_roles WHERE rolname=$1",[role])).rows[0];
    if(!prior || prior.rolsuper || prior.rolcreaterole) throw new Error("Missing/untrusted legacy role");
    if((await client.query("SELECT 1 FROM pg_namespace WHERE nspowner=(SELECT oid FROM pg_roles WHERE rolname=$1)",[role])).rowCount) throw new Error("Application role owns schemas");
    const next=`${role}_clean`;
    if(!(await client.query("SELECT 1 FROM pg_roles WHERE rolname=$1",[next])).rowCount) await client.query(`CREATE ROLE ${next} NOLOGIN INHERIT`);
    await client.query(`GRANT ${role} TO ${next}`);
  }
  await client.query("CREATE SCHEMA IF NOT EXISTS hermes_deployment");
  await client.query("REVOKE ALL ON SCHEMA hermes_deployment FROM PUBLIC");
  await client.query(`CREATE OR REPLACE FUNCTION hermes_deployment.isolate_old_writers(requested text[]) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
    DECLARE target text;
    BEGIN
      IF requested IS NULL OR (SELECT array_agg(x ORDER BY x) FROM unnest(requested) x) IS DISTINCT FROM
        ARRAY['hermes_host','hermes_llm_admin','hermes_llm_host_reader','hermes_llm_reader','hermes_llm_runtime','hermes_runtime']::text[] THEN
        RAISE EXCEPTION 'Fixed legacy role inventory required';
      END IF;
      FOREACH target IN ARRAY requested LOOP
        IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=target AND (rolsuper OR rolcreaterole)) OR
          EXISTS(SELECT 1 FROM pg_namespace WHERE nspowner=(SELECT oid FROM pg_roles WHERE rolname=target)) THEN
          RAISE EXCEPTION 'Legacy role must not be an owner or administrator';
        END IF;
        EXECUTE format('ALTER ROLE %I NOLOGIN',target);
      END LOOP;
      PERFORM pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=ANY(requested) AND pid<>pg_backend_pid();
    END $fn$`);
  await client.query("REVOKE ALL ON FUNCTION hermes_deployment.isolate_old_writers(text[]) FROM PUBLIC");
  await client.query(`GRANT USAGE ON SCHEMA hermes_deployment TO ${hostOwner}`);
  await client.query(`GRANT EXECUTE ON FUNCTION hermes_deployment.isolate_old_writers(text[]) TO ${hostOwner}`);
}
if(process.argv[1]?.endsWith("provision-clean.ts")) {
  console.error("Deprecated: use install-deployment-credentials.ts once; CI owns generation credentials");
  process.exitCode=2;
}
