import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { assertAppliedMigrationLineage, buildExpectedPrivateDbMigrationLineage } from "../../src/lib/private-db/migration-lineage.ts";

const services = ["frontend", "course", "community"];
const neonHost = "ep-morning-shadow-aqyf179j.c-8.us-east-1.aws.neon.tech";
const productionSystem = "7711592703488815152";
const hash = (input) => createHash("sha256").update(input).digest("hex");
const ident = (name) => `"${name.replaceAll('"', '""')}"`;
const qualified = ({ schema, name }) => `${ident(schema)}.${ident(name)}`;
const demand = (condition, message) => { if (!condition) throw new Error(message); };
const settings = "-c timezone=UTC -c datestyle=ISO,YMD -c intervalstyle=postgres -c extra_float_digits=3 -c bytea_output=hex";
const sourceOptions = settings + " -c default_transaction_read_only=on -c lock_timeout=5000";
const runEnv = { PATH: process.env.PATH, LC_ALL: "C" };

function tlsConnection(variable, expected) {
  const url = new URL(process.env[variable] ?? "invalid:");
  const config = {
    host: url.hostname, port: Number(url.port || 5432), database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
  };
  demand(["postgres:", "postgresql:"].includes(url.protocol) && !url.hash
    && config.host === expected.host && config.port === expected.port && config.database === expected.database
    && config.user === expected.user && config.password && !config.host.includes("-pooler")
    && [...url.searchParams].every(([key, value]) => (key === "sslmode" && ["require", "verify-full"].includes(value))
      || (key === "channel_binding" && value === "require"))
    && url.searchParams.getAll("sslmode").length <= 1 && url.searchParams.getAll("channel_binding").length <= 1,
  "Source connection identity refused");
  const ca = process.env.P600_SOURCE_CA_FILE;
  return { ...config, ssl: { rejectUnauthorized: true, servername: config.host, ...(ca ? { ca: readFileSync(ca) } : {}) },
    enableChannelBinding: true };
}

function start(command, args, connection, options, mode) {
  const { host, port, database, user, password } = connection;
  const tls = connection.ssl ? { PGSSLMODE: "verify-full", PGSSLROOTCERT: process.env.P600_SOURCE_CA_FILE ?? "system",
    PGCHANNELBINDING: "require" } : { PGSSLMODE: "disable" };
  const child = spawn(command, args, {
    env: { ...runEnv, ...tls, PGHOST: host, PGPORT: String(port), PGDATABASE: database, PGUSER: user,
      PGPASSWORD: password ?? "", PGPASSFILE: "/nonexistent/lash-her-pgpass", PGCONNECT_TIMEOUT: "8", PGOPTIONS: options,
      PGAPPNAME: "lash-her-production-copy" },
    stdio: mode,
  });
  const done = new Promise((resolve, reject) => {
    child.once("error", () => reject(new Error(`${command} unavailable`)));
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`${command} failed`)));
  });
  return { child, done };
}

async function transfer(source, target, snapshot, owner) {
  const dump = start("pg_dump", ["--no-password", "--format=custom", "--no-owner", "--no-acl", "--snapshot", snapshot],
    source, sourceOptions, ["ignore", "pipe", "ignore"]);
  const restore = start("pg_restore", ["--no-password", "--single-transaction", "--no-owner", "--no-acl",
    "--no-tablespaces", "--dbname", target.database, ...(owner ? ["--role", owner] : [])], target, settings,
    ["pipe", "ignore", "ignore"]);
  restore.child.stdin.on("error", () => dump.child.kill());
  dump.child.stdout.pipe(restore.child.stdin);
  try {
    await Promise.all([dump.done, restore.done]);
  } catch (error) {
    dump.child.kill();
    restore.child.kill();
    await Promise.allSettled([dump.done, restore.done]);
    throw error;
  }
}

