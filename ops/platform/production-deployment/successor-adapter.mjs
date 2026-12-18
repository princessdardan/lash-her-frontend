import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readBoundedJson } from "../release-inputs.mjs";
import { VERCEL_PROJECT_BINDINGS } from "../../../src/lib/env/application-environment.mjs";
import { isDigest } from "../ephemeral-staging/policy.mjs";
import { nativeOperatorStorage } from "../ephemeral-staging/native-operator-storage.mjs";
import { observeDatabasePlan, observeMigrationReceipts, observeRecovery } from "./successor-evidence.mjs";
import { recoveryArchive } from "./recovery-archive.mjs";
import { VerifiedInventoryMismatch, verifyProductionInventory } from "./production-inventory.mjs";
import { verifyAutomaticForwardSql, verifyRollbackCompatibility } from "./migration-compatibility.mjs";
import { verifyPublicCommerce } from "./public-smoke.mjs";
import { frontendChanges, PRODUCTION_PROJECT, same, sha256,
  stableJson, verifyFrontendExecutablePlan, verifyOperatorEnvelope, verifyPaymentState, verifyPreflight, verifyRoutedWriter } from "./policy.mjs";

export const SUCCESSOR_CONFIG = "/etc/lash-her/automatic-production/operator.json";
export const SUCCESSOR_DRIVER = "/usr/local/libexec/lash-her/successor-release-driver";
export const SUCCESSOR_BUNDLE_CHECK = "/usr/local/libexec/lash-her/automatic-production/successor_bundle_check.py";
const releaseRoot = "/var/lib/lash-her/automatic-production/releases";
const containerReceipt = /^p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}\/results\/p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}\/(frontend|course|community)\/(database-receipt|job-outcome)\.json$/u;
const VERCEL_TEAM = VERCEL_PROJECT_BINDINGS.teamId;
const names = ["lashher.com", "lash-her-frontend.vercel.app"];
const deploymentId = id => typeof id === "string" && /^dpl_[A-Za-z0-9]+$/u.test(id);
const require = (condition, message) => { if (!condition) throw new Error(message); };
const mutating = new Set(["stage-pair", "migrate", "install-api-runtime", "transfer-and-promote", "rollback", "rollback-apis"]);
const commonCapabilities = ["inspect", "read-migration-sql", "migrate", "install-api-runtime", "payment-state", "rollback-apis"];
const migrationCredentials = ["FRONTEND_PROD_MIGRATION_DATABASE_URL", "COURSE_PROD_DATABASE_URL", "COMMUNITY_PROD_DATABASE_URL"];
const tlsCallers = ["course-api", "course-publisher", "course-snapshot", "community-api", "community-worker"];
const frontendCredentials = ["PRODUCTION_SUCCESSOR_FRONTEND_DATABASE_URL", "PRODUCTION_SUCCESSOR_RELAY_LANE_A_PROOF",
  "PRODUCTION_SUCCESSOR_RELAY_LANE_B_PROOF", "PRODUCTION_VERCEL_READ_TOKEN", "PRODUCTION_SUCCESSOR_VERCEL_BYPASS"];
const apiServices = { gateway: "gateway", "course-tls": "gateway", "community-tls": "gateway",
  "course-api": "courseRuntime", "course-publisher": "courseRuntime", "course-snapshot": "courseRuntime",
  "course-media": "courseRuntime", "course-export-cleanup": "courseRuntime",
  "community-api": "communityRuntime", "community-worker": "communityRuntime" };

// The independently signed rehearsal binds the immutable deployment ID to the
// measured executable. Provider metadata supplies a separate consistency check.
export function verifyExecutableDeployment(value, qualified, staged) {
  require(value?.id === qualified.deployment.id && value.projectId === PRODUCTION_PROJECT && value.ownerId === VERCEL_TEAM &&
    value.target === "production" && value.readyState === "READY" && value.public === false && value.deletedAt == null &&
    value.gitSource?.type === "github" && String(value.gitSource.repoId) === "1114139712" &&
    value.gitSource.sha === qualified.deployment.commit && value.meta?.lashReleaseId === qualified.releaseId &&
    value.meta?.lashQualification == null && value.meta?.lashExecutableSha256 === qualified.immutableExecutableSha256 &&
    value.meta?.lashBuildAttestationSha256 === qualified.buildAttestationSha256 &&
    value.meta?.lashRuntimeConfigSha256 === qualified.runtimeConfigSha256 &&
    (!staged || value.readySubstate === "STAGED" && value.aliasAssigned === false && Array.isArray(value.alias) && value.alias.length === 0),
  "Vercel deployment differs from the signed executable rehearsal");
}

