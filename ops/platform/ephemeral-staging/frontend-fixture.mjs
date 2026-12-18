import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { verifyPackagedFrontendSource } from "./ops/platform/frontend-image-source.mjs";

const database = "lash_her_frontend_p1_test";
const url = new URL(process.env.TEST_DATABASE_URL);
assert.equal(process.env.OWNED_RECOVERY_FIXTURE, "1");
assert.equal(process.env.NODE_ENV, "test");
assert.equal(url.protocol, "postgresql:");
assert.equal(url.hostname, "postgres");
assert.equal(url.port, "5432");
assert.equal(url.pathname, `/${database}`);
assert.equal(url.search, "?sslmode=disable");
assert.match(url.password, /^[a-f0-9]{64}$/u);
assert.equal(verifyPackagedFrontendSource("/app").commit, process.env.EPHEMERAL_FRONTEND_COMMIT);
const pool = new Pool({ connectionString: url.toString(), max: 1 });
try {
  const { rows: [before] } = await pool.query("SELECT current_database() AS name, (SELECT count(*)::int FROM information_schema.tables WHERE table_schema='public') AS tables");
  assert.deepEqual(before, { name: database, tables: 0 });
  const journal = JSON.parse(readFileSync("/app/drizzle/meta/_journal.json", "utf8"));
  await migrate(drizzle(pool), { migrationsFolder: "/app/drizzle" });
  const { rows: [{ count: applied }] } = await pool.query("SELECT count(*)::int FROM drizzle.__drizzle_migrations");
  assert.equal(applied, journal.entries.length);
  process.stdout.write(JSON.stringify({ status: "OWNED_PUBLISHED_SQL_APPLIED_ONCE", database, applied }) + "\n");
} finally {
  await pool.end();
}
