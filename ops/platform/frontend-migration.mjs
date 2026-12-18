import { hasCandidateSourceApproval } from "./source-policy.mjs";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, lstatSync, fstatSync, readSync, realpathSync, openSync, closeSync, writeFileSync, fsyncSync, linkSync, unlinkSync, constants, existsSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Client } from "pg";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { buildExpectedPrivateDbMigrationLineage, assertAppliedMigrationLineage } from "../../src/lib/private-db/migration-lineage.ts";
import { readMigrationCatalog, sameMigrationCatalog } from "./frontend-schema.mjs";
import { assertSourceCheckout } from "./source-checkout.mjs";
import { phase2ContractManifestBinding } from "./release.mjs";
import { verifyPackagedFrontendSource } from "./frontend-image-source.mjs";
import { prepareP407FrontendScope, verifyP407FrontendSession } from "./p407-frontend-bootstrap.mjs";
import { decodeQualificationTargetJson, parseQualificationTargetProfileRef, QualificationTargetProfileError, requireQualificationTargetProfile, resolveQualificationTargetProfile, STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE } from "./qualification-target-profile.mjs";

export const FRONTEND_MIGRATION_LOCK = "lash-her:private-db:migrations";
// hashtext is sign-extended by pg_advisory_lock(bigint). Match both halves,
// including negative hashes, rather than assuming pg_locks.classid is zero.
const HELD_FRONTEND_LOCK = `select exists(select 1 from pg_locks where locktype='advisory'
  and pid=pg_backend_pid() and database=(select oid from pg_database where datname=current_database())
  and classid=((hashtext($1)::bigint >> 32) & 4294967295)::oid
  and objid=(hashtext($1)::bigint & 4294967295)::oid and objsubid=1
  and mode='ExclusiveLock' and granted) as held`;
const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const demand = (ok, code) => { if (!ok) throw new Error(code); };
const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value) && !/^0+$/u.test(value);
const sha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/u.test(value) && !/^0+$/u.test(value);
const safeName = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,63}$/u.test(value);
function profileContext(expected, ...carriers) {
  if (expected === undefined) {
    if (carriers.some(value => value && Object.hasOwn(value, "qualificationTargetProfile"))) throw new QualificationTargetProfileError("QUALIFICATION_TARGET_PROFILE_REFUSED");
    return undefined;
  }
  const selected = requireQualificationTargetProfile(expected, ...carriers), definition = resolveQualificationTargetProfile(selected);
  if (definition.environment !== "staging" || definition.kind !== "existing-staging") throw new QualificationTargetProfileError("QUALIFICATION_TARGET_PROFILE_POLICY_REFUSED");
  return selected;
}

function read(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    demand(info.isFile() && info.size > 0 && info.size <= 2_000_000, "INPUT_FILE_REFUSED");
    const bytes = Buffer.alloc(2_000_001); let length = 0;
    while (length < bytes.length) { const count = readSync(fd, bytes, length, bytes.length - length, null); if (!count) break; length += count; }
    demand(length <= 2_000_000, "INPUT_FILE_REFUSED");
    return bytes.subarray(0, length);
  } finally { closeSync(fd); }
}

export function writeFrontendReceipt(directory, name, value) {
  const path = join(directory, name), temporary = join(directory, `.${name}.${randomUUID()}`);
  let linked = false;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value) + "\n"); fsyncSync(fd);
    linkSync(temporary, path); linked = true;
    const parent = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(parent); } finally { closeSync(parent); }
  } catch (error) {
    if (linked) { try { unlinkSync(path); } catch { /* failed retention remains an error */ } }
    throw error;
  } finally { closeSync(fd); try { unlinkSync(temporary); } catch { /* private temporary file only */ } }
}

export function frontendMigrationArtifact(sourceRoot = root) {
  const folder = join(sourceRoot, "drizzle"), journalBytes = read(join(folder, "meta/_journal.json"));
  const journal = JSON.parse(journalBytes);
  demand(Array.isArray(journal.entries) && journal.entries.length > 0, "SOURCE_JOURNAL_REQUIRED");
  const seen = new Set(); let previous = 0;
  for (const entry of journal.entries) {
    demand(typeof entry.tag === "string" && /^\d{4}_[a-z0-9_]+$/u.test(entry.tag) && !seen.has(entry.tag) &&
      Number.isSafeInteger(entry.when) && entry.when > previous && !lstatSync(join(folder, `${entry.tag}.sql`)).isSymbolicLink(), "SOURCE_JOURNAL_REFUSED");
    seen.add(entry.tag); previous = entry.when;
  }
  demand(readdirSync(folder).filter((name) => name.endsWith(".sql") && !name.endsWith(".down.sql"))
    .every((name) => seen.has(name.slice(0, -4))), "UNJOURNALED_SOURCE_SQL_REFUSED");
  const migrations = readMigrationFiles({ migrationsFolder: folder }).map((migration, index) => {
    demand(migration.folderMillis === journal.entries[index].when, "SOURCE_ORDER_REFUSED");
    return { ...migration, tag: journal.entries[index].tag };
  });
  const manifest = { journalSha256: hash(journalBytes), entries: migrations.map(({ tag, hash, folderMillis }) => ({ tag, hash, folderMillis })) };
  return { migrations, expected: buildExpectedPrivateDbMigrationLineage(migrations), sqlArtifactSha256: hash(JSON.stringify(manifest)), manifest,
    ...(existsSync(join(sourceRoot, "contracts/api-integration/p2-candidate/manifest.json")) ? (() => {
      const { contractPhase, phase2ContractManifestSha256 } = phase2ContractManifestBinding(sourceRoot);
      return { contractPhase, phase2ContractManifestSha256 };
    })() : {}),
    contractManifestSha256: "sha256:" + hash(read(join(sourceRoot, "contracts/api-integration/v1/manifest.json"))) };
}

