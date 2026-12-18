import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { constants, mkdir, open, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { Client } from "pg";
import { AUTOMATIC_SOURCE_APPROVAL_MODE, hasCandidateSourceApproval, isGithubId, isRevision } from "../source-policy.mjs";

const exec = promisify(execFile);
const digest = value => createHash("sha256").update(value).digest("hex");
const demand = (condition, code) => { if (!condition) throw new Error(code); };
const components = Object.freeze({
  frontend: "lash-her-frontend", course: "lash-her-course-api", community: "lash-her-community-api",
});
const fixtureHost = "postgres.fixture.internal";
const digestFor = (image, name, kind) => {
  const prefix = `ghcr.io/princessdardan/lash-her-platform-${name}-${kind}@`;
  demand(typeof image === "string" && image.startsWith(prefix) &&
    /^sha256:[a-f0-9]{64}$/u.test(image.slice(prefix.length)), "Exact fixture migration artifact required");
  return image.slice(prefix.length);
};

export function requireOwnedOperatorTarget(service, databaseUrl, expectedHost, reference = false) {
  demand(Object.hasOwn(components, service) && expectedHost === fixtureHost, "Unknown disposable database configuration");
  const url = new URL(databaseUrl);
  const database = `lash_her_${service}_p1_${reference ? "native_ref" : "test"}`;
  demand(url.protocol === "postgresql:" && url.hostname === expectedHost && url.port === "5432" &&
    url.pathname === `/${database}` && url.username === "fixture_migration" &&
    /^[a-f0-9]{64}$/u.test(url.password) && url.search === "?sslmode=verify-full" && !url.hash,
  "Non-disposable database target refused");
  return { host: expectedHost, database, port: 5432, user: url.username, serverMajor: 18 };
}

export async function verifyOwnedDatabase(client, target, marker) {
  demand(/^[a-f0-9]{32}$/u.test(marker), "Private disposable database marker required");
  const { rows: [row] } = await client.query(`SELECT current_database() AS name, current_user AS role,
    current_setting('server_version_num')::int / 10000 AS major, current_setting('application_name') AS application,
    (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS tls,
    (SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls FROM pg_roles WHERE rolname=current_user) AS elevated,
    (SELECT pg_catalog.shobj_description(oid,'pg_database') FROM pg_database WHERE datname=current_database()) AS owner_marker,
    (SELECT count(*)::int FROM pg_tables WHERE schemaname IN ('public','drizzle')) AS tables`);
  demand(row.name === target.database && row.role === target.user && row.major === 18 &&
    row.tls === true && row.elevated === false && row.owner_marker === `lash-owned-native:${marker}` && row.tables === 0,
  "Owned empty PostgreSQL 18 operator database required");
}

export function disposableOperatorPlan({ service, target, artifact, baseline, context, images }) {
  const { releaseId, sources, sourceApproval, contractManifestSha256, phase2ContractManifestSha256, phase2ContractRevisions, buildWorkflow } = context;
  const approvedSources = Object.fromEntries(Object.entries(components).map(([key, repository]) => {
    const source = sources?.[key];
    demand(source?.repository === `https://github.com/princessdardan/${repository}.git` && source.requiredChecks === "passed" &&
      isRevision(source.commit) && (sourceApproval?.mode !== AUTOMATIC_SOURCE_APPROVAL_MODE ||
        isGithubId(source.ciRunId) && Number.isSafeInteger(source.ciAttempt) && source.ciAttempt > 0 && source.ciEvent === "push" &&
        /^sha256:[a-f0-9]{64}$/u.test(source.ciWorkflowSha256)), "Exact disposable operator source CI required");
    return [key, Object.fromEntries(["repository", "commit", "requiredChecks", "ciRunId", "ciAttempt", "ciEvent", "ciWorkflowSha256"]
      .filter(field => source[field] !== undefined).map(field => [field, source[field]]))];
  }));
  const { qualificationTargetProfile: _sourceProfile, ...approval } = sourceApproval ?? {};
  const integration = context.integration;
  demand(/^p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}$/u.test(releaseId) &&
    /^sha256:[a-f0-9]{64}$/u.test(contractManifestSha256) && /^sha256:[a-f0-9]{64}$/u.test(phase2ContractManifestSha256) &&
    /^[a-f0-9]{40}$/u.test(sources?.[service]?.commit) &&
    integration?.state === "passed" && releaseId === `p1-${buildWorkflow?.runId}-${buildWorkflow?.attempt}` &&
    hasCandidateSourceApproval({ sources: approvedSources, sourceApproval: approval,
      phase2ContractRevisions, buildWorkflow, contractPhase: "p2" }) &&
    Array.isArray(artifact.entries) && artifact.entries.length > 0 &&
    artifact.entries.every(entry => /^\d{4}_[a-z0-9_]+$/u.test(entry.tag)) && /^[a-f0-9]{64}$/u.test(artifact.sha256),
  "Exact disposable operator source binding required");
  const phase = { contractPhase: "p2", phase2ContractManifestSha256 };
  const frontend = service === "frontend", name = components[service];
  const sqlIdentity = frontend ? "sqlArtifactSha256" : "artifactSha256";
  const schema = { [frontend ? "version" : "schemaVersion"]: 1, serverMajor: 18, [sqlIdentity]: artifact.sha256, catalog: baseline };
  const baselineBytes = frontend ? JSON.stringify(schema) : JSON.stringify(schema, null, 2) + "\n";
  const schemaBaselineSha256 = digest(baselineBytes);
  if (frontend) demand(context.frontendSchemaSha256 === schemaBaselineSha256, "Frontend catalog differs from image qualification");
  const job = { ...phase, operator: "Dardan", environment: "staging", releaseId, sourceCommit: sources[service].commit,
    migrationImageDigest: digestFor(images[`${service}Migration`], service, "migration"), schemaBaselineSha256,
    recoveryRef: "owned/disposable-recreation", target: { ...target, approvedPendingTags: artifact.entries.map(row => row.tag), allowEmptyBootstrap: true } };
  let candidate, candidateBytes;
  if (frontend) {
    // A new disposable input plan assembled from source facts. The actual
    // operator records both outcomes. No attested staging carrier is rewritten.
    candidate = { version: 2, environment: "staging", releaseId, sourceApproval: approval,
      integration: { state: integration.state }, sources: approvedSources, buildWorkflow, phase2ContractRevisions,
      artifacts: { frontendMigration: { image: images.frontendMigration } }, contractManifestSha256, ...phase,
      frontendMigration: { ...phase, sourceCommit: job.sourceCommit, sqlArtifactSha256: artifact.sha256, contractManifestSha256,
        schemaBaselines: { 18: schemaBaselineSha256 } } };
    Object.assign(job, { version: 1, sqlArtifactSha256: artifact.sha256, contractManifestSha256 });
    job.target.runtimeRole = "fixture_runtime";
    candidateBytes = JSON.stringify(candidate);
  } else {
    Object.assign(job, { schemaVersion: 1, kind: "operator-migration", runtimeRole: "fixture_runtime",
      runtimeImageDigest: digestFor(images[`${service}Runtime`], service, "runtime"),
      contractSha256: contractManifestSha256.slice(7), stagingVerification: null, statementTimeoutMs: 120_000, ddlLockTimeoutMs: 5000 });
    Object.assign(job.target, { schemaVersion: 1, service: name, environment: "staging",
      artifactSha256: artifact.sha256, providerIdentityEvidenceRef: "owned/disposable-postgres18" });
  }
  return { baselineBytes, candidateBytes, jobBytes: JSON.stringify(job), job, artifactSha256: artifact.sha256 };
}

