/** Preparation-only credential generation. No credential payload is logged or returned to CI. */
import { Pool, type PoolClient } from "pg";
import { randomBytes } from "node:crypto";
import { GoogleAuth } from "google-auth-library";
import { z } from "zod";
import { LEGACY_ROLES } from "./provision-clean";
import { credentialURL } from "./clean-reset";
import { diagnostic } from "./deployment-diagnostics";

const role=z.enum(LEGACY_ROLES);
const Request=z.object({operation:z.string().regex(/^[0-9]{1,20}$/),project:z.literal("copilotkit-agui"),
  instance:z.string().regex(/^copilotkit-agui:asia-east1:[a-z][a-z0-9-]+$/),bucket:z.string().regex(/^[a-z0-9._-]+$/),
  object:z.string().regex(/^deployment-journal\/credentials\/[0-9]+\.json$/),configHash:z.string().regex(/^[a-f0-9]{64}$/),
  secrets:z.record(role,z.string().regex(/^[a-zA-Z0-9_-]+$/)),
  old:z.array(z.object({env:z.string().regex(/^AGUI_OLD_[A-Z]+_URL$/),role:z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),name:z.string(),version:z.string().regex(/^[1-9][0-9]*$/)}).strict()).min(1),
}).strict();
export type CredentialRequest=z.infer<typeof Request>;
export const generationRole=(logical:string,operation:string)=>`hg_${logical.slice(7)}_${operation}`;

/** Install once with a temporary security administrator, then revoke it. The caller
 * receives no general CREATEROLE: only these fixed capabilities can be delegated.
 */
export async function installCredentialFunctions(client:PoolClient, preparationOwner:string) {
  if(!/^[a-z][a-z0-9_]{0,62}$/.test(preparationOwner) || LEGACY_ROLES.includes(preparationOwner as typeof LEGACY_ROLES[number])) throw new Error("Invalid preparation owner");
  await client.query("CREATE SCHEMA IF NOT EXISTS hermes_deployment; REVOKE ALL ON SCHEMA hermes_deployment FROM PUBLIC");
  await client.query("CREATE TABLE IF NOT EXISTS hermes_deployment.logins(logical text NOT NULL,operation text NOT NULL,login text PRIMARY KEY,UNIQUE(logical,operation))");
  await client.query(`CREATE OR REPLACE FUNCTION hermes_deployment.prepare_login(logical text,operation text,password text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
    #variable_conflict use_variable
    DECLARE login text; capability oid;
    BEGIN
      IF logical<>ALL(ARRAY['hermes_host','hermes_runtime','hermes_llm_admin','hermes_llm_runtime','hermes_llm_reader','hermes_llm_host_reader']) OR
        operation !~ '^[0-9]{1,20}$' OR password !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'Invalid credential generation'; END IF;
      SELECT oid INTO capability FROM pg_roles WHERE rolname=logical AND NOT rolsuper AND NOT rolcreaterole AND NOT rolbypassrls AND NOT rolcreatedb;
      IF capability IS NULL OR EXISTS(SELECT 1 FROM pg_namespace WHERE nspowner=capability) THEN RAISE EXCEPTION 'Untrusted application capability'; END IF;
      login:='hg_'||substring(logical FROM 8)||'_'||operation;
      IF NOT EXISTS(SELECT 1 FROM hermes_deployment.logins l WHERE l.login=login) THEN
        IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=login) THEN RAISE EXCEPTION 'Unregistered generation login'; END IF;
        EXECUTE format('CREATE ROLE %I NOLOGIN INHERIT',login);
        INSERT INTO hermes_deployment.logins VALUES(logical,operation,login);
        EXECUTE format('GRANT %I TO %I',logical,login);
      END IF;
      IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=login AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls)) OR
        EXISTS(SELECT 1 FROM pg_namespace WHERE nspowner=(SELECT oid FROM pg_roles WHERE rolname=login)) OR
        NOT pg_has_role(login,logical,'MEMBER') THEN RAISE EXCEPTION 'Generation role authority drift'; END IF;
      IF EXISTS(SELECT 1 FROM pg_stat_activity WHERE usename=login) THEN RAISE EXCEPTION 'Generation login has active sessions'; END IF;
      EXECUTE format('ALTER ROLE %I LOGIN PASSWORD %L',login,password);
      RETURN login;
    END $fn$`);
  await client.query(`CREATE OR REPLACE FUNCTION hermes_deployment.isolate_generation(requested text[],operation text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
    #variable_conflict use_variable
    DECLARE target text; id oid;
    BEGIN
      IF requested IS NULL OR cardinality(requested)=0 THEN RAISE EXCEPTION 'Old login inventory required'; END IF;
      FOREACH target IN ARRAY requested LOOP
        SELECT oid INTO id FROM pg_roles WHERE rolname=target AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolbypassrls;
        IF id IS NULL OR EXISTS(SELECT 1 FROM pg_namespace WHERE nspowner=id) OR
          NOT (target=ANY(ARRAY['hermes_host','hermes_runtime','hermes_llm_admin','hermes_llm_runtime','hermes_llm_reader','hermes_llm_host_reader',
          'hermes_host_clean','hermes_runtime_clean','hermes_llm_admin_clean','hermes_llm_runtime_clean','hermes_llm_reader_clean','hermes_llm_host_reader_clean']) OR
          EXISTS(SELECT 1 FROM hermes_deployment.logins WHERE login=target)) THEN RAISE EXCEPTION 'Untrusted old login'; END IF;
        EXECUTE format('ALTER ROLE %I NOLOGIN',target);
      END LOOP;
      PERFORM pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=ANY(requested) AND pid<>pg_backend_pid();
      IF EXISTS(SELECT 1 FROM pg_roles p JOIN pg_roles c ON c.rolname=ANY(ARRAY['hermes_host','hermes_runtime','hermes_llm_admin','hermes_llm_runtime','hermes_llm_reader','hermes_llm_host_reader'])
        WHERE p.rolcanlogin AND NOT p.rolsuper AND p.rolname<>current_user AND pg_has_role(p.oid,c.oid,'MEMBER') AND NOT(p.rolname=ANY(requested))
        AND NOT EXISTS(SELECT 1 FROM hermes_deployment.logins l WHERE l.login=p.rolname AND l.operation=operation)) THEN RAISE EXCEPTION 'Unknown application alias'; END IF;
    END $fn$`);
  for(const fn of ["prepare_login(text,text,text)","isolate_generation(text[],text)"]) {
    await client.query(`REVOKE ALL ON FUNCTION hermes_deployment.${fn} FROM PUBLIC`);
    await client.query(`GRANT EXECUTE ON FUNCTION hermes_deployment.${fn} TO ${preparationOwner}`);
  }
  await client.query(`GRANT USAGE ON SCHEMA hermes_deployment TO ${preparationOwner}`);
}

