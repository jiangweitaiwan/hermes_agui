/** Disposable administrator entrypoint; not a CI/CD execution path. No reset. */
import { Pool } from "pg";
import { installCredentialFunctions } from "./deployment-credentials";
const url=process.env.AGUI_PROVISION_DATABASE_URL;
const owner=process.env.DEPLOYMENT_PREPARATION_DB_OWNER;
if(!url || !owner) throw new Error("Temporary security administrator and preparation DB owner required");
const pool=new Pool({connectionString:url,max:1});
const client=await pool.connect();
try {
  if((await client.query("SELECT current_database() AS name")).rows[0].name!=="hermes") throw new Error("Existing hermes database required");
  await client.query("BEGIN");
  await installCredentialFunctions(client,owner);
  await client.query("COMMIT");
  console.log(JSON.stringify({status:"INSTALLED",reset:false}));
} catch {await client.query("ROLLBACK");console.error("Credential function installation failed; no reset performed");process.exitCode=1;}
finally {client.release();await pool.end();}
