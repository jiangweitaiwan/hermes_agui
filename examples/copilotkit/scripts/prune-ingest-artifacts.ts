import { Pool } from "pg";
import { pruneIngestArtifacts } from "../server/graph/artifact-maintenance";
if(!process.env.AGUI_RUNTIME_DATABASE_URL)throw new Error("Runtime database URL required");
const pool=new Pool({connectionString:process.env.AGUI_RUNTIME_DATABASE_URL,max:1});
try{console.log(JSON.stringify(await pruneIngestArtifacts(pool)));}finally{await pool.end();}