export function prepareFrontendMigration(candidate, job, baseline, artifact = undefined, expectedProfile = undefined) {
  if (expectedProfile !== undefined) parseQualificationTargetProfileRef(expectedProfile);
  const profile = profileContext(expectedProfile, candidate, candidate?.frontendMigration, job, job?.target);
  if (profile && (candidate?.version !== 3 || job?.version !== 2)) throw new QualificationTargetProfileError("QUALIFICATION_TARGET_PROFILE_REQUIRED");
  demand(!profile || candidate.environment === "staging", "QUALIFICATION_TARGET_PROFILE_POLICY_REFUSED");
  demand(candidate?.version === (profile ? 3 : 2) && candidate.integration?.state === "passed" &&
    hasCandidateSourceApproval(candidate) &&
    candidate.sources?.frontend?.repository === "https://github.com/princessdardan/lash-her-frontend.git" &&
    candidate.sources.frontend.requiredChecks === "passed", "QUALIFIED_CANDIDATE_REQUIRED");
  demand(job?.version === (profile ? 2 : 1) && job.operator === "Dardan" && ["staging", "production"].includes(job.environment) && job.environment === candidate.environment &&
    typeof job.releaseId === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/u.test(job.releaseId) && job.releaseId === candidate.releaseId &&
    sha(job.sourceCommit) && job.sourceCommit === candidate.sources.frontend.commit &&
    job.contractManifestSha256 === candidate.contractManifestSha256, "FRONTEND_RELEASE_BINDING_REFUSED");
  if (artifact === undefined) artifact = frontendMigrationArtifact();
  profileContext(undefined, artifact, baseline);
  demand(job.contractManifestSha256 === artifact.contractManifestSha256, "FRONTEND_RELEASE_BINDING_REFUSED");
  demand(candidate.frontendMigration?.sourceCommit === job.sourceCommit && candidate.frontendMigration.sqlArtifactSha256 === artifact.sqlArtifactSha256 &&
    candidate.frontendMigration.contractManifestSha256 === job.contractManifestSha256, "CANDIDATE_FRONTEND_SQL_BINDING_REQUIRED");
  const bindings = [artifact, candidate, candidate.frontendMigration, job];
  if (bindings.some(value => value.contractPhase !== undefined || value.phase2ContractManifestSha256 !== undefined)) {
    demand(bindings.every(value => value.contractPhase === "p2" && /^sha256:[a-f0-9]{64}$/u.test(value.phase2ContractManifestSha256 ?? "") &&
      !/^sha256:0+$/u.test(value.phase2ContractManifestSha256) && value.phase2ContractManifestSha256 === artifact.phase2ContractManifestSha256),
    "FRONTEND_PHASE2_CONTRACT_BINDING_REQUIRED");
  }
  demand(/^sha256:[a-f0-9]{64}$/u.test(job.migrationImageDigest ?? "") && !/^sha256:0+$/u.test(job.migrationImageDigest) &&
    candidate.artifacts?.frontendMigration?.image === `ghcr.io/princessdardan/lash-her-platform-frontend-migration@${job.migrationImageDigest}`,
  "FRONTEND_MIGRATION_IMAGE_BINDING_REQUIRED");
  const target = job.target;
  demand(typeof target?.host === "string" && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(target.host) && !target.host.includes("-pooler") &&
    safeName(target.database) && safeName(target.user) && safeName(target.runtimeRole) && target.user !== target.runtimeRole &&
    Number.isSafeInteger(target.port) && target.port > 0 && target.port < 65536 && [16, 18].includes(target.serverMajor) &&
    Array.isArray(target.approvedPendingTags) && target.approvedPendingTags.every((tag) => /^\d{4}_[a-z0-9_]+$/u.test(tag)) &&
    typeof target.allowEmptyBootstrap === "boolean" && typeof job.recoveryRef === "string" && /^[A-Za-z0-9_./:-]{1,200}$/u.test(job.recoveryRef), "FRONTEND_TARGET_REFUSED");
  demand(digest(job.sqlArtifactSha256) && job.sqlArtifactSha256 === artifact.sqlArtifactSha256 &&
    digest(job.schemaBaselineSha256) && hash(JSON.stringify(baseline)) === job.schemaBaselineSha256 &&
    candidate.frontendMigration.schemaBaselines?.[target.serverMajor] === job.schemaBaselineSha256 &&
    baseline?.version === 1 && baseline.serverMajor === target.serverMajor && baseline.sqlArtifactSha256 === artifact.sqlArtifactSha256 &&
    ["relations", "columns", "constraints", "indexes", "triggers", "functions", "enums", "sequences", "policies"].every((name) => Array.isArray(baseline.catalog?.[name])), "FRONTEND_SCHEMA_ARTIFACT_REFUSED");
  if (job.environment === "production") {
    const prior = job.stagingVerification;
    demand(prior?.database?.status === "DATABASE_VERIFIED" && prior.database.environment === "staging" && prior.database.service === "frontend" &&
      prior.terminal?.status === "DATABASE_VERIFIED" && prior.database.sourceCommit === job.sourceCommit &&
      prior.database.sqlArtifactSha256 === job.sqlArtifactSha256 && prior.database.contractManifestSha256 === job.contractManifestSha256 &&
      prior.database.migrationImageDigest === job.migrationImageDigest &&
      prior.database.contractPhase === job.contractPhase && prior.database.phase2ContractManifestSha256 === job.phase2ContractManifestSha256 &&
      prior.database.schemaVerified === true && prior.database.runtimeRoleVerified === true &&
      prior.database.schemaBaselineSha256 === job.schemaBaselineSha256 &&
      ["version", "service", "environment", "releaseId", "sourceCommit", "migrationImageDigest", "sqlArtifactSha256", "contractManifestSha256", "schemaBaselineSha256", "target"]
        .every((key) => prior.database[key] !== undefined && isDeepStrictEqual(prior.database[key], prior.terminal[key])) &&
      prior.database.contractPhase === prior.terminal.contractPhase && prior.database.phase2ContractManifestSha256 === prior.terminal.phase2ContractManifestSha256 &&
      prior.database.failureCode === undefined && prior.terminal.failureCode === undefined,
    "EXACT_STAGING_FRONTEND_MIGRATION_REQUIRED");
  }
  return { ...(profile ? { qualificationTargetProfile: profile } : {}), candidate: structuredClone(candidate), job: structuredClone(job), baseline: structuredClone(baseline), artifact };
}

// Derive bindings mechanically from one candidate, maintained target settings
// and the private owned-schema export; never copy an unknown credential field.
export function prepareFrontendMigrationJob(candidate, settings, schemaExport, stagingVerification = undefined, expectedProfile = undefined) {
  if (expectedProfile !== undefined) parseQualificationTargetProfileRef(expectedProfile);
  const profile = profileContext(expectedProfile, candidate, candidate?.frontendMigration, settings,
    ...(stagingVerification === undefined ? [] : [stagingVerification, stagingVerification?.database, stagingVerification?.terminal]));
  if (profile && candidate?.version !== 3) throw new QualificationTargetProfileError("QUALIFICATION_TARGET_PROFILE_REQUIRED");
  demand(candidate?.version === (profile ? 3 : 2) && (!profile || candidate.environment === "staging"), "QUALIFIED_CANDIDATE_REQUIRED");
  demand(schemaExport?.status === "FRONTEND_MIGRATION_OWNED_POSTGRES_PASS" && schemaExport.providerTouched === false &&
    schemaExport.postgresMajor === settings?.serverMajor && schemaExport.schemaBaseline?.serverMajor === settings.serverMajor, "FRONTEND_SCHEMA_EXPORT_REQUIRED");
  if (candidate.contractPhase === "p2") demand(schemaExport.contractPhase === "p2" &&
    schemaExport.phase2ContractManifestSha256 === candidate.phase2ContractManifestSha256, "FRONTEND_PHASE2_SCHEMA_EXPORT_REQUIRED");
  return prepareFrontendMigrationJobFromBaseline(candidate, settings, schemaExport.schemaBaseline, stagingVerification, profile);
}

export function prepareFrontendMigrationJobFromBaseline(candidate, settings, verifiedBaseline, stagingVerification, profile) {
  const baseline = structuredClone(verifiedBaseline);
  const job = { version: profile ? 2 : 1, ...(profile ? { qualificationTargetProfile: profile } : {}), operator: "Dardan", releaseId: candidate.releaseId, environment: candidate.environment,
    ...(candidate.contractPhase === "p2" ? { contractPhase: "p2", phase2ContractManifestSha256: candidate.phase2ContractManifestSha256 } : {}),
    sourceCommit: candidate.sources?.frontend?.commit, contractManifestSha256: candidate.contractManifestSha256,
    migrationImageDigest: candidate.artifacts?.frontendMigration?.image?.split("@")[1],
    sqlArtifactSha256: candidate.frontendMigration?.sqlArtifactSha256, schemaBaselineSha256: hash(JSON.stringify(baseline)),
    recoveryRef: settings.recoveryRef,
    target: { ...Object.fromEntries(["host", "port", "database", "user", "runtimeRole", "serverMajor", "allowEmptyBootstrap", "approvedPendingTags"].map((key) => [key, settings[key]])), ...(profile ? { qualificationTargetProfile: profile } : {}) },
    ...(candidate.environment === "production" ? { stagingVerification } : {}) };
  prepareFrontendMigration(candidate, job, baseline, undefined, profile);
  return { job, baseline };
}

