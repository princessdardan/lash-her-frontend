import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { requireOwnedOperatorTarget, verifyOwnedDatabase } from "./native-operator-job.mjs";

/** Capture a schema baseline from the pinned image on its separate empty
 * rehearsal database. The actual operator runs independently against another
 * empty database, and compares the entire catalog after it applies SQL. */
export async function nativeOperatorReference({ service, url, host, marker, ca, migrationsDirectory, artifact,
  verifyRole, readCatalog }) {
  const target = requireOwnedOperatorTarget(service, url, host, true);
  const password = new URL(url).password;
  const client = new Client({ host, database: target.database, port: target.port, user: target.user, password,
    ssl: { ca: await readFile(ca, "utf8"), rejectUnauthorized: true }, enableChannelBinding: true,
    statement_timeout: 120_000, lock_timeout: 5000, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    await verifyOwnedDatabase(client, target, marker);
    await verifyRole(client, false);
    await migrate(drizzle(client), { migrationsFolder: migrationsDirectory });
    await client.query("BEGIN READ ONLY");
    try {
      const { rows } = await client.query("SELECT hash,created_at::text FROM drizzle.__drizzle_migrations ORDER BY id");
      if (rows.length !== artifact.entries.length || !rows.every((row, i) =>
        row.hash === artifact.entries[i].hash && row.created_at === String(artifact.entries[i].when))) {
        throw new Error("Disposable reference database differs from pinned migration lineage");
      }
      await verifyRole(client, true);
      return await readCatalog(client);
    } finally { await client.query("ROLLBACK"); }
  } finally { await client.end(); }
}