export function readNativeOperatorReceipts(service, expected, raw) {
  const database = JSON.parse(raw.database), terminal = JSON.parse(raw.terminal), schema = JSON.parse(raw.schema);
  const frontend = service === "frontend", artifactField = frontend ? "sqlArtifactSha256" : "artifactSha256";
  const target = { host: fixtureHost, port: 5432, database: `lash_her_${service}_p1_test`, user: "fixture_migration", serverMajor: 18 };
  demand(database.status === "DATABASE_VERIFIED" && terminal.status === "DATABASE_VERIFIED" &&
    database.environment === "staging" && database.service === (frontend ? service : components[service]) &&
    database.trafficAuthorized === false && terminal.trafficAuthorized === false &&
    database.releaseId === expected.releaseId && database.sourceCommit === expected.sourceCommit &&
    database.migrationImageDigest === expected.migrationImageDigest &&
    database[artifactField] === schema[artifactField] && database.schemaBaselineSha256 === digest(raw.schema) &&
    schema.serverMajor === 18 && schema[frontend ? "version" : "schemaVersion"] === 1 &&
    Object.entries(target).every(([key, value]) => database.target?.[key] === value) &&
    database.failureCode == null && terminal.failureCode == null &&
    database.contractPhase === "p2" && terminal.contractPhase === "p2" &&
    database.phase2ContractManifestSha256 === expected.phase2ContractManifestSha256 &&
    terminal.phase2ContractManifestSha256 === expected.phase2ContractManifestSha256,
  "Original operator terminal or identity differs");
  const applied = frontend ? database.applied?.length : database.postAppliedCount;
  demand(Number.isSafeInteger(applied) && applied > 0, "Original operator applied count missing");
  if (frontend) {
    demand(database.contractManifestSha256 === expected.contractManifestSha256 &&
      database.schemaVerified === true && database.runtimeRoleVerified === true &&
      Array.isArray(database.before) && database.before.length === 0 && terminal.phase === "database-receipt" &&
      ["version", "service", "environment", "releaseId", "sourceCommit", "migrationImageDigest", "sqlArtifactSha256",
        "contractManifestSha256", "schemaBaselineSha256", "target"].every(key => isDeepStrictEqual(database[key], terminal[key])),
    "Original frontend operator postflight differs");
  } else {
    demand(database.operator === "Dardan" && database.contractSha256 === expected.contractManifestSha256.slice(7) &&
      database.runtimeImageDigest === expected.runtimeImageDigest && database.stagingVerificationRef === null &&
      database.applyStarted === true && database.applyCompleted === true && database.preAppliedCount === 0 &&
      isDeepStrictEqual(database.schemaChecks, ["exact-schema-catalog", "migration-runtime-role-isolation", "runtime-future-dml",
        "runtime-journal-isolation"]) && Object.keys(terminal).length === 4,
    "Original API operator postflight differs");
  }
  return { database, terminal, schema, applied, receiptSha256: digest(raw.database), terminalSha256: digest(raw.terminal),
    schemaBaselineSha256: digest(raw.schema) };
}