interface Receipt {operation:string;configHash:string;roles:Record<string,string>;versions:Record<string,{name:string;version:string}>;intents:string[]}
async function prepareRole(client:PoolClient,cloud:Awaited<ReturnType<GoogleAuth["getClient"]>>,request:CredentialRequest,
  receipt:Receipt,logical:typeof LEGACY_ROLES[number],save:()=>Promise<void>,stage:(value:string,logical?:string)=>void) {
  const login=generationRole(logical,request.operation);
  const secret=request.secrets[logical];
  if(!secret)throw new Error("Missing generation Secret");
  const base=`https://secretmanager.googleapis.com/v1/projects/${request.project}/secrets/${secret}`;
  // Reconcile an addVersion receipt lost after success. Only this isolated generation is read.
  let stored:{name:string;payload:{data:string}}|undefined;
  stage("secret_read",logical);
  try {stored=(await cloud.request<{name:string;payload:{data:string}}>({url:base+`/versions/${receipt.versions[logical]?.version??"latest"}:access`})).data;}
  catch(error){if((error as {response?:{status:number}}).response?.status!==404)throw error;}
  if(stored) {
    const value=Buffer.from(stored.payload.data,"base64").toString("utf8"),url=credentialURL(value);
    if(decodeURIComponent(url.username)!==login || url.pathname!=="/hermes" || url.searchParams.get("host")!==`/cloudsql/${request.instance}`) throw new Error("Generation credential target mismatch");
    const verify=new Pool({connectionString:value,max:1,connectionTimeoutMillis:5000});
    stage("verify_new_login",logical);
    try {await verify.query("SELECT 1");}finally{await verify.end();}
    receipt.roles[logical]=login;receipt.versions[logical]={name:secret,version:stored.name.split("/").at(-1)!};await save();return;
  }
  if(receipt.versions[logical]) throw new Error("Committed credential is missing");
  receipt.intents.push(logical);await save();
  const password=randomBytes(32).toString("hex");
  stage("prepare_login",logical);
  const actual=(await client.query("SELECT hermes_deployment.prepare_login($1,$2,$3) AS login",[logical,request.operation,password])).rows[0].login;
  if(actual!==login) throw new Error("Generation login mismatch");
  const url=new URL(`postgresql://${login}:${password}@localhost/hermes`);url.searchParams.set("host",`/cloudsql/${request.instance}`);
  stage("secret_add_version",logical);
  const result=await cloud.request<{name:string}>({url:base+":addVersion",method:"POST",data:{payload:{data:Buffer.from(url.href).toString("base64")}}});
  receipt.roles[logical]=login;receipt.versions[logical]={name:secret,version:result.data.name.split("/").at(-1)!};await save();
  stage("verify_new_login",logical);
  const verify=new Pool({connectionString:url.href,max:1,connectionTimeoutMillis:5000});
  try {await verify.query("SELECT 1");}finally{await verify.end();}
}

