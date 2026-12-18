// Runs inside the exact reviewed migration image on the disposable database
// network. No production hostname, role, provider credential or route is used.
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Client } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

const migrationRole = "fixture_migration", runtimeRole = "fixture_runtime";
const services = ["frontend", "course", "community"];
const digest = value => createHash("sha256").update(value).digest("hex");
const demand = (condition, message) => { if (!condition) throw new Error(message); };

export function nativeFixtureDatabase(env, service) {
  const database = `lash_her_${service}_p1_test`;
  const url = new URL(env.TEST_DATABASE_URL);
  demand(services.includes(service) && env.NODE_ENV === "test" && env.OWNED_RECOVERY_FIXTURE === "1" &&
    url.protocol === "postgresql:" && url.hostname === "postgres" && url.port === "5432" && url.pathname === `/${database}` &&
    url.username === migrationRole && /^[a-f0-9]{64}$/u.test(url.password) && url.search === "?sslmode=disable",
  "Owned native PostgreSQL target required");
  return { database, url };
}

export async function rehearseNativeMigration(client, database, { prepare, verifyRuntimeRole, readCatalog, apply, service }) {
  const identity = async () => {
    const { rows: [row] } = await client.query(`SELECT current_database() AS database, current_user AS user,
      current_setting('server_version_num')::int / 10000 AS major,
      current_setting('transaction_read_only') AS read_only,
      (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS superuser,
      (SELECT relname FROM pg_class WHERE relnamespace='drizzle'::regnamespace AND relname='__drizzle_migrations') IS NOT NULL AS journal`);
    return row;
  };
  const { rows: [before] } = await client.query(`SELECT current_database() AS database, current_user AS user,
    current_setting('server_version_num')::int / 10000 AS major,
    (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS superuser,
    (SELECT count(*)::int FROM pg_tables WHERE schemaname='public') AS tables,
    to_regnamespace('drizzle') IS NULL AS empty_journal`);
  demand(before.database === database && before.user === migrationRole && before.major === 18 &&
    before.superuser === false && before.tables === 0 && before.empty_journal === true, "Disposable PostgreSQL must be empty and role-scoped");
  const artifact = await prepare();
  demand(Array.isArray(artifact.entries) && artifact.entries.length > 0 &&
    artifact.entries.every(row => /^[a-f0-9]{64}$/u.test(row.hash) && Number.isSafeInteger(row.when)),
  "Native migration artifact refused");
  await verifyRuntimeRole(false);
  await apply();
  await client.query("BEGIN READ ONLY");
  try {
    const current = await identity();
    demand(current.database === database && current.user === migrationRole && current.major === 18 &&
      current.read_only === "on" && current.superuser === false && current.journal === true, "Native postflight target changed");
    const { rows } = await client.query("SELECT hash,created_at::text FROM drizzle.__drizzle_migrations ORDER BY id");
    demand(rows.length === artifact.entries.length && rows.every((row, i) =>
      row.hash === artifact.entries[i].hash && String(artifact.entries[i].when) === row.created_at), "Native migration journal differs");
    await verifyRuntimeRole(true);
    const identityField = service === "frontend" ? "sqlArtifactSha256" : "artifactSha256";
    const versionField = service === "frontend" ? "version" : "schemaVersion";
    const catalog = await readCatalog(client);
    demand(catalog?.relations?.length > 0 && catalog.columns?.length > 0, "Native PostgreSQL schema catalog missing");
    const baseline = { [versionField]: 1, serverMajor: 18, [identityField]: artifact.sha256, catalog };
    const baselineBytes = service === "frontend" ? JSON.stringify(baseline) : JSON.stringify(baseline, null, 2) + "\n";
    return { status: "OWNED_PUBLISHED_SQL_APPLIED_ONCE", database, applied: rows.length,
      native: { version: 1, status: "native-disposable-verified", serverMajor: 18, artifactSha256: artifact.sha256,
        journalSha256: digest(JSON.stringify(rows.map(row => [row.hash, row.created_at]))),
        schemaBaselineSha256: digest(baselineBytes), runtimeRoleVerified: true, readOnlyPostflight: true } };
  } finally { await client.query("ROLLBACK"); }
}

async function main(env) {
  const service = env.EPHEMERAL_NATIVE_MIGRATION_SERVICE;
  const { database, url } = nativeFixtureDatabase(env, service);
  const client = new Client({ connectionString: url.toString(), connectionTimeoutMillis: 5000, statement_timeout: 120_000, lock_timeout: 5000 });
  await client.connect();
  try {
    const apply = () => migrate(drizzle(client), { migrationsFolder: "/app/drizzle" });
    let operations;
    if (service === "frontend") {
      const { frontendMigrationArtifact, verifyRuntime } = await import("/app/ops/platform/frontend-migration.mjs");
      const { verifyPackagedFrontendSource } = await import("/app/ops/platform/frontend-image-source.mjs");
      const { readMigrationCatalog } = await import("/app/ops/platform/frontend-schema.mjs");
      demand(verifyPackagedFrontendSource("/app").commit === env.EPHEMERAL_FRONTEND_COMMIT, "Frontend migration image source differs");
      operations = {
        prepare: () => {
          const artifact = frontendMigrationArtifact("/app");
          return { sha256: artifact.sqlArtifactSha256, entries: artifact.manifest.entries.map(({ hash, folderMillis }) => ({ hash, when: folderMillis })) };
        },
        verifyRuntimeRole: after => verifyRuntime(client, { runtimeRole, user: migrationRole }, after),
        readCatalog: readMigrationCatalog,
      };
    } else {
      const { loadMigrationArtifact } = await import("/app/dist-migration/src/db/migration-lineage.js");
      const { verifyOperatorRoles } = await import("/app/dist-migration/src/db/operator-migration.js");
      const { readMigrationCatalog } = await import("/app/dist-migration/src/db/migration-schema.js");
      const packageName = `lash-her-${service}-api`;
      operations = {
        prepare: () => {
          const artifact = loadMigrationArtifact("/app/drizzle", packageName);
          return { sha256: artifact.artifactSha256, entries: artifact.entries };
        },
        verifyRuntimeRole: after => verifyOperatorRoles(client, migrationRole, runtimeRole, after, { service: packageName, environment: "staging" }),
        readCatalog: readMigrationCatalog,
      };
    }
    const result = await rehearseNativeMigration(client, database, { ...operations, apply, service });
    process.stdout.write(JSON.stringify(result) + "\n");
  } finally { await client.end(); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { await main(process.env); }
  catch { process.stderr.write("Native disposable migration verification refused\n"); process.exitCode = 1; }
}