async function readIdentity(client) {
  return (await client.query(`SELECT d.oid::text,d.datname,d.datallowconn,session_user AS login,
    current_setting('server_version_num')::int / 10000 AS major, pg_is_in_recovery() AS recovery
    FROM pg_database d WHERE d.datname=current_database()`)).rows[0];
}

async function verifySourceFence(client, source) {
  // Required for final copy. An observer and pg_dump use the sole surviving
  // login. PostgreSQL provider administrators remain in the control-plane fence.
  const { rows: [state] } = await client.query(`SELECT
    ARRAY(SELECT rolname FROM pg_roles WHERE rolcanlogin AND NOT rolsuper
      AND has_database_privilege(oid,current_database(),'CONNECT') ORDER BY rolname) AS logins,
    (SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database()
      AND pid<>pg_backend_pid() AND backend_type <> 'autovacuum worker') AS sessions,
    (SELECT count(*)::int FROM pg_prepared_xacts WHERE database=current_database()) AS prepared,
    (SELECT count(*)::int FROM pg_subscription WHERE subdbid=(SELECT oid FROM pg_database WHERE datname=current_database())
      AND subenabled) AS subscriptions`);
  demand(isDeepStrictEqual(state.logins, [source.user]) && !state.sessions && !state.prepared && !state.subscriptions,
    "Source needs a committed login fence and zero remaining sessions, prepared transactions and subscriptions");
}

async function verifyFrontendLeases(client) {
  const { rows } = await client.query(`SELECT table_schema AS schema, table_name AS name, column_name AS column
    FROM information_schema.columns WHERE table_schema='public' AND data_type='timestamp with time zone'
      AND column_name ~ '(^lease_expires_at$|_lease_expires_at$|_claimed_until$)'`);
  demand(rows.length > 0, "Frontend lease inventory missing");
  for (const lease of rows) {
    const { rows: [check] } = await client.query(`SELECT EXISTS (
      SELECT FROM ${qualified(lease)} WHERE ${ident(lease.column)} > clock_timestamp()) AS active`);
    demand(!check.active, "Source still has active frontend leases");
  }
}

async function inventory(client) {
  const { rows } = await client.query(`SELECT n.nspname AS schema,c.relname AS name,c.relkind AS kind
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_%'
      AND c.relkind IN ('r','S','f','m')
    ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"`);
  const tables = {};
  let total = 0n;
  for (const relation of rows) {
    const key = qualified(relation);
    demand(relation.kind !== "f", "Foreign tables need an explicit data transfer");
    if (relation.kind === "S") {
      tables[key] = (await client.query(`SELECT last_value::text,is_called FROM ${key}`)).rows[0];
      continue;
    }
    if (relation.kind === "m") continue; // Rebuilt by pg_restore from its source tables.
    const digest = createHash("sha256");
    let count = 0n;
    await client.query(`DECLARE copy_rows NO SCROLL CURSOR FOR SELECT
      encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') COLLATE "C" AS digest
      FROM ONLY ${key} t ORDER BY 1`);
    try {
      while (true) {
        const batch = (await client.query("FETCH FORWARD 1024 FROM copy_rows")).rows;
        if (!batch.length) break;
        for (const row of batch) digest.update(row.digest);
        count += BigInt(batch.length);
      }
    } finally {
      await client.query("CLOSE copy_rows");
    }
    total += count;
    tables[key] = { count: count.toString(), digest: digest.digest("hex") };
  }
  // Large objects are not part of the application schema. Refuse an
  // unverified transfer if the source contains them.
  demand(!(await client.query("SELECT EXISTS (SELECT FROM pg_largeobject_metadata) AS present")).rows[0].present,
    "Large objects need an explicit data transfer");
  return { tables, total: total.toString() };
}

