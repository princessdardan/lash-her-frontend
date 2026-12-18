import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getNativeOperatorEvidence } from "../ephemeral-staging/native-operator-custody.mjs";
import { prepareNativeProductionBundle } from "../prepare-migrations.mjs";
import { validateStage, verifyApprovalEvidence } from "../staging-acceptance/evidence.mjs";
import { successorBundleInputs } from "./successor-bundle-inputs.mjs";
import { verifyRollbackCompatibility } from "./migration-compatibility.mjs";
import { PRODUCTION_CLUSTER, PRODUCTION_DATABASE_HOST, PRODUCTION_HOST, PRODUCTION_PROJECT, SELECTED_SERVICES,
  same, sha256, stableJson, verifyPreflight } from "./policy.mjs";
import { isDigest } from "../ephemeral-staging/policy.mjs";

const require = (condition, message) => { if (!condition) throw new Error(message); };
const expectedFiles = { database: "database-receipt.json", terminal: "job-outcome.json" };

export function inspectCheckedNativePreflight({ binding, native, payment, now }) {
  const { forward, bundle, recovery, database, aliases, schedules, compatibilitySha256, rollbackSha256 } = native;
  require(isDigest(bundle.runtimeConfigurationSha256) && same(forward.runtime.aliases, aliases) && forward.runtime.epoch === database.epoch &&
    payment.managedIntake === true && same(payment.replayOwners, [forward.runtime.serving.id]) && payment.unsettled === 0,
  "Independent native runtime observations differ from the reviewed release");
  const proof = { bindingSha256: sha256(stableJson(binding)), observedAt: new Date(now).toISOString(),
    target: { host: PRODUCTION_HOST, databaseHost: PRODUCTION_DATABASE_HOST, cluster: PRODUCTION_CLUSTER, project: PRODUCTION_PROJECT },
    migration: forward.migration, recovery,
    runtime: { ...forward.runtime, aliases, epoch: database.epoch, activeWriters: database.producers.filter(row => row.enabled).length,
      schedules, configurationSha256: bundle.runtimeConfigurationSha256, managedSquareIntake: payment.managedIntake,
      squareReplayOwner: payment.replayOwners[0], unsettledPayments: payment.unsettled },
    operation: { planSha256: bundle.planSha256, compatibilitySha256, rollbackSha256 },
    ...(forward.frontendExecutables ? { frontendExecutables: forward.frontendExecutables } : {}) };
  verifyPreflight(proof, binding, { now });
  return proof;
}

/** Called only after the host authenticates the GitHub evidence. Recovery and
 * runtime come from independent host readbacks, never from uploaded artifacts. */
export async function materializeCheckedNativeInputs({ binding, custody, staging, settings, recipient, store,
  recovery, runtime, frontendExecutables, compatibilityBytes, compatibilityPublicKey, directory, now = Date.now() }) {
  require(Buffer.isBuffer(custody?.candidateBytes) && Buffer.isBuffer(custody.stageBytes) && Buffer.isBuffer(custody.acceptanceBytes) &&
    sha256(custody.candidateBytes) === binding.candidateSha256 && sha256(custody.acceptanceBytes) === binding.acceptanceSha256,
  "Verified original GitHub evidence is required for native inputs");
  const candidate = JSON.parse(custody.candidateBytes), stage = JSON.parse(custody.stageBytes);
  validateStage(stage, { candidate, candidateSha256: binding.candidateSha256, workflow: binding.candidateRun }, binding.stagingRun, now, false);
  const acceptance = verifyApprovalEvidence(JSON.parse(custody.acceptanceBytes), stage, custody.stageBytes, now);
  const authenticated = successorBundleInputs(binding, candidate, stage, custody.stageBytes, acceptance, custody.acceptanceBytes);
  require(same(authenticated, staging) && authenticated.operatorEvidence, "Authenticated native staging operator evidence required");
  const archiveAge = now - Date.parse(recovery?.archiveObservedAt);
  require(archiveAge >= 0 && archiveAge <= 15 * 60_000 && [recovery?.baseVersionSha256, recovery?.archiveHeadSha256,
    recovery?.snapshotSha256, recovery?.restoreDrillSha256].every(isDigest), "Current independent archive and restore observation required");
  const expectedImages = Object.fromEntries(["gateway", "courseRuntime", "communityRuntime"].map(key => [key, binding.images[key]]));
  verifyRollbackCompatibility(compatibilityBytes, compatibilityPublicKey, { binding, forwardImages: expectedImages,
    fallbackImages: runtime.apiImages, forwardFrontendCommit: binding.sources.frontend.commit,
    fallbackFrontend: runtime.serving, frontendExecutables, now });
  const target = name => name === "frontend" ? settings.frontend : settings.services?.[name];
  require(settings.environment === "production" && settings.workload?.projectId === PRODUCTION_PROJECT &&
    settings.workload.environment === "production" && SELECTED_SERVICES.every(name => {
      const prefix = `lash_her_${name}_production`, value = target(name);
      return value?.host === PRODUCTION_DATABASE_HOST && value.database === prefix && value.user === `${prefix}_migration` &&
        value.runtimeRole === `${prefix}_runtime` && value.port === 5432 && value.serverMajor === 18 && value.allowEmptyBootstrap === false &&
        Array.isArray(value.approvedPendingTags) && (name !== "frontend" || value.approvedPendingTags.length === 0);
    }), "Reviewed current production targets are required");
  const originals = await getNativeOperatorEvidence({ identity: binding, index: authenticated.operatorReceipts,
    reference: authenticated.operatorEvidence, recipient, read: store.read });
  const prepared = prepareNativeProductionBundle(candidate, custody.candidateBytes, settings, authenticated, originals);
  prepared.release.successorInputs = Object.fromEntries(["candidateSha256", "stagingReceiptSha256", "acceptanceSha256", "launchNonce"]
    .map(key => [key, authenticated[key]]));
  const stat = await lstat(directory);
  require(stat.isDirectory() && stat.uid === process.geteuid() && (stat.mode & 0o777) === 0o700, "Private production authority directory required");
  const temporary = await mkdtemp(join(directory, ".native-inputs-"));
  const output = join(directory, "checked-native-inputs");
  const saved = (file, bytes) => writeFile(join(temporary, file), bytes, { flag: "wx", mode: 0o600 });
  const document = (file, value) => saved(file, stableJson(value) + "\n");
  try {
    for (const name of ["jobs", "schema", "staging"]) await mkdir(join(temporary, name), { mode: 0o700 });
    for (const name of SELECTED_SERVICES) {
      await mkdir(join(temporary, "staging", name), { mode: 0o700 });
      await document(`jobs/${name}.json`, prepared.jobs[name]);
      await saved(`schema/${name}.json`, originals[name].schema);
      for (const [field, filename] of Object.entries(expectedFiles)) await saved(`staging/${name}/${filename}`, originals[name][field]);
    }
    await saved("build.candidate.json", custody.candidateBytes);
    await saved("staging/phase3.json", custody.stageBytes);
    await saved("staging/acceptance.json", custody.acceptanceBytes);
    await saved("rollback-compatibility.json", compatibilityBytes);
    await document("release.candidate.json", prepared.release);
    await document("independent-recovery.json", recovery);
    await document("binding.json", { binding, stagingReceiptSha256: authenticated.stagingReceiptSha256,
      recoverySnapshotSha256: recovery.snapshotSha256, compatibilitySha256: sha256(compatibilityBytes) });
    await rename(temporary, output);
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
  return output;
}