function validateOldCredential(old:CredentialRequest["old"][number],instance:string) {
  let usernameMatch=false,databaseMatch=false,socketMatch=false;
  try {
    const url=credentialURL(process.env[old.env]??"");
    usernameMatch=decodeURIComponent(url.username)===old.role;
    databaseMatch=url.pathname==="/hermes";
    socketMatch=url.searchParams.get("host")===`/cloudsql/${instance}`;
  } catch {
    // Malformed URLs also report only the inventory key and safe booleans.
  }
  if(!usernameMatch || !databaseMatch || !socketMatch) {
    console.error(JSON.stringify({event:"old_credential_inventory_failed",credentialEnv:old.env,usernameMatch,databaseMatch,socketMatch}));
    throw new Error("Old credential inventory mismatch");
  }
}

export async function prepareCredentials(raw:unknown) {
  let current="validate_request",logicalRole:string|undefined;
  const stage=(value:string,logical?:string)=>{current=value;logicalRole=logical;console.log(JSON.stringify({event:"credential_preparation_progress",stage:value,logicalRole:logical??null}));};
  stage(current);
  try {
  const request=Request.parse(typeof raw==="string"?JSON.parse(raw):raw);
  if(Object.keys(request.secrets).sort().join()!==[...LEGACY_ROLES].sort().join() || request.object!==`deployment-journal/credentials/${request.operation}.json`) throw new Error("Credential inventory mismatch");
  stage("google_auth");
  const cloud=await new GoogleAuth({scopes:["https://www.googleapis.com/auth/cloud-platform"]}).getClient();
  stage("validate_database_url");
  const connectionString=process.env.AGUI_HOST_DATABASE_URL;
  if(!connectionString) throw new Error("Preparation owner required");
  const owner=credentialURL(connectionString);
  if(owner.pathname!=="/hermes" || owner.searchParams.get("host")!==`/cloudsql/${request.instance}`) throw new Error("Owner target mismatch");
  stage("postgres_connect");
  const pool=new Pool({connectionString,max:1});
  try {
  const client=await pool.connect();
  const objectURL=`https://storage.googleapis.com/storage/v1/b/${request.bucket}/o/${encodeURIComponent(request.object)}`;
  let generation="0";
  let receipt:Receipt={operation:request.operation,configHash:request.configHash,roles:{},versions:{},intents:[]};
  async function save() {
    stage("receipt_write",logicalRole);
    const result=await cloud.request<{generation:string}>({url:`https://storage.googleapis.com/upload/storage/v1/b/${request.bucket}/o`,method:"POST",
      params:{uploadType:"media",name:request.object,ifGenerationMatch:generation},headers:{"Content-Type":"application/json"},data:JSON.stringify(receipt)});
    generation=result.data.generation;
  }
  try {
    stage("advisory_lock");
    if(!(await client.query("SELECT pg_try_advisory_lock(92017099) AS locked")).rows[0].locked) throw new Error("Concurrent credential preparation");
    try {
      stage("receipt_read");
      const prior=await cloud.request<Receipt>({url:objectURL,params:{alt:"media"}});
      receipt=prior.data;generation=String(prior.headers.get("x-goog-generation"));
      if(!/^[1-9][0-9]*$/.test(generation) || receipt.operation!==request.operation || receipt.configHash!==request.configHash) throw new Error("Credential receipt mismatch");
    } catch(error) {if((error as {response?:{status:number}}).response?.status!==404)throw error;}
    stage("validate_old_credentials");
    for(const old of request.old) validateOldCredential(old,request.instance);
    await save();
    stage("isolate_generation");
    await client.query("SELECT hermes_deployment.isolate_generation($1::text[],$2)",[[...new Set(request.old.map(c=>c.role))],request.operation]);
    for(const logical of LEGACY_ROLES) await prepareRole(client,cloud,request,receipt,logical,save,stage);
    stage("completed");
    return {status:"CREDENTIALS_PREPARED",operation:request.operation};
  } finally {client.release(true);}
  } finally {await pool.end();}
  } catch(error) {
    console.error(JSON.stringify(diagnostic(error,"credential_preparation_failed",current,logicalRole)));
    throw error;
  }
}
if(process.argv[1]?.endsWith("deployment-credentials.ts")) prepareCredentials(process.env.DEPLOYMENT_CREDENTIAL_REQUEST??"null")
  .then(result=>console.log(JSON.stringify(result)))
  .catch(()=>{process.exitCode=1;});