export async function runDisposableOperator({ service, plan, directory, cwd, targetUrl, expectedHost, marker, ca,
  operator, command = exec, connect = options => new Client(options) }) {
  const target = requireOwnedOperatorTarget(service, targetUrl, expectedHost);
  demand(plan.job.environment === "staging" && Object.entries(target).every(([key, value]) => plan.job.target[key] === value),
    "Production or mismatched operator input refused");
  demand(Array.isArray(operator) && operator.length > 0 && typeof operator[0] === "string" &&
    (service === "frontend" ? /\/frontend-(?:image|migration)\.mjs$/u : /\/run-operator-migration\.(?:js|ts)$/u).test(operator.at(-1)),
  "Exact source operator entry point required");
  const credentials = new URL(targetUrl);
  const client = connect({ host: expectedHost, database: target.database, port: target.port, user: target.user,
    password: credentials.password, ssl: { ca: await readFile(ca, "utf8"), rejectUnauthorized: true },
    enableChannelBinding: true, connectionTimeoutMillis: 5000 });
  await client.connect();
  try { await verifyOwnedDatabase(client, target, marker); } finally { await client.end(); }
  const root = resolve(directory), receipts = join(root, "receipts");
  await mkdir(root, { mode: 0o700 });
  await mkdir(receipts, { mode: 0o700 });
  const job = join(root, "job.json"), schema = join(root, "schema.json"), candidate = join(root, "candidate.json");
  await writeFile(job, plan.jobBytes, { mode: 0o600, flag: "wx" });
  await writeFile(schema, plan.baselineBytes, { mode: 0o600, flag: "wx" });
  if (plan.candidateBytes) await writeFile(candidate, plan.candidateBytes, { mode: 0o600, flag: "wx" });
  const args = [...operator, "--execute", ...(service === "frontend" ? [candidate] : []),
    job, schema, "--confirm", `staging/${plan.job.releaseId}`, receipts];
  try {
    await command(process.execPath, args, { cwd, env: { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: ca, DATABASE_TARGET: "staging",
      [service === "frontend" ? "FRONTEND_STAGING_MIGRATION_DATABASE_URL" : "STAGING_DATABASE_URL"]: targetUrl },
    timeout: 210_000, maxBuffer: 65_536 });
  } catch { throw new Error("Disposable source operator failed or requires inspection"); }
  const bytes = { schema: Buffer.from(plan.baselineBytes) };
  for (const [key, name] of [["database", "database-receipt.json"], ["terminal", "job-outcome.json"]]) {
    const fd = await open(join(receipts, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await fd.stat();
      demand(stat.isFile() && stat.uid === process.geteuid() && (stat.mode & 0o777) === 0o600 && stat.nlink === 1 &&
        stat.size > 0 && stat.size <= 96_000, "Invalid original operator receipt");
      bytes[key] = await fd.readFile();
    } finally { await fd.close(); }
  }
  return readNativeOperatorReceipts(service, { ...plan.job,
    contractManifestSha256: plan.job.contractManifestSha256 ?? `sha256:${plan.job.contractSha256}` }, bytes);
}