export function frontendConnectionOptions(value, target) {
  let url; try { url = new URL(value); } catch { throw new Error("FRONTEND_CREDENTIAL_TARGET_REFUSED"); }
  demand(["postgres:", "postgresql:"].includes(url.protocol) && url.hostname === target.host && Number(url.port || 5432) === target.port &&
    decodeURIComponent(url.pathname) === `/${target.database}` && decodeURIComponent(url.username) === target.user && url.password && !url.hash &&
    [...url.searchParams].length === 1 && url.searchParams.get("sslmode") === "verify-full", "FRONTEND_CREDENTIAL_TARGET_REFUSED");
  return { host: target.host, port: target.port, database: target.database, user: target.user, password: decodeURIComponent(url.password),
    ssl: { rejectUnauthorized: true }, enableChannelBinding: true, connectionTimeoutMillis: 15_000,
    // Keep pg_catalog implicitly first and unqualified application DDL in
    // public, irrespective of the privileged operator's role/database settings.
    options: "-c search_path=public" + (target.approvedPendingTags?.length === 0 ? " -c default_transaction_read_only=on" : ""),
    statement_timeout: 120_000, lock_timeout: 15_000, application_name: "lash-her-operator-frontend-migration" };
}

async function journal(client) {
  const { rows } = await client.query("select hash, created_at from drizzle.__drizzle_migrations order by created_at asc nulls first, id asc");
  return rows;
}

export async function verifyRuntime(client, target, withTables) {
  const { rows } = await client.query(`select rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,
    pg_has_role($1,$2,'MEMBER') as migration_member,has_schema_privilege($1,'public','CREATE') as ddl
    from pg_roles where rolname=$1`, [target.runtimeRole, target.user]);
  demand(rows.length === 1 && ["rolsuper", "rolcreatedb", "rolcreaterole", "rolreplication", "rolbypassrls", "migration_member", "ddl"].every((key) => rows[0][key] === false), "FRONTEND_RUNTIME_PRIVILEGE_REFUSED");
  const owners = await client.query(`select 1 where has_database_privilege($1,current_database(),'CREATE') or
    exists(select 1 from pg_database where datname=current_database() and pg_has_role($1,datdba,'MEMBER')) or
    exists(select 1 from pg_namespace where nspname in ('public','drizzle') and pg_has_role($1,nspowner,'MEMBER')) or
    exists(select 1 from pg_class where relnamespace='public'::regnamespace and pg_has_role($1,relowner,'MEMBER'))`, [target.runtimeRole]);
  demand(owners.rows.length === 0, "FRONTEND_RUNTIME_OWNERSHIP_REFUSED");
  if (withTables) {
    const grants = await client.query(`select c.relname from pg_class c where c.relnamespace='public'::regnamespace and c.relkind in ('r','p') and
      exists(select 1 from unnest(array['SELECT','INSERT','UPDATE','DELETE']) p where not has_table_privilege($1,c.oid,p))`, [target.runtimeRole]);
    demand(grants.rows.length === 0, "FRONTEND_RUNTIME_TABLE_GRANTS_REFUSED");
    const sequences = await client.query(`select c.relname from pg_class c where c.relnamespace='public'::regnamespace and c.relkind='S' and
      exists(select 1 from unnest(array['SELECT','USAGE']) p where not has_sequence_privilege($1,c.oid,p))`, [target.runtimeRole]);
    demand(sequences.rows.length === 0, "FRONTEND_RUNTIME_SEQUENCE_GRANTS_REFUSED");
    const isolation = await client.query("select has_schema_privilege($1,'drizzle','USAGE') as journal_access", [target.runtimeRole]);
    demand(isolation.rows[0].journal_access === false, "FRONTEND_RUNTIME_JOURNAL_ACCESS_REFUSED");
    const defaults = (await client.query(`select d.defaclobjtype as kind,a.privilege_type as privilege
      from pg_default_acl d cross join lateral aclexplode(d.defaclacl) a
      where d.defaclrole=current_user::regrole and d.defaclnamespace='public'::regnamespace and a.grantee=$1::regrole`, [target.runtimeRole])).rows;
    demand([...["SELECT", "INSERT", "UPDATE", "DELETE"].map((privilege) => ["r", privilege]), ["S", "SELECT"], ["S", "USAGE"]]
      .every(([kind, privilege]) => defaults.some((entry) => entry.kind === kind && entry.privilege === privilege)), "FRONTEND_RUNTIME_DEFAULT_GRANTS_REFUSED");
  }
}

export async function runFrontendMigration(prepared, dependencies, expectedProfile = undefined) {
  return runFrontendMigrationCore(prepared, dependencies, expectedProfile);
}

