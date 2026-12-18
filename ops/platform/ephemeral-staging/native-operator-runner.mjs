import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { disposableOperatorPlan, requireOwnedOperatorTarget, runDisposableOperator } from "./native-operator-job.mjs";
import { nativeOperatorReference } from "./native-operator-reference.mjs";

const ownedHost = "postgres.fixture.internal";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const load = (root, file) => import(pathToFileURL(join(root, file)));

export async function rehearseNativeOperator({ service, context, images, marker, targetUrl, referenceUrl,
  ca, directory, root, frontendCli, command }) {
  const target = requireOwnedOperatorTarget(service, targetUrl, ownedHost);
  requireOwnedOperatorTarget(service, referenceUrl, ownedHost, true);
  const migrationsDirectory = join(root, "drizzle");
  let artifact, operator, readCatalog, verifyRole;
  if (service === "frontend") {
    const frontend = await load(root, "ops/platform/frontend-migration.mjs");
    const pinned = frontend.frontendMigrationArtifact(root);
    artifact = { sha256: pinned.sqlArtifactSha256,
      entries: pinned.manifest.entries.map(({ tag, hash, folderMillis: when }) => ({ tag, hash, when })) };
    operator = [frontendCli ?? join(root, "ops/platform/frontend-image.mjs")];
    if (frontendCli === undefined) {
      const { verifyPackagedFrontendSource } = await load(root, "ops/platform/frontend-image-source.mjs");
      verifyPackagedFrontendSource(root, context.sources.frontend.commit);
    }
    ({ readMigrationCatalog: readCatalog } = await load(root, "ops/platform/frontend-schema.mjs"));
    verifyRole = (client, after) => frontend.verifyRuntime(client, { runtimeRole: "fixture_runtime", user: "fixture_migration" }, after);
  } else {
    const migration = await load(root, "dist-migration/src/db/migration-lineage.js");
    const { verifyOperatorRoles } = await load(root, "dist-migration/src/db/operator-migration.js");
    ({ readMigrationCatalog: readCatalog } = await load(root, "dist-migration/src/db/migration-schema.js"));
    const name = `lash-her-${service}-api`;
    const pinned = migration.loadMigrationArtifact(migrationsDirectory, name);
    artifact = { sha256: pinned.artifactSha256, entries: pinned.entries };
    operator = [join(root, "dist-migration/scripts/run-operator-migration.js")];
    verifyRole = (client, after) => verifyOperatorRoles(client, "fixture_migration", "fixture_runtime",
      after, { service: name, environment: "staging" });
  }
  const baseline = await nativeOperatorReference({ service, url: referenceUrl, host: ownedHost, marker, ca,
    migrationsDirectory, artifact, verifyRole, readCatalog });
  const plan = disposableOperatorPlan({ service, target, artifact, baseline, context, images });
  const result = await runDisposableOperator({ service, plan, directory, cwd: root, targetUrl, expectedHost: ownedHost, marker, ca, operator, command });
  if (result.applied !== artifact.entries.length) throw new Error("Native operator did not verify the full staged chain");
  return { status: "OWNED_PUBLISHED_SQL_APPLIED_ONCE", database: target.database, applied: result.applied,
    native: { version: 1, status: "native-disposable-verified", serverMajor: 18, artifactSha256: artifact.sha256,
      journalSha256: digest(JSON.stringify(artifact.entries.map(entry => [entry.hash, String(entry.when)]))),
      schemaBaselineSha256: result.schemaBaselineSha256, runtimeRoleVerified: true, readOnlyPostflight: true },
    operatorReceipts: { version: 1, databaseSha256: result.receiptSha256, terminalSha256: result.terminalSha256,
      schemaBaselineSha256: result.schemaBaselineSha256 } };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length !== 2 || process.env.EPHEMERAL_NATIVE_OPERATOR !== "1") throw new Error("Owned operator execution is disabled");
    const { service, context, images, marker } = JSON.parse(await readFile("/owned/input/operator.json"));
    const output = await rehearseNativeOperator({ service, context, images, marker, root: "/app",
      targetUrl: process.env.EPHEMERAL_OPERATOR_TARGET_URL, referenceUrl: process.env.EPHEMERAL_OPERATOR_REFERENCE_URL,
      directory: "/owned/output/native", ca: "/owned/input/postgres-ca.pem" });
    process.stdout.write(JSON.stringify(output) + "\n");
  } catch { process.stderr.write("Owned native migration operator refused\n"); process.exitCode = 1; }
}