async function checkLineage(client, service, candidateRoot) {
  const folder = join(candidateRoot, "drizzle");
  const journal = JSON.parse(readFileSync(join(folder, "meta/_journal.json"), "utf8"));
  const migrations = readMigrationFiles({ migrationsFolder: folder }).map((migration, index) => ({
    ...migration, tag: journal.entries[index].tag,
  }));
  const { rows } = await client.query("SELECT id,hash,created_at FROM drizzle.__drizzle_migrations ORDER BY created_at,id");
  let latest;
  if (service === "frontend") {
    latest = assertAppliedMigrationLineage(buildExpectedPrivateDbMigrationLineage(migrations), rows);
  } else {
    demand(rows.length > 0 && rows.length <= migrations.length && rows.every((row, index) =>
      row.hash === migrations[index].hash && Number(row.created_at) === migrations[index].folderMillis),
    "API migration journal is not an exact reviewed prefix");
    latest = Number(rows.at(-1).created_at);
  }
  return { count: rows.length, digest: hash(JSON.stringify(rows)),
    pending: migrations.filter((entry) => entry.folderMillis > latest).map((entry) => entry.tag) };
}

async function financialAndAccess(client) {
  const payment = await client.query(`SELECT to_jsonb(t) AS financial, to_jsonb(o) AS obligation,
    to_jsonb(c) AS checkout FROM order_payment_transactions t
    JOIN order_payment_obligations o ON o.id=t.obligation_id
    JOIN checkout_orders c ON c.id=o.order_id ORDER BY t.id LIMIT 1`);
  const access = await client.query(`SELECT id,provider_payment_id,provider_status,checkout_token_hash,secret_token_ciphertext
    FROM checkout_orders WHERE provider_payment_id IS NOT NULL AND checkout_token_hash IS NOT NULL
    ORDER BY id LIMIT 1`);
  demand(payment.rowCount === 1 && access.rowCount === 1, "Representative financial and linked checkout access rows required");
  return { payment: hash(JSON.stringify(payment.rows[0])), access: hash(JSON.stringify(access.rows[0])) };
}

async function checkTarget(client, target, service, finalCopy) {
  const identity = await readIdentity(client);
  demand(identity.datname === target.database && identity.login === target.user && !identity.recovery,
    "Destination identity refused");
  if (finalCopy) {
    const { rows: [state] } = await client.query(`SELECT system_identifier::text,
      (SELECT count(*)::int FROM pg_roles WHERE NOT rolcanlogin AND rolname IN ($1,$2)) AS held,
      (SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database()
        AND pid<>pg_backend_pid() AND backend_type <> 'autovacuum worker') AS sessions
      FROM pg_control_system()`, [`lash_her_${service}_production_runtime`, `lash_her_${service}_production_migration`]);
    demand(identity.major === 18 && state.system_identifier === productionSystem && state.held === 2
      && !state.sessions && target.database === `lash_her_${service}_production`, "Held production destination required");
  }
  const { rows: [schema] } = await client.query(`SELECT NOT EXISTS (SELECT FROM pg_namespace
    WHERE nspname NOT IN ('public','information_schema','pg_catalog') AND nspname NOT LIKE 'pg_%')
    AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace)
    AND NOT EXISTS (SELECT FROM pg_proc WHERE pronamespace='public'::regnamespace)
    AND NOT EXISTS (SELECT FROM pg_type WHERE typnamespace='public'::regnamespace) AS empty`);
  demand(schema.empty, "Empty destination required. Review any previous restore before retrying");
}