async function runFrontendMigrationCore(prepared, dependencies, expectedProfile, ownedReplacement, verifyIsolatedSession, isolatedTarget) {
  if (expectedProfile !== undefined) parseQualificationTargetProfileRef(expectedProfile);
  const profile = profileContext(expectedProfile, prepared, prepared?.candidate, prepared?.candidate?.frontendMigration, prepared?.job, prepared?.job?.target);
  if (profile) prepared = prepareFrontendMigration(prepared.candidate, prepared.job, prepared.baseline,
    ownedReplacement ? undefined : prepared.artifact, profile);
  const { job, artifact, baseline } = prepared, target = job.target;
  const readOnlyExpected = target.approvedPendingTags.length === 0;
  // The profiled coordinating parent does not yet have an independently
  // source-issued, unforgeable authority. Callback presence is not authority.
  if (profile && !readOnlyExpected && !ownedReplacement && !verifyIsolatedSession) throw new QualificationTargetProfileError("QUALIFICATION_TARGET_PROFILE_POLICY_REFUSED");
  demand(dependencies.confirmation === `${job.environment}/${job.releaseId}`, "EXPLICIT_OPERATOR_CONFIRMATION_REQUIRED");
  demand(dependencies.afterDatabaseVerified === undefined || typeof dependencies.afterDatabaseVerified === "function",
    "IN_PROCESS_FRONTEND_CONTINUATION_REQUIRED");
  demand(dependencies.afterContinuationVerified === undefined || typeof dependencies.afterContinuationVerified === "function" &&
    typeof dependencies.afterDatabaseVerified === "function", "IN_PROCESS_FRONTEND_FINALIZATION_REQUIRED");
  demand(dependencies.beforeDatabasePreflight === undefined || typeof dependencies.beforeDatabasePreflight === "function",
    "IN_PROCESS_FRONTEND_PREFLIGHT_REQUIRED");
  const receiptBase = { version: profile ? 2 : 1, ...(profile ? { qualificationTargetProfile: profile } : {}), service: "frontend", environment: job.environment, releaseId: job.releaseId, sourceCommit: job.sourceCommit,
    ...(job.contractPhase === "p2" ? { contractPhase: "p2", phase2ContractManifestSha256: job.phase2ContractManifestSha256 } : {}),
    migrationImageDigest: job.migrationImageDigest,
    sqlArtifactSha256: job.sqlArtifactSha256, schemaBaselineSha256: job.schemaBaselineSha256, contractManifestSha256: job.contractManifestSha256,
    operator: "Dardan", migrationMode: readOnlyExpected ? "verify-current-only" : "apply-forward",
    target: { host: target.host, port: target.port, database: target.database, user: target.user, serverMajor: target.serverMajor },
    recoveryRef: job.recoveryRef, ...(isolatedTarget ? { isolatedTarget } : {}), trafficAuthorized: false };
  let client, locked = false, databaseResult, failure, phase = "source-check";
  try {
    (dependencies.assertSource ?? assertSourceCheckout)(root, job.sourceCommit);
    phase = "credential-acquisition";
    client = (dependencies.createClient ?? ((options) => new Client(options)))(frontendConnectionOptions(await dependencies.getUrl(), target));
    // pg emits idle socket failures outside query promises. Keep a sanitized,
    // sticky failure while the continuation awaits provider work and cleanup.
    client.on("error", () => { failure ??= new Error("FRONTEND_DATABASE_CONNECTION_LOST"); });
    phase = "connect-and-target"; await client.connect();
    demand(client.connection?.stream?.encrypted === true && client.connection.stream.authorized === true, "FRONTEND_VERIFIED_TLS_REQUIRED");
    const identity = (await client.query("select pg_backend_pid() as pid,current_user,current_database() as database,current_setting('server_version_num')::int/10000 as major,current_setting('default_transaction_read_only') as default_read_only")).rows[0];
    demand(identity.current_user === target.user && identity.database === target.database && identity.major === target.serverMajor, "FRONTEND_DATABASE_IDENTITY_REFUSED");
    demand(!readOnlyExpected || identity.default_read_only === "on", "FRONTEND_READ_ONLY_SESSION_REQUIRED");
    phase = "database-lock";
    locked = (await client.query("select pg_try_advisory_lock(hashtext($1)) as locked", [FRONTEND_MIGRATION_LOCK])).rows[0].locked;
    demand(locked, "FRONTEND_RELEASE_LOCK_CONTENDED");
    const verifySession = async () => {
      if (ownedReplacement) await ownedReplacement.verifyEnvironment();
      if (verifyIsolatedSession) await verifyIsolatedSession(client);
      demand(!failure, "FRONTEND_CONTINUATION_SESSION_LOST");
      const same = (await client.query("select pg_backend_pid() as pid,current_user,current_database() as database,current_setting('default_transaction_read_only') as default_read_only")).rows[0];
      demand(same?.pid === identity.pid && same.current_user === target.user && same.database === target.database &&
        (!readOnlyExpected || same.default_read_only === "on"), "FRONTEND_CONTINUATION_SESSION_CHANGED");
      demand((await client.query(HELD_FRONTEND_LOCK, [FRONTEND_MIGRATION_LOCK])).rows[0]?.held === true,
        "FRONTEND_CONTINUATION_LOCK_LOST");
      demand(!failure, "FRONTEND_CONTINUATION_SESSION_LOST");
    };
    if (dependencies.beforeDatabasePreflight) {
      // The reviewed parent owns the environment lock. Its in-process hook
      // establishes bootstrap/fencing/drain while this runner retains the same
      // physical database connection and advisory lock. JSON/CLI inputs cannot
      // provide code or turn a leaf-component receipt into SQL authority.
      phase = "locked-parent-preflight";
      await verifySession();
      await dependencies.beforeDatabasePreflight({ client, verifySession, ...(profile ? { qualificationTargetProfile: profile } : {}) });
      await verifySession();
    }
    phase = "lineage-preflight";
    if (verifyIsolatedSession) await verifyIsolatedSession(client, !readOnlyExpected);
    const present = (await client.query("select to_regclass('drizzle.__drizzle_migrations') is not null as present")).rows[0].present;
    const before = present ? await journal(client) : [];
    const latest = assertAppliedMigrationLineage(artifact.expected, before);
    const pending = artifact.migrations.filter((migration) => migration.folderMillis > latest);
    demand(isDeepStrictEqual(pending.map(({ tag }) => tag), target.approvedPendingTags), "FRONTEND_PENDING_CHAIN_MISMATCH");
    if (!before.length) {
      demand(target.allowEmptyBootstrap && (await client.query("select count(*)::int as count from pg_class where relnamespace='public'::regnamespace and relkind in ('r','p','v','m','f')")).rows[0].count === 0, "FRONTEND_UNJOURNALED_DATABASE_REFUSED");
    }
    await verifyRuntime(client, target, false);
    if (pending.length) {
      phase = "journal-initialization";
      if (ownedReplacement || verifyIsolatedSession) await verifySession();
      await client.query("begin");
      try {
        await client.query("create schema if not exists drizzle");
        await client.query("create table if not exists drizzle.__drizzle_migrations(id serial primary key,hash text not null,created_at bigint)");
        if (ownedReplacement || verifyIsolatedSession) await verifySession();
        await client.query("commit");
      } catch (error) { await client.query("rollback"); throw error; }
    }
    phase = "forward-apply";
    for (const migration of pending) {
      if (ownedReplacement || verifyIsolatedSession) await verifySession();
      await client.query("begin");
      try {
        for (const statement of migration.sql) await client.query(statement);
        await client.query("insert into drizzle.__drizzle_migrations(hash,created_at) values($1,$2)", [migration.hash, migration.folderMillis]);
        if (ownedReplacement || verifyIsolatedSession) await verifySession();
        await client.query("commit");
      } catch { await client.query("rollback"); throw new Error("FRONTEND_APPLY_FAILED_OUTCOME_REQUIRES_REVIEW"); }
    }
    phase = "postflight";
    await client.query("begin read only");
    try {
      const same = (await client.query("select pg_backend_pid() as pid,current_user,current_database() as database,current_setting('default_transaction_read_only') as default_read_only")).rows[0];
      demand(same.pid === identity.pid && same.current_user === target.user && same.database === target.database, "FRONTEND_SESSION_CHANGED");
      demand(!readOnlyExpected || same.default_read_only === "on", "FRONTEND_READ_ONLY_SESSION_CHANGED");
      const after = await journal(client);
      demand(assertAppliedMigrationLineage(artifact.expected, after) === artifact.migrations.at(-1).folderMillis, "FRONTEND_POST_LINEAGE_REFUSED");
      demand(sameMigrationCatalog(await readMigrationCatalog(client), baseline.catalog), "FRONTEND_SCHEMA_DRIFT");
      await verifyRuntime(client, target, true);
      demand(frontendMigrationArtifact().sqlArtifactSha256 === artifact.sqlArtifactSha256, "FRONTEND_SOURCE_CHANGED");
      databaseResult = { ...receiptBase, status: "DATABASE_VERIFIED", before, after, applied: pending.map(({ tag, hash }) => ({ tag, hash })),
        schemaVerified: true, runtimeRoleVerified: true, readOnlyVerified: readOnlyExpected && same.default_read_only === "on" };
    } finally { await client.query("rollback"); }
    if (ownedReplacement) {
      phase = "replacement-admission-postflight";
      await ownedReplacement.verifyClosed(client, verifySession, databaseResult);
    }
    if (verifyIsolatedSession) await verifySession();
    phase = "database-receipt"; await dependencies.record("database-receipt.json", databaseResult);
    if (dependencies.afterDatabaseVerified) {
      // The parent still owns its environment flock. Retain this physical
      // database session and lock while it verifies/deploys compatible code.
      // This hook neither fences writers nor authorizes promotion/admission.
      // No CLI/JSON/environment input can supply an executable continuation.
      const frozen = (value) => {
        if (value && typeof value === "object") { Object.values(value).forEach(frozen); Object.freeze(value); }
        return value;
      };
      phase = "compatible-frontend-continuation";
      await verifySession();
      await dependencies.record("frontend-continuation-started.json", { ...receiptBase,
        status: "FRONTEND_CONTINUATION_STARTED", databaseVerified: true });
      await dependencies.afterDatabaseVerified(frozen(structuredClone(databaseResult)), verifySession);
      await verifySession();
      // A callback may take minutes. Recheck actual schema/lineage/grants;
      // do not qualify a stale pre-deployment database observation.
      phase = "post-continuation-verification";
      await client.query("begin read only");
      try {
        demand(isDeepStrictEqual(await journal(client), databaseResult.after), "FRONTEND_CONTINUATION_LINEAGE_CHANGED");
        demand(sameMigrationCatalog(await readMigrationCatalog(client), baseline.catalog), "FRONTEND_CONTINUATION_SCHEMA_CHANGED");
        await verifyRuntime(client, target, true);
        demand(frontendMigrationArtifact().sqlArtifactSha256 === artifact.sqlArtifactSha256, "FRONTEND_SOURCE_CHANGED");
      } finally { await client.query("rollback"); }
      if (ownedReplacement) await ownedReplacement.verifyClosed(client, verifySession, databaseResult);
      await dependencies.record("frontend-continuation-completed.json", { ...receiptBase,
        status: "FRONTEND_CONTINUATION_COMPLETED", databaseVerified: true });
      if (dependencies.afterContinuationVerified) {
        // Deliberate restoration starts only after every core SQL/runtime and
        // compatible-continuation check above succeeded and was durably retained.
        // Retain the same physical advisory lock/client; no source or JSON input
        // can install an executor or infer opening authority from a receipt.
        phase = "post-continuation-finalization";
        await verifySession();
        await dependencies.record("frontend-finalization-started.json", { ...receiptBase, status: "FRONTEND_FINALIZATION_STARTED", databaseVerified: true });
        await dependencies.afterContinuationVerified({ database: frozen(structuredClone(databaseResult)), verifySession, ...(profile ? { qualificationTargetProfile: profile } : {}) });
        await verifySession();
        await dependencies.record("frontend-finalization-completed.json", { ...receiptBase, status: "FRONTEND_FINALIZATION_COMPLETED", databaseVerified: true });
      }
      phase = "completed";
    }
  } catch (error) { failure = error; }
  finally {
    try {
      if (locked) {
        const result = await client.query("select pg_advisory_unlock(hashtext($1))" + (ownedReplacement || verifyIsolatedSession ? " as unlocked" : ""), [FRONTEND_MIGRATION_LOCK]);
        if (ownedReplacement || verifyIsolatedSession) demand(result.rows[0]?.unlocked === true, "FRONTEND_UNLOCK_UNVERIFIED");
      }
    }
    catch { failure ??= new Error("FRONTEND_UNLOCK_UNVERIFIED"); }
    try { if (client) await client.end(); } catch { failure ??= new Error("FRONTEND_DISCONNECT_UNVERIFIED"); }
  }
  const outcome = { ...receiptBase, status: failure ? "FAILED_REQUIRES_REVIEW" : "DATABASE_VERIFIED", phase,
    readOnlyVerified: !failure && databaseResult?.readOnlyVerified === true,
    ...(failure ? { failureCode: "FRONTEND_MIGRATION_OR_CLEANUP_FAILED" } : {}) };
  await dependencies.record("job-outcome.json", outcome);
  if (failure) throw new Error("FRONTEND_MIGRATION_FAILED_REVIEW_REQUIRED");
  return outcome;
}

