/** Offline child rehearsal. Run inside the owned PostgreSQL network namespace. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { frontendMigrationArtifact, prepareFrontendMigration, verifyRuntime } from "./frontend-migration.mjs";
import { readMigrationCatalog as frontendCatalog } from "./frontend-schema.mjs";
import { disposableOperatorPlan, requireOwnedOperatorTarget, runDisposableOperator } from "./ephemeral-staging/native-operator-job.mjs";
import { nativeOperatorReference } from "./ephemeral-staging/native-operator-reference.mjs";
import { prepareNativeProductionBundle } from "./prepare-migrations.mjs";
import { bindStagingCandidateProfile } from "./artifact-candidate.mjs";
import { STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE, resolveQualificationTargetProfile } from "./qualification-target-profile.mjs";
import { getNativeOperatorEvidence, putNativeOperatorEvidence } from "./ephemeral-staging/native-operator-custody.mjs";
import { acceptanceEvidence } from "./staging-acceptance/evidence.mjs";
import { materializeCheckedNativeInputs } from "./production-deployment/checked-native-bundle.mjs";
import { PRODUCTION_DATABASE_HOST, PRODUCTION_PROJECT, releaseBinding, stableJson } from "./production-deployment/policy.mjs";
import { successorBundleInputs } from "./production-deployment/successor-bundle-inputs.mjs";
import { privateTlsPolicies } from "./configuration.mjs";

const digest = data => createHash("sha256").update(data).digest("hex");
const services = ["frontend", "course", "community"];
const host = "postgres.fixture.internal";
const exec = promisify(execFile);

async function rehearsal(spec) {
  assert.equal(process.env.OWNED_NATIVE_OPERATOR_REHEARSAL, "1");
  assert.deepEqual(Object.keys(spec.roots).sort(), [...services].sort());
  const frontend = frontendMigrationArtifact();
  const { marker, ca, roots, output, checkout } = spec;
  await mkdir(output, { mode: 0o700 });
  const fakePassword = "e".repeat(64);
  const url = (name, suffix) => `postgresql://fixture_migration:${fakePassword}@${host}:5432/lash_her_${name}_p1_${suffix}?sslmode=verify-full`;
  const trigger = spec.trigger ?? "community";
  const sources = Object.fromEntries(services.map((name, index) => [name, { commit: checkout[name],
    repository: `https://github.com/princessdardan/lash-her-${name === "frontend" ? name : name + "-api"}.git`,
    requiredChecks: "passed", ciRunId: String(11000 + index), ciAttempt: 1, ciEvent: "push",
    ciWorkflowSha256: `sha256:${digest(`reviewed-${name}-ci`)}` }]));
  const context = { releaseId: "p1-10101-1", sources, integration: { state: "passed" },
    sourceApproval: { mode: "trusted-main-ci", runId: "10101", runAttempt: 1, verifiedAt: "2026-12-17T00:00:00.000Z",
      trigger: { source: trigger, event: trigger === "frontend" ? "workflow_run" : "repository_dispatch", commit: sources[trigger].commit,
        ciRunId: sources[trigger].ciRunId, ciAttempt: sources[trigger].ciAttempt, actorGithubUserId: "11000" } },
    buildWorkflow: { repository: "princessdardan/lash-her-frontend", ref: "refs/heads/main", commit: checkout.frontend,
      runId: "10101", attempt: "1" },
    phase2ContractRevisions: { course: checkout.course, community: checkout.community, enrollmentEvent: checkout.community },
    contractManifestSha256: frontend.contractManifestSha256, phase2ContractManifestSha256: frontend.phase2ContractManifestSha256 };
  const images = Object.fromEntries(services.flatMap(name => (name === "frontend" ? ["migration"] : ["migration", "runtime"])
    .map(kind => [name + (kind === "migration" ? "Migration" : "Runtime"),
      `ghcr.io/princessdardan/lash-her-platform-${name}-${kind}@sha256:${digest(`owned-qualification-${name}-${kind}`)}`])));
  images.gateway = `ghcr.io/princessdardan/lash-her-platform-gateway@sha256:${digest("owned-gateway")}`;
  const counts = {}, apiValidator = {}, native = {}, originals = {}, proofJournals = {};
  let frontendPlan;
  for (const service of services) {
    const cwd = roots[service], migrationsDirectory = join(cwd, "drizzle");
    let artifact, verifyRole, readCatalog, operator;
    if (service === "frontend") {
      artifact = { sha256: frontend.sqlArtifactSha256,
        entries: frontend.manifest.entries.map(({ tag, hash, folderMillis: when }) => ({ tag, hash, when })) };
      verifyRole = (client, after) => verifyRuntime(client, { runtimeRole: "fixture_runtime", user: "fixture_migration" }, after);
      readCatalog = frontendCatalog;
      operator = [spec.frontendCli];
    } else {
      const api = await import(pathToFileURL(join(cwd, "dist-migration/src/db/operator-migration.js")));
      const migration = await import(pathToFileURL(join(cwd, "dist-migration/src/db/migration-lineage.js")));
      const catalog = await import(pathToFileURL(join(cwd, "dist-migration/src/db/migration-schema.js")));
      const packageName = `lash-her-${service}-api`;
      const pinned = migration.loadMigrationArtifact(migrationsDirectory, packageName);
      artifact = { sha256: pinned.artifactSha256, entries: pinned.entries };
      verifyRole = (client, after) => api.verifyOperatorRoles(client, "fixture_migration", "fixture_runtime",
        after, { service: packageName, environment: "staging" });
      readCatalog = catalog.readMigrationCatalog;
      operator = [join(cwd, "dist-migration/scripts/run-operator-migration.js")];
      apiValidator[service] = (job, baseline) => api.prepareOperatorMigration(JSON.stringify(job), baseline, migrationsDirectory, packageName);
    }
    const catalog = await nativeOperatorReference({ service, url: url(service, "native_ref"), host, marker, ca,
      migrationsDirectory, artifact, verifyRole, readCatalog });
    if (service === "frontend") {
      const baseline = { version: 1, serverMajor: 18, sqlArtifactSha256: artifact.sha256, catalog };
      context.frontendSchemaSha256 = digest(JSON.stringify(baseline));
    }
    const targetUrl = url(service, "test");
    const target = requireOwnedOperatorTarget(service, targetUrl, host);
    const plan = disposableOperatorPlan({ service, target, artifact, baseline: catalog, context, images });
    if (service === "frontend") for (const source of services) {
      const check = structuredClone(context);
      check.sourceApproval.trigger = { source, event: source === "frontend" ? "workflow_run" : "repository_dispatch",
        commit: sources[source].commit, ciRunId: sources[source].ciRunId, ciAttempt: sources[source].ciAttempt, actorGithubUserId: "11000" };
      const inputs = () => disposableOperatorPlan({ service, target, artifact, baseline: catalog, context: check, images });
      assert.equal(JSON.parse(inputs().candidateBytes).sourceApproval.trigger.source, source);
      check.sourceApproval.trigger.ciAttempt++;
      assert.throws(inputs, /source binding/u);
      check.sourceApproval.trigger.ciAttempt--;
      delete check.sources[source].ciWorkflowSha256;
      assert.throws(inputs, /source CI/u);
    }
    const directory = join(output, service);
    const report = await runDisposableOperator({ service, plan, directory, cwd, targetUrl, expectedHost: host, marker, ca, operator,
      async command(...args) {
        try { return await exec(...args); } catch (error) {
          const code = /"(?:code|failureCode)":"([A-Z0-9_]+)"/u.exec(error.stderr ?? "")?.[1];
          process.stderr.write(`Synthetic ${service} operator failure (${code ?? error.code ?? error.name})\n`);
          throw error;
        }
      } });
    const count = service === "frontend" ? report.database.applied.length : report.database.postAppliedCount;
    assert.equal(count, artifact.entries.length);
    counts[service] = count;
    native[service] = report;
    proofJournals[service] = digest(JSON.stringify(artifact.entries.map(row => [row.hash, String(row.when)])));
    if (service === "frontend") frontendPlan = plan;
    originals[service] = { schema: await readFile(join(directory, "schema.json")),
      database: await readFile(join(directory, "receipts/database-receipt.json")),
      terminal: await readFile(join(directory, "receipts/job-outcome.json")) };
    await writeFile(join(directory, "owned-evidence.json"), JSON.stringify({ receiptSha256: report.receiptSha256,
      terminalSha256: report.terminalSha256, schemaBaselineSha256: report.schemaBaselineSha256 }), { mode: 0o600, flag: "wx" });
  }

  // Exercise preparation only. Preserve original staging receipt bytes and
  // validate production-shaped jobs without opening a production database.
  const workload = resolveQualificationTargetProfile(STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE).frontend;
  const compose = await readFile(join(roots.frontend, "ops/platform/compose.yaml"));
  const privateTls = privateTlsPolicies();
  const candidate = bindStagingCandidateProfile({ ...JSON.parse(frontendPlan.candidateBytes), sources: context.sources,
    workload: { projectId: workload.projectId, environment: workload.workloadEnvironment },
    approval: { state: "pending", approvedAt: null, releaseId: context.releaseId, environment: "staging" },
    runtime: { composeSha256: `sha256:${digest(compose)}`, privateTlsPolicies: privateTls },
    artifacts: Object.fromEntries(Object.entries(images).map(([key, image]) => [key, { image, scan: "passed",
      sbomSha256: `sha256:${digest(`owned-${key}-sbom`)}`, provenanceSha256: `sha256:${digest(`owned-${key}-provenance`)}` }])) }, "refs/heads/main");
  const abstractSettings = { environment: "production", workload: { projectId: "prj_ownedProduction", environment: "production" },
    services: Object.fromEntries(["course", "community"].map(name => [name, {
      host: "deployment-target.owned.invalid", port: 5432, database: `owned_${name}_validation`,
      user: "owned_migration", runtimeRole: "owned_runtime", serverMajor: 18, approvedPendingTags: [],
      allowEmptyBootstrap: false, recoveryRef: "owned/validation", providerIdentityEvidenceRef: "owned/validation",
    }])), frontend: { host: "deployment-target.owned.invalid", port: 5432, database: "owned_frontend_validation", user: "owned_migration",
      runtimeRole: "owned_runtime", serverMajor: 18, approvedPendingTags: [], allowEmptyBootstrap: false, recoveryRef: "owned/validation" } };
  const candidateBytes = Buffer.from(JSON.stringify(candidate));
  // The hosted authority would supply the index from GitHub attestation. In
  // this network-disabled rehearsal it is derived only from the files above.
  const staged = { kind: "accepted-staging-bundle-inputs", version: 1, releaseId: candidate.releaseId, launchNonce: marker,
    candidateSha256: digest(candidateBytes), sources: context.sources, images,
    operatorReceipts: Object.fromEntries(services.map(name => [name, { version: 1, databaseSha256: native[name].receiptSha256,
      terminalSha256: native[name].terminalSha256, schemaBaselineSha256: native[name].schemaBaselineSha256 }])),
    syntheticMigrations: Object.fromEntries(services.map(name => [name, { applied: counts[name] }])),
    nativeMigrations: Object.fromEntries(services.map(name => [name, { schemaBaselineSha256: native[name].schemaBaselineSha256,
      artifactSha256: native[name].database[name === "frontend" ? "sqlArtifactSha256" : "artifactSha256"] }])) };
  const recipient = generateKeyPairSync("x25519");
  let ciphertext;
  const reference = await putNativeOperatorEvidence({ identity: staged, index: staged.operatorReceipts, originals,
    recipient: recipient.publicKey.export({ format: "pem", type: "spki" }), async put({ bytes, checksum }) {
      ciphertext = bytes;
      return { VersionId: "owned-test-version", ChecksumSHA256: checksum, ServerSideEncryption: "AES256" };
    } });
  const read = async ({ checksum, versionId }) => ({ metadata: { VersionId: versionId, ContentLength: ciphertext.length,
    ChecksumSHA256: checksum, ServerSideEncryption: "AES256" }, bytes: ciphertext });
  const opened = await getNativeOperatorEvidence({ identity: staged, index: staged.operatorReceipts, recipient: recipient.privateKey, reference, read });
  assert.deepEqual(opened, originals);
  const prepare = (raw = opened, proof = staged) => prepareNativeProductionBundle(candidate, candidateBytes, abstractSettings, proof, raw);
  const bundle = prepare();
  for (const name of ["course", "community"]) {
    const prepared = apiValidator[name](bundle.jobs[name], bundle.baselines[name]);
    assert.equal(prepared.manifest.stagingVerification.artifactSha256, native[name].database.artifactSha256);
  }
  prepareFrontendMigration(bundle.release, bundle.jobs.frontend, JSON.parse(bundle.baselines.frontend));
  for (const name of services) {
    assert.throws(() => prepare({ ...originals, [name]: { ...originals[name], terminal: Buffer.concat([originals[name].terminal, Buffer.from(" ")]) } }));
    const { [name]: _missing, ...incomplete } = staged.operatorReceipts;
    assert.throws(() => prepare(originals, { ...staged, operatorReceipts: incomplete }));
  }

  // Provider-free simulation of a previously authenticated stage. The raw
  // operator artifacts are genuine. Browser, review and recovery metadata
  // are local boundary fixtures and cannot authorize a release.
  const at = Date.now(), timestamp = offset => new Date(at + offset).toISOString();
  const { repository, ref, runId, attempt, commit } = context.buildWorkflow;
  const candidateRun = { repository, ref, runId, attempt, commit }, stagingRun = { ...candidateRun, runId: "12001" };
  const selected = { candidate, candidateSha256: staged.candidateSha256, workflow: candidateRun };
  const stage = { version: 3, profile: "ephemeral-staging-synthetic", state: "passed", releaseId: candidate.releaseId,
    candidateSha256: staged.candidateSha256, launchNonce: marker, templateSha256: digest("fixture template"),
    candidateRun, stagingRun, verifiedAt: timestamp(-1000), expiresAt: timestamp(3600_000),
    deployment: { id: "dpl_ownedStage", url: "https://owned-stage.vercel.app", projectId: "prj_ownedStage", teamId: "team_ownedStage" },
    hostChecks: { courseId: randomUUID(), userId: randomUUID(), workerRestartVerified: true, operatorEvidence: reference,
      workers: ["course-publisher", "course-snapshot", "course-media", "course-export-cleanup", "community-worker"],
      migrations: Object.fromEntries(services.map(name => [name, { image: images[`${name}Migration`], applied: counts[name],
        operatorReceipts: staged.operatorReceipts[name], native: { ...staged.nativeMigrations[name], version: 1,
          status: "native-disposable-verified", serverMajor: 18, journalSha256: proofJournals[name], migrationLoginClosed: true,
          runtimeRoleVerified: true, readOnlyPostflight: true } }])) } };
  const stageBytes = Buffer.from(JSON.stringify(stage));
  const acceptance = acceptanceEvidence(stage, stageBytes, { state: "browser-verified", launchNonce: marker, challenge: "b".repeat(32),
    deploymentId: stage.deployment.id, storefront: true, authentication: true, newEnrollment: true, communityProjection: true },
  { state: "authorized-then-canceled", provider: "square-sandbox", amount: 100, currency: "CAD", referenceSha256: digest("fixture square") }, new Date(at));
  const acceptanceBytes = Buffer.from(JSON.stringify(acceptance));
  const binding = releaseBinding(selected, stage, digest(acceptanceBytes), stagingRun, "12002");
  const staging = successorBundleInputs(binding, candidate, stage, stageBytes, acceptance, acceptanceBytes);
  const target = name => ({ ...(name === "frontend" ? abstractSettings.frontend : abstractSettings.services[name]), host: PRODUCTION_DATABASE_HOST,
    database: `lash_her_${name}_production`, user: `lash_her_${name}_production_migration`, runtimeRole: `lash_her_${name}_production_runtime` });
  const materialSettings = { environment: "production", workload: { projectId: PRODUCTION_PROJECT, environment: "production" },
    frontend: target("frontend"), services: { course: target("course"), community: target("community") } };
  const forwardImages = { gateway: images.gateway, courseRuntime: images.courseRuntime, communityRuntime: images.communityRuntime };
  const runtime = { apiImages: forwardImages, serving: { id: "dpl_fixturePrior", producerSha256: digest("prior"), commit: "f".repeat(40) } };
  const recovery = { baseVersionSha256: digest("base"), archiveHeadSha256: digest("terminal"), restoreDrillSha256: digest("restored"),
    snapshotSha256: digest("snapshot"), archiveObservedAt: timestamp(-500) };
  const compatibilityKeys = generateKeyPairSync("ed25519");
  const kind = "production-rollback-compatibility";
  const payload = { version: 1, candidateSha256: binding.candidateSha256, releaseId: binding.releaseId,
    verifiedAt: timestamp(0), forwardImages, fallbackImages: runtime.apiImages, forwardFrontendCommit: commit,
    fallbackFrontend: runtime.serving, postMigrationJournals: proofJournals, oldAndNewRuntimePassed: true, backwardCompatible: true, databaseRestore: false };
  const compatibilityBytes = Buffer.from(stableJson({ version: 1, kind, payload, signature: sign(null,
    Buffer.from(stableJson([1, kind, payload])), compatibilityKeys.privateKey).toString("base64url") }));
  const options = { binding, custody: { candidateBytes, stageBytes, acceptanceBytes }, staging, settings: materialSettings,
    recipient: recipient.privateKey, store: { read }, recovery, runtime, compatibilityBytes,
    compatibilityPublicKey: compatibilityKeys.publicKey.export({ format: "pem", type: "spki" }), directory: output, now: at };
  await assert.rejects(materializeCheckedNativeInputs({ ...options, recovery: { ...recovery, archiveObservedAt: timestamp(-901_000) } }),
    /restore observation/u);
  await assert.rejects(materializeCheckedNativeInputs({ ...options, recipient: generateKeyPairSync("x25519").privateKey }));
  await assert.rejects(materializeCheckedNativeInputs({ ...options, compatibilityBytes: Buffer.from("{}") }), /evidence required/u);
  const checked = await materializeCheckedNativeInputs(options);
  for (const name of services) {
    assert.deepEqual(await readFile(join(checked, `staging/${name}/database-receipt.json`)), originals[name].database);
    assert.deepEqual(await readFile(join(checked, `staging/${name}/job-outcome.json`)), originals[name].terminal);
    assert.deepEqual(await readFile(join(checked, `schema/${name}.json`)), originals[name].schema);
  }
  assert.deepEqual(await readFile(join(checked, "staging/acceptance.json")), acceptanceBytes);
  const fixture = join(output, "read-only-fixture"), configuration = join(fixture, "configuration");
  await mkdir(fixture, { mode: 0o700 });
  await mkdir(configuration, { mode: 0o700 });
  const save = (name, value) => writeFile(join(configuration, name), stableJson(value), { mode: 0o600, flag: "wx" });
  await save("runtime.json", { version: 1, environment: "production", releaseId: binding.releaseId, hostMachineId: marker,
    previousReleaseRef: "p1-100-1", maintenanceRef: "owned/read-only" });
  await save("gateway.json", { appEnv: "production", environment: "production", projectId: PRODUCTION_PROJECT, maintenance: true,
    publicHost: "fixture.example.invalid", courseOrigin: "https://course-tls:8443", communityOrigin: "https://community-tls:8443",
    tlsKeyFile: "/tls/key.pem", tlsCertFile: "/tls/cert.pem", upstreamCaFile: "/tls/ca.pem" });
  await save("course-tls.json", privateTls.course);
  await save("community-tls.json", privateTls.community);
  await writeFile(join(fixture, "compose.yaml"), compose, { mode: 0o600, flag: "wx" });
  process.stdout.write(JSON.stringify({ counts, sourceOperatorReceipts: 6, productionJobValidators: 3, checkedNativeMaterialization: true }) + "\n");
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    assert.equal(process.argv.length, 3);
    await rehearsal(JSON.parse(await readFile(process.argv[2])));
  } catch (error) {
    // This process is isolated and receives only fixed synthetic fixture credentials.
    process.stderr.write(`Owned operator rehearsal failed (${error.code ?? error.name}): ${error.message}\n`);
    process.exitCode = 1;
  }
}
