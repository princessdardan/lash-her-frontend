// Pipe this module into node --input-type=module in the exact running API or
// worker container. The module imports the caller's normal Drizzle factory.
import { sql } from "drizzle-orm";
import { createDatabaseConnection } from "./dist/db/client.js";

const callers = {
  "course-api": ["course", "172.29.60.11"],
  "course-publisher": ["course", "172.29.60.12"],
  "course-snapshot": ["course", "172.29.60.13"],
  "community-api": ["community", "172.29.60.14"],
  "community-worker": ["community", "172.29.60.15"],
};
const [service, peer] = callers[process.argv[2]] ?? [];
const target = `lash_her_${service}_production`;

let connection;
try {
  const url = new URL(process.env.PROD_DATABASE_URL);
  if (!service || url.hostname !== "postgres.production.lashher.internal"
      || (url.port && url.port !== "5432") || url.pathname !== `/${target}`
      || url.username !== `${target}_runtime` || url.search !== "?sslmode=verify-full") {
    throw new Error();
  }
  connection = createDatabaseConnection();
  const verified = await connection.db.transaction(async (tx) => {
    const { rows: [record] } = await tx.execute(sql`
      SELECT current_database() = ${target}
        AND current_user = ${`${target}_runtime`}
        AND current_setting('server_version_num')::int / 10000 = 18
        AND current_setting('transaction_read_only') = 'on'
        AND inet_client_addr() = ${peer}::inet
        AND (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS verified
    `);
    return record?.verified === true;
  }, { accessMode: "read only" });
  if (!verified) throw new Error();
  console.log(JSON.stringify({ caller: process.argv[2], database: target, verifiedTls: true }));
} catch {
  console.error("PRODUCTION_POSTGRES_CALLER_PROBE_FAILED");
  process.exitCode = 1;
} finally {
  await connection?.close();
}