export function readRootEvidence(path, permission = "private") {
  const fromImage = permission === "container-receipt";
  if (fromImage) {
    const names = path.slice(releaseRoot.length + 1).split("/");
    require(path.startsWith(`${releaseRoot}/`) && containerReceipt.test(names.join("/")) && names[0] === names[2],
      "Unexpected migration container receipt path");
    let parent = releaseRoot;
    for (const [index, name] of ["", ...names.slice(0, -1)].entries()) {
      if (name) parent = join(parent, name);
      const stat = lstatSync(parent);
      require(stat.isDirectory() && stat.uid === (index === 4 ? 65532 : 0) && (stat.mode & 0o777) === 0o700,
        "Migration receipt directory ownership refused");
    }
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    require(stat.isFile() && stat.uid === (fromImage ? 65532 : 0) && stat.nlink === 1 && (stat.size > 0 || permission === "boot-id") && stat.size <= 2_000_000 &&
      (permission === "executable" ? (stat.mode & 0o022) === 0 && (stat.mode & 0o100) !== 0 :
        permission === "machine-id" ? path === "/etc/machine-id" && (stat.mode & 0o022) === 0 :
          permission === "boot-id" ? path === "/proc/sys/kernel/random/boot_id" && (stat.mode & 0o022) === 0 : (stat.mode & 0o777) === 0o600),
    "Successor operator input ownership or mode refused");
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

function runFixed(file, argv, options) {
  try {
    return execFileSync(file, argv, { ...options, maxBuffer: 2_000_000, timeout: options.timeout ?? 15_000 });
  } catch { throw new Error("Fixed successor operator command failed"); }
}

export function createSuccessorAdapter(settings, { env = process.env, read = readRootEvidence, run = runFixed,
  fetch = globalThis.fetch, now = Date.now } = {}) {
  require(settings?.version === 1 && isDigest(settings.machineIdSha256) && isDigest(settings.driverSha256) &&
    isDigest(settings.writerTargetSha256) && isDigest(settings.squareConfigSha256) && typeof settings.restoreEvidencePublicKey === "string" &&
    createPublicKey(settings.restoreEvidencePublicKey).asymmetricKeyType === "ed25519" &&
    Array.isArray(settings.scheduleNames) && settings.scheduleNames.length === 9 &&
    new Set(settings.scheduleNames).size === 9 && settings.scheduleNames.every(name => /^[a-zA-Z0-9_-]{1,128}$/u.test(name)),
  "Reviewed successor host configuration required");
  const baseEnv = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/root", LANG: "C" };
  const docker = (args, input) => run("/usr/bin/docker", ["--host", "unix:///var/run/docker.sock", ...args],
    { env: baseEnv, ...(input ? { input } : {}), stdio: [input ? "pipe" : "ignore", "pipe", "ignore"] });
  const query = (database, sql) => {
    require(["postgres", "lash_her_frontend_production", "lash_her_course_production", "lash_her_community_production"].includes(database),
      "Production database selector refused");
    return JSON.parse(docker(["exec", "-u", "postgres", "lash-her-production-postgres",
      "psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-d", database, "-c",
      `BEGIN READ ONLY; SET LOCAL statement_timeout='3s'; ${sql}; COMMIT;`]));
  };
  const { headObject, getManifest } = recoveryArchive(run === runFixed ? undefined :
    async (file, args, options) => ({ stdout: run(file, args, options) }));

  function checkInstallation() {
    require(sha256(read("/etc/machine-id", "machine-id").toString("utf8").trim()) === settings.machineIdSha256,
      "Successor host machine identity differs");
    let installed;
    try { installed = read(SUCCESSOR_DRIVER, "executable"); }
    catch { throw new Error("Required reviewed successor release driver is missing"); }
    require(sha256(installed) === settings.driverSha256, "Successor driver installation digest differs");
  }
  function driver(action, input, lock) {
    checkInstallation();
    const needsLock = mutating.has(action);
    if (needsLock) {
      require(Number.isInteger(lock?.fd), "Retained production host lock required");
      lock.verify();
    }
    // The request never selects a binary, path, command, credential or shell.
    // The reviewed driver receives only its fixed operation and bounded inputs.
    const transfer = ["transfer-and-promote", "rollback"].includes(action);
    return JSON.parse(run(SUCCESSOR_DRIVER, [action], {
      input: stableJson(input), timeout: needsLock ? 360_000 : 30_000,
      env: { ...baseEnv, LASH_SUCCESSOR_PRODUCTION_OPERATOR_ENABLED: env.LASH_SUCCESSOR_PRODUCTION_OPERATOR_ENABLED,
        LASH_SUCCESSOR_SQUARE_REPLAY_ENABLED: env.LASH_SUCCESSOR_SQUARE_REPLAY_ENABLED,
        LASH_SUCCESSOR_DRIVER_SHA256: settings.driverSha256,
        ...Object.fromEntries((action === "migrate" ? migrationCredentials : action === "stage-pair" ? frontendCredentials :
          transfer ? ["PRODUCTION_SUCCESSOR_VERCEL_TOKEN"] : [])
          .map(key => [key, env[key]])) },
      stdio: ["pipe", "pipe", "ignore", ...(needsLock ? [lock.fd] : [])],
    }));
  }
  async function vercel(path) {
    require(env.PRODUCTION_VERCEL_READ_TOKEN, "Scoped production Vercel observer credential required");
    const separator = path.includes("?") ? "&" : "?";
    return readBoundedJson(await fetch(`https://api.vercel.com${path}${separator}teamId=${VERCEL_TEAM}`, {
      headers: { authorization: `Bearer ${env.PRODUCTION_VERCEL_READ_TOKEN}` }, redirect: "error", signal: AbortSignal.timeout(8000),
    }));
  }
  async function routes() {
    const entries = await Promise.all(names.map(async alias => {
      const value = await vercel(`/v4/aliases/${alias}?projectId=${PRODUCTION_PROJECT}`);
      require(value.alias === alias && value.projectId === PRODUCTION_PROJECT && deploymentId(value.deploymentId) &&
        value.deletedAt == null && !value.redirect && value.redirectStatusCode == null && value.microfrontends == null,
      "Exact Vercel production alias required");
      return [alias, value.deploymentId];
    }));
    return Object.fromEntries(entries);
  }
  async function providerPlan(runtime, frontendDeployments, executables) {
    const project = await vercel(`/v9/projects/${PRODUCTION_PROJECT}?rollbackInfo=true`);
    require(project.id === PRODUCTION_PROJECT && project.accountId === VERCEL_TEAM && project.link?.repoId?.toString() === "1114139712" &&
      project.targets?.production?.id === runtime.serving.id && project.crons?.disabledAt == null &&
      (project.rollingRelease == null || project.rollingRelease.enabled === false) &&
      (project.lastAliasRequest == null || ["succeeded", "failed", "skipped"].includes(project.lastAliasRequest.jobStatus)) &&
      same(await routes(), runtime.aliases), "Production project or routing differs");
    const schedules = await vercel(`/v1/schedules?projectId=${PRODUCTION_PROJECT}&env=production&namespace=default&limit=100`);
    require(schedules.cursor === null && Array.isArray(schedules.data) &&
      same(schedules.data.map(row => row.name).sort(), [...settings.scheduleNames].sort()) &&
      schedules.data.every(row => row.projectId === PRODUCTION_PROJECT && row.ownerId === VERCEL_TEAM && row.state === "active"),
    "Production schedule set differs");
    for (const lane of ["serving", "standby"]) {
      const identity = runtime[lane];
      require(deploymentId(identity.id), "Exact deployment identity required");
      const value = await vercel(`/v13/deployments/${identity.id}?withGitRepoInfo=true`);
      require(value.id === identity.id && value.ownerId === VERCEL_TEAM && value.projectId === PRODUCTION_PROJECT &&
        value.target === "production" && value.readyState === "READY" && value.deletedAt == null &&
        value.gitSource?.type === "github" && String(value.gitSource.repoId) === "1114139712" && value.gitSource.sha === identity.commit &&
        (lane === "serving" || value.public === false && Array.isArray(value.alias) && value.alias.length === 0),
      "Production frontend deployment identity differs");
      if (frontendDeployments !== undefined) {
        const reviewed = frontendDeployments[lane];
        require(value.public === false && reviewed?.id === identity.id &&
          /^p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}$/u.test(reviewed.releaseId) &&
          value.meta?.lashReleaseId === reviewed.releaseId && value.meta?.lashQualification == null,
        "Original protected frontend deployment release identity differs");
      }
      if (lane === "serving" && executables) verifyExecutableDeployment(value, executables.predecessor, false);
    }
    if (executables && executables.current.deployment.id !== runtime.serving.id) {
      const policy = project.ssoProtection?.deploymentType;
      require(["all", "allExceptCustomDomains"].includes(policy) && project.oidcTokenConfig?.enabled === true &&
        project.oidcTokenConfig.issuerMode === "team", "Verified protected deployment and team OIDC required");
      const item = await vercel(`/v13/deployments/${executables.current.deployment.id}?withGitRepoInfo=true`);
      verifyExecutableDeployment(item, executables.current, true);
    }
  }
  function payments(expected) {
    require(deploymentId(expected), "Exact Square replay deployment required");
    const result = driver("payment-state", { expected });
    const ledger = query("lash_her_frontend_production", `SELECT json_build_object('admitted',
      (SELECT admitted FROM payment_continuity.processor_control WHERE singleton),'activeClaims',
      (SELECT count(*) FROM payment_continuity.receipts WHERE state = 'claimed'),'requiresReconciliation',
      (SELECT count(*) FROM payment_continuity.receipts WHERE state = 'held' OR state = 'pending' AND attempts > 0))`);
    require(ledger.admitted === true && ledger.activeClaims === 0 && result.managedIntake === true &&
      ledger.requiresReconciliation === 0 && result.unsettled === 0 && same(result.replayOwners, [expected]),
    "Unsettled Square effects or unverified replay owner");
    return result;
  }
  function observeApiRuntime(images) {
    const project = "lash-her-production";
    const inventory = docker(["ps", "--filter", `label=com.docker.compose.project=${project}`,
      "--format", '{{.ID}} {{.Label "com.docker.compose.service"}}']).toString().trim().split("\n").map(row => row.split(" "));
    require(inventory.length === Object.keys(apiServices).length &&
      same(inventory.map(([, name]) => name).sort(), Object.keys(apiServices).sort()), "Exact API runtime replica set required");
    for (const [id, service] of inventory) {
      const expected = images[apiServices[service]];
      require(/^[a-f0-9]{12,64}$/u.test(id) && /^ghcr\.io\/princessdardan\/lash-her-platform-[a-z-]+@sha256:[a-f0-9]{64}$/u.test(expected ?? ""),
        "Exact immutable API runtime selection required");
      const imageId = docker(["image", "inspect", "--platform", "linux/amd64", "--format", "{{.Id}}", expected]).toString().trim();
      const state = docker(["inspect", "--format",
        '{{.Image}}|{{.State.Running}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}',
        id]).toString().trim().split("|");
      require(/^sha256:[a-f0-9]{64}$/u.test(imageId) && same(state, [imageId, "true", service.endsWith("-tls") ? "none" : "healthy", project, service]),
        "Running API image or readiness differs");
    }
    return Object.fromEntries(inventory.map(([id, service]) => [service, id]));
  }
  function verifyDatabaseCallers(inventory) {
    const source = read("/usr/local/libexec/lash-her/automatic-production/production-db-caller-probe.mjs");
    require(isDigest(settings.apiTlsProbeSha256) && sha256(source) === settings.apiTlsProbeSha256,
      "Pinned production TLS caller probe required");
    for (const caller of tlsCallers) {
      const result = JSON.parse(docker(["exec", "-i", inventory[caller], "node", "--input-type=module", "-", caller], source));
      require(result.caller === caller && result.verifiedTls === true, "Production API database TLS readback failed");
    }
  }
  async function smoke(deployment, { current, images }) {
    const observed = await routes();
    require(current.id === deployment && Object.values(observed).every(id => id === deployment), "Production smoke alias identity differs");
    const inventory = observeApiRuntime(images);
    verifyDatabaseCallers(inventory);
    const writer = query("lash_her_frontend_production", `SELECT json_build_object('target',c.target_sha256,
      'newWork',c.new_work,'recovery',c.recovery,'active',(SELECT json_agg(json_build_array(producer_sha256,source_sha))
      FROM frontend_admission.producers WHERE enabled)) FROM frontend_admission.control c WHERE singleton`);
    require(writer.target === settings.writerTargetSha256 && writer.newWork === true && writer.recovery === true &&
      same(writer.active, [[current.producerSha256, current.commit]]), "Production smoke writer binding differs");
    payments(deployment);
    try {
      await verifyProductionInventory(() => query("lash_her_frontend_production",
        `SELECT coalesce(json_agg(json_build_object('productId',product_id,'variantKey',variant_key,'available',on_hand-reserved)
        ORDER BY product_id,variant_key NULLS FIRST),'[]'::json) FROM (
        SELECT product_id,variant_key,on_hand,reserved FROM public.product_stock ORDER BY product_id,variant_key NULLS FIRST LIMIT 501) s`), fetch);
    } catch (error) {
      if (!(error instanceof VerifiedInventoryMismatch)) throw error;
      return { state: "known-non-payment-failure" };
    }
    return { state: "passed", checks: { tls: "passed", inventory: "passed", workerReadiness: "passed", writerAdmission: "passed" } };
  }
  async function prepareNative(binding, staging, custody) {
    require(custody && staging?.operatorEvidence && settings.nativeEvidence &&
      /^p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}$/u.test(binding.releaseId), "Native successor input transport and authority are missing");
    const releaseDirectory = `${releaseRoot}/${binding.releaseId}`;
    const targets = JSON.parse(read(`${releaseDirectory}/native-targets.json`));
    const rollback = read(`${releaseDirectory}/rollback-compatibility.json`);
    const forwardBytes = read(`${releaseDirectory}/forward-compatibility.json`);
    const forward = verifyOperatorEnvelope(JSON.parse(forwardBytes), settings.compatibilityPublicKey, "production-forward-compatibility");
    const age = now() - Date.parse(forward.verifiedAt);
    require(forward.version === 1 && forward.bindingSha256 === sha256(stableJson(binding)) &&
      age >= 0 && age < 26 * 3600_000 && forward.backwardCompatible === true &&
      same(forward.restrictedFeatures, { customerSignIn: false, academy: false, paidCourseCheckout: false, community: false }) &&
      Object.keys(forward.frontendDeployments ?? {}).length === 2 &&
      binding.images.gateway === forward.runtime?.apiImages?.gateway, "Current exact forward compatibility required");
    await verifyAutomaticForwardSql(binding, forward.migration,
      input => Buffer.from(driver("read-migration-sql", input).bytesBase64, "base64"));
    const database = await observeDatabasePlan({ query, plan: forward, targetSha256: settings.writerTargetSha256 });
    const recovery = await observeRecovery({ read, headObject, getManifest, restoreEvidencePublicKey: settings.restoreEvidencePublicKey,
      walSegmentBytes: database.walSegmentBytes, scheduled: env.LASH_SUCCESSOR_RECOVERY_SPOOL_ENABLED === "true", now: now() });
    if (forward.frontendExecutables) verifyFrontendExecutablePlan(forward.frontendExecutables, binding, forward.runtime);
    if (frontendChanges(binding, forward)) require(forward.frontendExecutables, "Exact rehearsed frontend deployment required");
    await providerPlan(forward.runtime, forward.frontendDeployments, forward.frontendExecutables);
    observeApiRuntime(forward.runtime.apiImages);
    const { materializeCheckedNativeInputs } = await import("./checked-native-bundle.mjs");
    await materializeCheckedNativeInputs({ binding, custody, staging, settings: targets, directory: custody.directory,
      recipient: createPrivateKey(env.PRODUCTION_NATIVE_OPERATOR_RECIPIENT_KEY), store: nativeOperatorStorage(settings.nativeEvidence, "read"),
      recovery, compatibilityBytes: rollback, compatibilityPublicKey: settings.compatibilityPublicKey, runtime: forward.runtime,
      frontendExecutables: forward.frontendExecutables, now: now() });
    const bundle = JSON.parse(run("/usr/bin/python3", ["-I", SUCCESSOR_BUNDLE_CHECK, "--check-native"], {
      input: stableJson({ authorityDirectory: custody.directory.split("/").at(-1) }),
      env: { ...baseEnv, LASH_SUCCESSOR_NATIVE_INPUTS_ENABLED: "true" }, stdio: ["pipe", "pipe", "ignore"], timeout: 30_000,
    }));
    return { bundle, forward, recovery, database, aliases: await routes(), schedules: settings.scheduleNames.length,
      compatibilitySha256: sha256(forwardBytes), rollbackSha256: sha256(rollback) };
  }
  return {
    publicFetch: fetch,
    async preflight(binding, staging, custody) {
      if (staging?.operatorEvidence) require(env.LASH_SUCCESSOR_NATIVE_INPUTS_ENABLED === "true", "Native successor input path is disabled");
      const native = env.LASH_SUCCESSOR_NATIVE_INPUTS_ENABLED === "true" ? await prepareNative(binding, staging, custody) : undefined;
      const installed = driver("inspect", { binding, staging, ...(native ? { expectedReplayOwner: native.forward.runtime.serving.id } : {}) });
      const { capabilities } = installed;
      require(Array.isArray(capabilities) && commonCapabilities.every(name => capabilities.includes(name)),
        "Installed successor driver does not implement production execution");
      const selectedRuntime = native?.forward ?? installed.proof;
      const changesFrontend = frontendChanges(binding, selectedRuntime);
      if (changesFrontend) require(native?.forward.frontendExecutables && capabilities.includes("stage-qualified-executable"),
        "Exact rehearsed frontend deployment cannot be staged by the installed operator");
      const required = [...commonCapabilities, ...(changesFrontend ? ["stage-pair", "transfer-and-promote", "rollback"] : [])];
      require(Array.isArray(capabilities) && required.every(name => capabilities.includes(name)) &&
        (native || same(installed.restrictedFeatures, { customerSignIn: false, academy: false, paidCourseCheckout: false, community: false }) &&
          installed.recoveryPolicy === "application-only"),
      "Reviewed successor operator bundle and feature controls required");
      require(binding.images.gateway === selectedRuntime.runtime.apiImages.gateway,
        "Changing the running production PostgreSQL relay requires a separately qualified release");
      let complete;
      if (native) {
        const { inspectCheckedNativePreflight } = await import("./checked-native-bundle.mjs");
        complete = inspectCheckedNativePreflight({ binding, native, payment: payments(selectedRuntime.runtime.serving.id), now: now() });
      } else {
        const database = await observeDatabasePlan({ query, plan: installed.proof, targetSha256: settings.writerTargetSha256 });
        complete = { ...installed.proof, observedAt: new Date(now()).toISOString(), recovery: await observeRecovery({
          read, headObject, getManifest, restoreEvidencePublicKey: settings.restoreEvidencePublicKey, walSegmentBytes: database.walSegmentBytes,
          scheduled: env.LASH_SUCCESSOR_RECOVERY_SPOOL_ENABLED === "true", now: now(),
        }) };
      }
      verifyPreflight(complete, binding, { now: now() });
      require(complete.runtime.squareConfigSha256 === settings.squareConfigSha256,
        "Approved checkout configuration differs from the installed production digest");
      await providerPlan(complete.runtime, undefined, complete.frontendExecutables);
      observeApiRuntime(complete.runtime.apiImages);
      payments(complete.runtime.serving.id);
      const bundle = native?.bundle ?? JSON.parse(run("/usr/bin/python3", ["-I", SUCCESSOR_BUNDLE_CHECK], {
        input: stableJson(binding), env: baseEnv, stdio: ["pipe", "pipe", "ignore"], timeout: 30_000,
      }));
      require(isDigest(staging?.stagingReceiptSha256) && bundle.stagingReceiptSha256 === staging.stagingReceiptSha256 &&
        bundle.planSha256 === complete.operation?.planSha256 && same(bundle.pending, Object.fromEntries(
        Object.entries(complete.migration).map(([name, row]) => [name, row.pending.map(item => item.tag)]))) &&
        same(bundle.schemaBaselines, Object.fromEntries(Object.entries(complete.migration).map(([name, row]) => [name, row.schemaBaselineSha256]))),
      "Production migration bundle or approved plan differs");
      await verifyPublicCommerce(settings.squareConfigSha256, fetch);
      return complete;
    },
    async commitNativeBundle({ request, key, custody, plan }, lock) {
      require(env.LASH_SUCCESSOR_NATIVE_INPUTS_ENABLED === "true" && custody && Number.isInteger(lock?.fd) &&
        key === sha256(stableJson(request)), "Committed native successor input path is unavailable");
      lock.verify();
      const reply = JSON.parse(run("/usr/bin/python3", ["-I", SUCCESSOR_BUNDLE_CHECK, "--install-native"], {
        input: stableJson({ authorityDirectory: custody.directory.split("/").at(-1), requestSha256: key,
          approvedPlanSha256: request.planSha256, bundlePlanSha256: plan.operation.planSha256 }),
        env: { ...baseEnv, LASH_SUCCESSOR_NATIVE_INPUTS_ENABLED: "true" }, stdio: ["pipe", "pipe", "ignore", lock.fd], timeout: 30_000,
      }));
      lock.verify();
      return reply.planSha256;
    },
    async stageFrontendPair(binding, plan, lock) {
      lock.verify();
      const qualified = verifyFrontendExecutablePlan(plan.frontendExecutables, binding, plan.runtime);
      await providerPlan(plan.runtime, undefined, qualified);
      lock.verify();
      const pair = driver("stage-pair", { binding, plan }, lock);
      require(same(pair?.incoming, qualified.current.deployment), "Exact forward deployment required");
      await providerPlan(plan.runtime, undefined, qualified);
      lock.verify();
      return pair;
    },
    readMigrationSql: input => {
      const proof = driver("read-migration-sql", input);
      require(typeof proof.bytesBase64 === "string" && proof.bytesBase64.length <= 88_000, "Bounded immutable SQL required");
      return Buffer.from(proof.bytesBase64, "base64");
    },
    async migrate(binding, migration, compatibility, lock, plan) {
      driver("migrate", { binding, migration, compatibility, runtime: plan.runtime, bundlePlan: plan.operation.planSha256 }, lock);
      return observeMigrationReceipts({ binding, migration, query, read });
    },
    deployApis(images, plan, lock, binding) {
      const outcome = driver("install-api-runtime", { binding, images, plan }, lock);
      observeApiRuntime(images);
      return outcome;
    },
    observePayments: payments,
    async transferAndPromote(pair, plan, lock, binding) {
      const qualified = verifyFrontendExecutablePlan(plan.frontendExecutables, binding, plan.runtime);
      require(same(qualified.current.deployment, pair.incoming), "Production writer target differs from the rehearsed executable");
      const result = driver("transfer-and-promote", { pair, plan, binding }, lock);
      require(same(result.aliases, await routes()), "Independent production routing differs");
      verifyRoutedWriter(result, pair.incoming, plan.runtime.epoch, { transferred: true });
      await observeDatabasePlan({ query, targetSha256: settings.writerTargetSha256, currentJournals: false,
        plan: { ...plan, runtime: { ...plan.runtime, serving: pair.incoming, standby: pair.fallback, epoch: result.epoch } } });
      payments(pair.incoming.id);
      return result;
    },
    async observeUnchangedFrontend(plan) {
      await providerPlan(plan.runtime);
      const state = await observeDatabasePlan({ query, plan, targetSha256: settings.writerTargetSha256, currentJournals: false });
      const payment = payments(plan.runtime.serving.id);
      const result = { current: plan.runtime.serving, standby: plan.runtime.standby, epoch: state.epoch,
        aliases: await routes(), activeWriters: state.producers.filter(row => row.enabled).length,
        paymentHandoff: { squareReplayOwner: payment.replayOwners[0], managedSquareIntake: payment.managedIntake,
          unsettledPayments: payment.unsettled, schedules: settings.scheduleNames.length } };
      verifyRoutedWriter(result, plan.runtime.serving, plan.runtime.epoch);
      verifyPaymentState(result.paymentHandoff, plan.runtime.serving.id);
      return result;
    },
    smoke,
    async verifyRollback(pair, result, rollbackSha256, { binding, plan, lock }) {
      lock.verify();
      require(/^p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}$/u.test(binding.releaseId) &&
        typeof settings.compatibilityPublicKey === "string", "Reviewed application compatibility authority required");
      const bytes = read(`${releaseRoot}/${binding.releaseId}/rollback-compatibility.json`);
      require(sha256(bytes) === rollbackSha256, "Reviewed rollback evidence differs");
      const proof = verifyRollbackCompatibility(bytes, settings.compatibilityPublicKey, { binding,
        forwardImages: result.apiImages, fallbackImages: plan.runtime.apiImages, forwardFrontendCommit: result.current.commit,
        fallbackFrontend: pair.fallback, frontendExecutables: plan.frontendExecutables, now: now() });
      if (plan.frontendExecutables) {
        for (const qualified of Object.values(plan.frontendExecutables)) {
          verifyExecutableDeployment(await vercel(`/v13/deployments/${qualified.deployment.id}?withGitRepoInfo=true`), qualified, false);
        }
      }
      for (const name of ["course", "community", "frontend"]) {
        const journal = query(`lash_her_${name}_production`, `SELECT coalesce(json_agg(json_build_array(hash,created_at::text) ORDER BY id),'[]'::json)
          FROM drizzle.__drizzle_migrations`);
        require(sha256(stableJson(journal)) === proof.postMigrationJournals?.[name], "Qualified post-migration rollback journal changed");
      }
      require(same(result.aliases, await routes()), "Production routing changed before rollback");
      await observeDatabasePlan({ query, targetSha256: settings.writerTargetSha256, currentJournals: false,
        plan: { ...plan, runtime: { ...plan.runtime, serving: result.current, standby: result.standby, epoch: result.epoch } } });
      payments(result.current.id);
      lock.verify();
      return { compatible: true, productionJournalUnchanged: true, writerStateCertain: true, paymentStateCertain: true,
        completedOperationsReconciled: true, databaseRestore: false, target: pair.fallback };
    },
    async rollbackOnce(pair, rollback, plan, lock, binding) {
      const result = driver("rollback", { pair, rollback, plan, binding }, lock);
      require(same(result.aliases, await routes()), "Independent rollback routing differs");
      await observeDatabasePlan({ query, targetSha256: settings.writerTargetSha256, currentJournals: false,
        plan: { ...plan, runtime: { ...plan.runtime, epoch: result.epoch } } });
      observeApiRuntime(plan.runtime.apiImages);
      payments(plan.runtime.serving.id);
      const readback = await smoke(plan.runtime.serving.id, { current: plan.runtime.serving, images: plan.runtime.apiImages });
      require(readback.state === "passed", "Fallback production smoke refused");
      return { ...result, smoke: readback.checks };
    },
    async rollbackApis(plan, rollback, lock, binding) {
      const images = plan.runtime.apiImages;
      const result = driver("rollback-apis", { binding, images, plan, rollback }, lock);
      require(result.ready === true && same(result.images, images), "Exact automatic fallback runtime required");
      observeApiRuntime(plan.runtime.apiImages);
      const { paymentHandoff, ...frontend } = await this.observeUnchangedFrontend(plan);
      const readback = await smoke(plan.runtime.serving.id, { current: plan.runtime.serving, images });
      require(readback.state === "passed", "Fallback production smoke refused");
      return { ...frontend, ...paymentHandoff, apiImages: images, smoke: readback.checks };
    },
  };
}