// Owned composition of the replacement database stage. The published
// migration CLI still refuses all profiled writes. This path can exercise the
// real v3/v2 inputs, roles, admission and SQL without a live host action.
export async function runOwnedFrontendReplacementBootstrap(input, dependencies) {
  const refuse = "OWNED_FRONTEND_REPLACEMENT_BOOTSTRAP_REFUSED";
  const exact = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype &&
    isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort());
  demand(exact(input, ["version", "qualificationTargetProfile", "candidate", "job", "baseline", "predecessorTarget",
    "administrativeLogins", "producerSha256", "inventorySha256"]) && input.version === 1 &&
    digest(input.producerSha256) && digest(input.inventorySha256) &&
    exact(dependencies, ["confirmation", "getUrl", "directory", "rolesDirectory", "privateDirectory", "cluster", "predecessorCluster",
      ...(Object.hasOwn(dependencies, "continueRelease") ? ["continueRelease"] : []),
      ...(Object.hasOwn(dependencies, "withOwnedHost") ? ["withOwnedHost"] : [])]) &&
    (!Object.hasOwn(dependencies, "continueRelease") || typeof dependencies.continueRelease === "function") &&
    (!Object.hasOwn(dependencies, "withOwnedHost") ||
      typeof dependencies.withOwnedHost === "function" && typeof dependencies.continueRelease === "function") &&
    typeof dependencies.getUrl === "function", refuse);
  input = structuredClone(input);
  const profile = requireQualificationTargetProfile(STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE, input);
  const migration = prepareFrontendMigration(input.candidate, input.job, input.baseline, undefined, profile);
  const { job, artifact } = migration;
  const ownedTarget = target => target?.host === "127.0.0.1" && /^owned_frontend_[a-z0-9_]{1,47}$/u.test(target.database);
  demand(ownedTarget(job.target) && ownedTarget(input.predecessorTarget) && job.target.allowEmptyBootstrap === true &&
    isDeepStrictEqual(job.target.approvedPendingTags, artifact.migrations.map(({ tag }) => tag)) &&
    dependencies.confirmation === `owned-frontend-bootstrap/${job.releaseId}`, refuse);
  const [{ withFrontendEnvironmentLock }, { assertOwnedFrontendReplacementCluster }] = await Promise.all([
    import("./frontend-environment-lock.mjs"), import("./harness/owned-frontend-replacement-cluster.mjs"),
  ]);
  const { cluster, predecessorCluster } = dependencies;
  const ownedCluster = assertOwnedFrontendReplacementCluster(cluster, job.target);
  const ownedPredecessor = assertOwnedFrontendReplacementCluster(predecessorCluster, input.predecessorTarget);
  demand(cluster !== predecessorCluster && ownedCluster.systemIdentifier !== ownedPredecessor.systemIdentifier, refuse);
  return runFrontendReplacementBootstrap(input, migration, dependencies, {
    scope: "owned-disposable",
    withEnvironmentLock: task => withFrontendEnvironmentLock((verifyEnvironment, signal) => dependencies.withOwnedHost ?
      dependencies.withOwnedHost({ verifyEnvironment, signal }, task) : task(verifyEnvironment, signal)),
    async verifyTarget(client) {
      const actual = (await client.query(`select inet_server_addr()='127.0.0.1'::inet and inet_server_port()=$1 as owned_loopback,
        current_setting('data_directory') as data_directory,(pg_catalog.pg_control_system()).system_identifier::text as system_identifier,
        (select oid::text from pg_catalog.pg_database where datname=current_database()) as database_oid,
        (select oid::text from pg_catalog.pg_roles where rolname=session_user) as migration_role_oid`, [job.target.port])).rows[0];
      demand(actual?.owned_loopback === true && actual.data_directory === ownedCluster.dataDirectory &&
        actual.system_identifier === ownedCluster.systemIdentifier &&
        isDeepStrictEqual(assertOwnedFrontendReplacementCluster(cluster, job.target), ownedCluster), refuse);
      return { databaseOid: actual.database_oid, migrationRoleOid: actual.migration_role_oid };
    },
  });
}

