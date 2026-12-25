import { readFileSync } from "node:fs";
import pg from "pg";

/** Makes the journal of one keeper in an empty database. Refuses if there is one already, because it can never be replaced. */
export async function install(databaseUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    if ((await client.query("SELECT 1 FROM pg_namespace WHERE nspname = 'canon_keeper'")).rowCount) throw new Error("This database has a journal already");
    await client.query(`BEGIN;\n${readFileSync(new URL("../schema.sql", import.meta.url), "utf8")}\nCOMMIT;`);
  } finally {
    await client.end();
  }
}