async function copy({ source, expected, target, service, candidateRoot, finalCopy }) {
  const from = new pg.Client({ ...source, options: sourceOptions, connectionTimeoutMillis: 8000,
    application_name: "lash-her-production-copy", statement_timeout: 300000 });
  const to = new pg.Client({ ...target, options: settings, connectionTimeoutMillis: 8000, statement_timeout: 300000 });
  try {
    await from.connect();
    const identity = await readIdentity(from);
    demand(from.connection.stream.authorized && identity.oid === expected.oid && identity.major === expected.major
      && identity.datname === source.database && identity.login === source.user && !identity.recovery, "Source identity refused");
    await to.connect();
    await checkTarget(to, target, service, finalCopy);
    if (finalCopy) await verifySourceFence(from, source);
    await from.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const snapshot = (await from.query("SELECT pg_export_snapshot() AS id")).rows[0].id;
    if (finalCopy && service === "frontend") await verifyFrontendLeases(from);
    const before = await inventory(from);
    const lineage = await checkLineage(from, service, candidateRoot);
    const samples = service === "frontend" ? await financialAndAccess(from) : null;
    await transfer(source, target, snapshot, finalCopy ? `lash_her_${service}_production_migration` : null);
    await from.query("ROLLBACK");
    if (finalCopy) await verifySourceFence(from, source);
    await to.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const after = await inventory(to);
    demand(isDeepStrictEqual(before, after), "Copied data or sequences differ");
    demand(isDeepStrictEqual(lineage, await checkLineage(to, service, candidateRoot)), "Copied migration lineage differs");
    demand(!samples || isDeepStrictEqual(samples, await financialAndAccess(to)), "Copied financial or access sample differs");
    return { status: finalCopy ? "PRODUCTION_FINAL_COPY_VERIFIED_HELD" : "PRODUCTION_LAUNCH_DATA_RESTORED",
      service, sourceOid: identity.oid, sourceMajor: identity.major, targetMajor: (await readIdentity(to)).major,
      relationsCompared: Object.keys(after.tables).length, rowsCompared: after.total, lineage,
      financialRecordMatched: !!samples, linkedCheckoutAccessMatched: !!samples, writersResumed: false };
  } finally {
    await Promise.allSettled([from.end(), to.end()]);
  }
}

async function main() {
  const [mode, service, candidateRoot, input, confirmation] = process.argv.slice(2);
  demand(services.includes(service) && candidateRoot && input, "Usage: production-db-copy.mjs --witness frontend CANDIDATE_ROOT SOCKET_DIRECTORY | --final-copy SERVICE CANDIDATE_ROOT MANIFEST production/RELEASE_ID");
  const finalCopy = mode === "--final-copy";
  let expected, target;
  if (mode === "--witness" && service === "frontend") {
    const info = lstatSync(input);
    demand(input.startsWith("/") && info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o077) === 0,
      "Private disposable Unix socket directory required");
    expected = { host: neonHost, port: 5432, database: "neondb", user: "neondb_owner", oid: "16391", major: 17 };
    target = { host: input, port: 5432, database: "p600_launch_witness", user: "p600_witness" };
  } else {
    demand(finalCopy, "Copy mode refused");
    const manifestFile = lstatSync(input);
    demand(manifestFile.isFile() && (manifestFile.mode & 0o077) === 0, "Private final-copy manifest required");
    const manifest = JSON.parse(readFileSync(input, "utf8"));
    demand(manifest.environment === "production" && /^[a-z0-9-]{1,64}$/u.test(manifest.releaseId ?? "")
      && confirmation === `production/${manifest.releaseId}`, "Explicit production release confirmation required");
    expected = manifest.sources[service];
    target = { host: "/var/lib/lash-her/production-postgres/maintenance-socket", port: 5432, database: `lash_her_${service}_production`, user: "postgres" };
    demand(expected?.host && expected.oid && Number.isInteger(expected.major) &&
      (service !== "frontend" || (expected.host === neonHost && expected.database === "neondb" && expected.oid === "16391")),
    "Reviewed production source required");
    demand(manifest.restoreWitnessSha256 === hash(readFileSync(join(dirname(input), "launch-restore.json"))),
      "Pinned launch restore evidence required");
  }
  const source = tlsConnection("P600_SOURCE_DATABASE_URL", expected);
  console.log(JSON.stringify(await copy({ source, expected, target, service, candidateRoot, finalCopy }), null, 2));
}

main().catch((error) => { console.error(error.code ?? error.message); process.exitCode = 1; });
