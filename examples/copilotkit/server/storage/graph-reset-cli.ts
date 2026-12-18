import { Pool } from "pg";
import { resetPostgresGraphDerived } from "./graph-reset";

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const confirmDb = argValue(args, "--confirm-db");
  const confirmPhrase = argValue(args, "--confirm-phrase");
  const databaseUrl = process.env.AGUI_RUNTIME_DATABASE_URL ?? "";
  if (!databaseUrl) throw new Error("AGUI_RUNTIME_DATABASE_URL is required");

  const pool = new Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 5000 });
  try {
    const report = await resetPostgresGraphDerived(pool, { apply, confirmDb, confirmPhrase });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : "Graph-only reset failed");
  process.exitCode = 1;
});