export async function runP2FrontendReplacementRelease(settings, confirmation) {
  // The staging path always opens the fixed source-reviewed operator. Only
  // the disposable entry accepts an injected host or continuation.
  const { openP2FrontendReplacementOperator } = await import("./p2-frontend-replacement-release.mjs");
  const opened = await openP2FrontendReplacementOperator(settings, confirmation);
  const { plan, probe, administrativeLogins, runtimeReview } = opened.review;
  const { managedCatalog, provider } = plan.replacement;
  const migration = prepareFrontendMigration(probe.candidate, probe.job, probe.baseline, undefined, probe.qualificationTargetProfile);
  return runFrontendReplacementBootstrap({ predecessorTarget: probe.predecessorTarget, administrativeLogins,
    producerSha256: runtimeReview.producerSha256, inventorySha256: runtimeReview.producerSha256,
    ...(managedCatalog ? { managedCatalog, provider } : {}) }, migration, opened, {
    scope: "reviewed-staging", withEnvironmentLock: opened.withEnvironmentLock, verifySource: opened.verifySource,
    verifyTarget: () => ({ databaseOid: probe.databaseOid, migrationRoleOid: probe.migrationRoleOid }),
  });
}

async function runFrontendReplacementBootstrap(input, migration, dependencies, authority) {
  const { job, artifact } = migration, profile = migration.qualificationTargetProfile;
  const owned = authority.scope === "owned-disposable", prefix = owned ? "OWNED_FRONTEND" : "P2_FRONTEND";
  const refuse = `${prefix}_REPLACEMENT_BOOTSTRAP_REFUSED`;
  const [{ verifyEmptyFrontendReplacement },
    { frontendPrivateReceiptDirectory, frontendReleaseReceiptStore, readFrontendReleaseEvidence },
    { applyPreparedFrontendRoles, prepareFrontendRolesPlan, FRONTEND_PREPARATION_ROLES },
    { bootstrapFrontendAdmission, frontendAdmissionBootstrapArtifact },
    { createP2FrontendReplacementProbe, observeP2FrontendReplacement, verifyP2FrontendReplacementSession, verifyP2FrontendReplacementObservation },
    { observeP2FrontendReplacementWritten }] = await Promise.all([
    import("./frontend-replacement-boundary.mjs"), import("./frontend-release-receipts.mjs"),
    import("./frontend-role-preparation.mjs"), import("./frontend-admission-bootstrap.mjs"),
    import("./p2-frontend-replacement-probe.mjs"),
    import("./p2-frontend-replacement-written.mjs"),
  ]);
  const { directory, rolesDirectory, privateDirectory, getUrl, continueRelease } = dependencies;
  const directories = [directory, rolesDirectory, privateDirectory].map(path => frontendPrivateReceiptDirectory(path, true));
  demand(new Set(directories).size === directories.length && job.target.runtimeRole === FRONTEND_PREPARATION_ROLES.runtime, refuse);
  const store = frontendReleaseReceiptStore(directory);
  const rolePlan = prepareFrontendRolesPlan(migration.candidate, job, {
    version: 2, qualificationTargetProfile: profile, producerSha256: [input.producerSha256],
  }, profile);
  const target = Object.fromEntries(["host", "port", "database", "user", "runtimeRole", "serverMajor"].map(key => [key, job.target[key]]));
  const binding = { version: 1, scope: authority.scope, qualificationTargetProfile: profile, releaseId: job.releaseId,
    sourceCommit: job.sourceCommit, targetSha256: rolePlan.targetSha256, sqlArtifactSha256: artifact.sqlArtifactSha256,
    trafficAuthorized: false, deploymentAuthorized: false, automaticReplayAllowed: false };
  const confirmation = `staging/${job.releaseId}`;
  let intentRetained = false, phase = "environment-lock", closed;
  try {
    const hosted = await authority.withEnvironmentLock(async (verifyEnvironment, signal, host) => {
      demand(owned || host, refuse);
      let databaseClient, roles, probe, url, physicalRaw, postflightSha256;
      const abort = () => { databaseClient?.connection?.stream?.destroy(); };
      signal.addEventListener("abort", abort, { once: true });
      const verifyHeld = async () => {
        demand(!signal.aborted, refuse);
        authority.verifySource?.();
        await verifyEnvironment();
        if (probe) await verifyP2FrontendReplacementSession(databaseClient, probe);
        demand(!signal.aborted, refuse);
      };
      const verifyClosed = async (client, verifySession, database) => {
        phase = closed ? "closed-admission-after-continuation" : "closed-admission-after-sql";
        await verifySession();
        await client.query("begin read only");
        try {
          await client.query(`set local role "${FRONTEND_PREPARATION_ROLES.owner}"`);
          const owner = (await client.query("select nspowner::text as oid from pg_namespace where nspname='frontend_admission'")).rows[0];
          const control = (await client.query("select environment,target_sha256,epoch::text,new_work,recovery from frontend_admission.control where singleton")).rows;
          const producer = (await client.query("select producer_sha256,source_sha,database_role::text as role_oid,enabled from frontend_admission.producers")).rows;
          const count = (await client.query("select count(*)::int as count from frontend_admission.operations")).rows[0]?.count;
          demand(owner?.oid === roles.owner.oid &&
            isDeepStrictEqual(control, [{ environment: "staging", target_sha256: binding.targetSha256, epoch: "1", new_work: false, recovery: false }]) &&
            isDeepStrictEqual(producer, [{ producer_sha256: input.producerSha256, source_sha: job.sourceCommit, role_oid: roles.runtime.oid, enabled: true }]) &&
            count === 0 && database.before.length === 0 && database.applied.length === artifact.migrations.length, refuse);
        } finally { await client.query("rollback"); }
        await verifySession();
        if (closed) {
          store.record("replacement-closed-after-continuation.json", { ...binding, ...closed, status: `${prefix}_REPLACEMENT_CLOSED_AFTER_CONTINUATION` });
        } else {
          closed = Object.freeze({ migrationCount: database.applied.length, admissionEpoch: "1", newWork: false, recovery: false, operations: 0 });
          store.record("replacement-closed-after-sql.json", { ...binding, ...closed, status: `${prefix}_REPLACEMENT_CLOSED_AFTER_SQL` });
        }
      };
      try {
        await runFrontendMigrationCore(migration, {
          confirmation, async getUrl() { url = await getUrl(); return url; },
          createClient(options) {
            demand(!signal.aborted, refuse);
            databaseClient = new Client(options);
            return databaseClient;
          },
          record: store.record,
          async beforeDatabasePreflight({ client, verifySession }) {
            phase = "locked-empty-replacement";
            const identity = await authority.verifyTarget(client);
            probe = await createP2FrontendReplacementProbe({ version: 1, qualificationTargetProfile: profile,
              operation: "verify-pre-bootstrap-lock", candidate: migration.candidate, job, baseline: migration.baseline,
              predecessorTarget: input.predecessorTarget, targetSha256: rolePlan.targetSha256,
              ...identity }, client, verifySession);
            let armed;
            if (host) {
              armed = await host.armReplacement(probe);
              physicalRaw = Buffer.from(armed.physicalObservation, "base64");
              demand(physicalRaw.toString("base64") === armed.physicalObservation && hash(physicalRaw) === armed.physicalObservationSha256, refuse);
            } else {
              const result = await observeP2FrontendReplacement(probe, { getUrl: () => url });
              physicalRaw = Buffer.from(JSON.stringify(result) + "\n");
            }
            const physical = verifyP2FrontendReplacementObservation(probe, physicalRaw);
            const observeEmpty = () => verifyEmptyFrontendReplacement(client, {
              target, predecessorTarget: input.predecessorTarget, administrativeLogins: input.administrativeLogins,
              verifyEnvironment, verifySession,
              ...(input.managedCatalog ? { managedCatalog: input.managedCatalog, provider: input.provider } : {}),
            });
            const observation = await observeEmpty();
            demand(observation.databaseOid === physical.databaseOid && observation.migrationRoleOid === physical.migrationRoleOid, refuse);
            store.record("replacement-physical-observation.json", physical);
            let writeIntentSha256;
            if (host) {
              phase = "replacement-write-custody";
              const custody = await host.authorizeReplacementWrite(observation);
              demand(digest(armed.armReceiptSha256) && digest(custody.writeIntentSha256) &&
                custody.receipt?.status === "P2_FRONTEND_REPLACEMENT_WRITE_CUSTODY_ACKNOWLEDGED" &&
                custody.receipt.armReceiptSha256 === armed.armReceiptSha256 &&
                custody.receipt.physicalObservationSha256 === hash(physicalRaw) &&
                custody.receipt.bootstrapAuthorized === false && custody.receipt.migrationAuthorized === false &&
                custody.receipt.deploymentAuthorized === false && custody.receipt.trafficAuthorized === false, refuse);
              writeIntentSha256 = custody.writeIntentSha256;
              store.retain(`${hash(physicalRaw)}-${armed.armReceiptSha256}.json`, physicalRaw);
              store.record("replacement-write-custody.json", custody.receipt);
              // Independently recheck the empty target after the durable host
              // acknowledgement, before the first role or schema mutation.
              const { observedAt: firstTime, ...first } = observation;
              const { observedAt: lastTime, ...current } = await observeEmpty();
              demand(typeof firstTime === "string" && typeof lastTime === "string" && isDeepStrictEqual(first, current), refuse);
            }
            store.record("replacement-bootstrap-started.json", { ...binding, status: `${prefix}_REPLACEMENT_BOOTSTRAP_STARTED`,
              physicalObservationSha256: hash(physicalRaw), ...(writeIntentSha256 ? { writeIntentSha256 } : {}), observation });
            intentRetained = true;
            await verifySession();
            phase = "replacement-role-preparation";
            roles = await applyPreparedFrontendRoles(rolePlan, client, {
              confirmation, directory: rolesDirectory, privateDirectory, verifyEnvironment, verifySession,
              ...(!owned && input.managedCatalog ? { managedNeon: { reference: input.managedCatalog,
                provider: input.provider, administrativeLogins: input.administrativeLogins } } : {}),
            }, profile);
            phase = "replacement-closed-admission";
            await bootstrapFrontendAdmission({
              version: 2, qualificationTargetProfile: profile, environment: "staging", actionId: job.releaseId,
              sourceCommit: job.sourceCommit, sqlSha256: frontendAdmissionBootstrapArtifact().sqlSha256, inventorySha256: input.inventorySha256,
              targetSha256: rolePlan.targetSha256, target: job.target, owner: roles.owner, producers: roles.producers,
            }, client, { confirmation, verifySession, record: store.record }, profile);
            phase = "replacement-forward-sql";
          },
          ...(continueRelease ? { async afterDatabaseVerified(database, verifyLockedSession) {
            phase = "replacement-independent-written-readback";
            const databaseReceipt = readFrontendReleaseEvidence(directory, "database-receipt.json");
            const continuationStarted = readFrontendReleaseEvidence(directory, "frontend-continuation-started.json");
            const written = await observeP2FrontendReplacementWritten({
              probe, physicalObservation: physicalRaw.toString("base64"),
              databaseReceipt: databaseReceipt.toString("base64"),
              continuationStarted: continuationStarted.toString("base64"),
              owner: roles.owner, runtime: roles.runtime, producerSha256: input.producerSha256,
              administrativeLogins: input.administrativeLogins,
            }, { getUrl: () => url });
            await verifyLockedSession();
            store.record("replacement-written-observation.json", written);
            let ready;
            if (host) {
              const retained = await host.verifyReplacementWritten({ databaseReceipt, continuationStarted,
                owner: roles.owner, runtime: roles.runtime, producerSha256: input.producerSha256 });
              demand(Buffer.isBuffer(retained.bytes) && hash(retained.bytes) === retained.postflightSha256 &&
                isDeepStrictEqual(decodeQualificationTargetJson(retained.bytes, "carrier"), written), refuse);
              postflightSha256 = retained.postflightSha256;
              store.retain(`${postflightSha256}-${hash(databaseReceipt)}.json`, retained.bytes);
              phase = "replacement-api-runtime";
              ready = await host.startReplacementRuntime();
              await verifyLockedSession();
              if (!owned) {
                for (const kind of ["migration", "runtime"]) {
                  const bytes = ready[`${kind}OutcomeBytes`], sha256 = ready[`${kind}OutcomeSha256`];
                  demand(Buffer.isBuffer(bytes) && digest(sha256) && hash(bytes) === sha256, refuse);
                  store.retain(`${sha256}-${postflightSha256}.json`, bytes);
                }
              }
            }
            phase = "replacement-compatible-continuation";
            const continuation = { database, owner: Object.freeze({ ...roles.owner }),
              runtime: Object.freeze({ ...roles.runtime }), roleProofSha256: roles.proofSha256, admission: closed, verifyLockedSession,
              ...(ready ? { ready, postflightSha256 } : {}) };
            Object.defineProperties(continuation, {
              private: { value: roles.private },
              databaseClient: { value: databaseClient },
              probe: { value: Object.freeze(structuredClone(probe)) },
              environmentSignal: { value: signal },
              host: { value: host },
            });
            const outcome = await continueRelease(Object.freeze(continuation));
            if (host) store.record("frontend-release-outcome.json", outcome);
          } } : {}),
          ...(host ? { async afterContinuationVerified({ verifySession }) {
            await verifySession();
            await host.prepareReplacementClose();
          } } : {}),
        }, profile, { verifyEnvironment: verifyHeld, verifyClosed });
        if (host) {
          phase = "replacement-session-closure";
          const observation = await host.observeReplacementClosed();
          if (!owned) {
            demand(Buffer.isBuffer(observation?.bytes) && digest(observation.sessionClosedSha256) &&
              hash(observation.bytes) === observation.sessionClosedSha256, refuse);
            store.retain(`${observation.sessionClosedSha256}-${postflightSha256}.json`, observation.bytes);
          }
          await host.finishReplacement({
            terminal: readFrontendReleaseEvidence(directory, "job-outcome.json"),
            continuationCompleted: readFrontendReleaseEvidence(directory, "frontend-continuation-completed.json"),
            releaseOutcome: readFrontendReleaseEvidence(directory, "frontend-release-outcome.json"),
          });
        }
      } finally { signal.removeEventListener("abort", abort); }
    });
    demand(closed, refuse);
    const result = { ...binding, ...closed, status: `${prefix}_REPLACEMENT_DATABASE_VERIFIED` };
    store.record("replacement-bootstrap-outcome.json", result);
    if (owned) return result;
    demand(Buffer.isBuffer(hosted?.bytes) && digest(hosted.commitIntentSha256) &&
      hosted.receipt?.status === "P2_FRONTEND_REPLACEMENT_READY_FOR_CERTIFICATION", refuse);
    store.retain(`${hash(hosted.bytes)}-${hosted.commitIntentSha256}.json`, hosted.bytes);
    store.record("replacement-release-terminal.json", hosted.receipt);
    return hosted.receipt;
  } catch {
    try { store.record("replacement-bootstrap-outcome.json", { ...binding, status: "FAILED_REQUIRES_REVIEW", phase, intentRetained }); }
    catch { /* Original exclusive receipts retain any known state. */ }
    throw new Error(`${prefix}_REPLACEMENT_BOOTSTRAP_FAILED_REVIEW_REQUIRED`);
  }
}

export async function frontendMigrationCli(argv, options = {}) {
  let receipts, profile;
  const p407 = argv[0] === "--execute-p407-bootstrap";
  const p506 = ["--execute-p506-bootstrap", "--execute-p506-current"].includes(argv[0]);
  const isolated = p407 || p506;
  try {
    if (isolated || ["--check-profiled-current", "--execute-profiled-current"].includes(argv[0])) {
      profile = STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE; resolveQualificationTargetProfile(profile);
    }
    demand(process.versions.node.split(".")[0] === "24", "NODE24_REQUIRED");
    const [mode, candidateFile, jobFile, schemaFile, flag, confirmation, output, witnessFile, foundationFile, backupFile] = argv;
    if (mode === "--manifest-only") {
      demand(argv.length === 1, "ARGUMENTS_REFUSED"); const artifact = frontendMigrationArtifact();
      console.log(JSON.stringify({ ...artifact.manifest, sqlArtifactSha256: artifact.sqlArtifactSha256, contractManifestSha256: artifact.contractManifestSha256,
        ...(artifact.contractPhase === "p2" ? { contractPhase: "p2", phase2ContractManifestSha256: artifact.phase2ContractManifestSha256 } : {}) }));
    }
    else {
      const check = mode === "--check" || mode === "--check-profiled-current", execute = isolated || mode === "--execute" || mode === "--execute-profiled-current";
      demand((check && argv.length === 4) || (execute && argv.length === (p506 ? 10 : p407 ? 8 : 7) && flag === "--confirm"), "ARGUMENTS_REFUSED");
      const prepared = prepareFrontendMigration(decodeQualificationTargetJson(read(candidateFile), "carrier"), decodeQualificationTargetJson(read(jobFile), "carrier"), decodeQualificationTargetJson(read(schemaFile), "carrier"), undefined, profile);
      if (profile && execute && !isolated && prepared.job.target.approvedPendingTags.length > 0) throw new QualificationTargetProfileError("QUALIFICATION_TARGET_PROFILE_POLICY_REFUSED");
      let verifyIsolatedSession, isolatedTarget;
      if (p407) {
        const witness = prepareP407FrontendScope(prepared, decodeQualificationTargetJson(read(witnessFile), "carrier"));
        verifyIsolatedSession = (client, empty) => verifyP407FrontendSession(client, witness, empty);
      } else if (p506) {
        const { prepareP506FrontendScope, verifyP506FrontendSession } = await import("./p506-frontend-bootstrap.mjs");
        isolatedTarget = prepareP506FrontendScope(prepared, decodeQualificationTargetJson(read(witnessFile), "carrier"),
          read(foundationFile), read(backupFile), mode, confirmation);
        verifyIsolatedSession = (client, empty) => verifyP506FrontendSession(client, isolatedTarget.witness, empty);
      }
      if (isolated) verifyPackagedFrontendSource(root, prepared.job.sourceCommit);
      if (options.assertSource) options.assertSource(root, prepared.job.sourceCommit);
      if (check) console.log(JSON.stringify({ ...(profile ? { qualificationTargetProfile: profile } : {}), status: "FRONTEND_INPUTS_CHECKED", credentialsRead: false, migrationAuthorized: false, sqlArtifactSha256: prepared.artifact.sqlArtifactSha256 }));
      else {
        const coreConfirmation = `${prepared.job.environment}/${prepared.job.releaseId}`;
        demand(p506 || confirmation === coreConfirmation, "EXPLICIT_OPERATOR_CONFIRMATION_REQUIRED");
        const info = lstatSync(resolve(output)); receipts = realpathSync(output);
        demand(info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid() && (info.mode & 0o077) === 0, "PRIVATE_RECEIPT_DIRECTORY_REQUIRED");
        for (let path = receipts; ; path = dirname(path)) { demand(!existsSync(join(path, ".git")), "RECEIPTS_OUTSIDE_CHECKOUT_REQUIRED"); if (dirname(path) === path) break; }
        writeFrontendReceipt(receipts, "started.json", { releaseId: prepared.job.releaseId, environment: prepared.job.environment, ...(profile ? { qualificationTargetProfile: profile } : {}), trafficAuthorized: false });
        const stop = () => { try { writeFrontendReceipt(receipts, "job-outcome.json", { ...(profile ? { qualificationTargetProfile: profile } : {}), status: "FAILED_REQUIRES_REVIEW", failureCode: "INTERRUPTED_OR_DEADLINE", trafficAuthorized: false }); } finally { process.exit(124); } };
        const deadline = setTimeout(stop, 20 * 60_000);
        process.once("SIGTERM", stop); process.once("SIGINT", stop);
        try {
          const dependencies = { confirmation: coreConfirmation, ...(options.assertSource ? { assertSource: options.assertSource } : {}),
            getUrl: () => process.env[prepared.job.environment === "staging" ? "FRONTEND_STAGING_MIGRATION_DATABASE_URL" : "FRONTEND_PROD_MIGRATION_DATABASE_URL"],
            record: (name, value) => writeFrontendReceipt(receipts, name, value) };
          if (verifyIsolatedSession) {
            await runFrontendMigrationCore(prepared, { ...dependencies, assertSource: verifyPackagedFrontendSource,
              getUrl: () => {
                // Only the locked host launcher provides this input. Keep it
                // out of container configuration, arguments and receipts.
                const buffer = Buffer.alloc(4097);
                let used = 0;
                while (used < buffer.length) {
                  const length = readSync(0, buffer, used, buffer.length - used);
                  if (!length) break;
                  used += length;
                }
                demand(used > 0 && used < buffer.length, p506 ? "P506_CREDENTIAL_REFUSED" : "P407_CREDENTIAL_REFUSED");
                return buffer.subarray(0, used).toString("utf8");
              } }, profile, undefined, verifyIsolatedSession, isolatedTarget);
          } else await runFrontendMigration(prepared, dependencies, profile);
          console.log(profile ? JSON.stringify({ qualificationTargetProfile: profile, status: "DATABASE_VERIFIED", trafficAuthorized: false }) : '{"status":"DATABASE_VERIFIED","trafficAuthorized":false}');
        } finally { clearTimeout(deadline); process.removeListener("SIGTERM", stop); process.removeListener("SIGINT", stop); }
      }
    }
  } catch {
    console.error(profile ? JSON.stringify({ qualificationTargetProfile: profile, status: "FRONTEND_MIGRATION_REFUSED", reviewRequired: true, trafficAuthorized: false }) : '{"status":"FRONTEND_MIGRATION_REFUSED","reviewRequired":true,"trafficAuthorized":false}'); process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await frontendMigrationCli(process.argv.slice(2));
