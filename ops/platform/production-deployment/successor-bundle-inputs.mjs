import { same, sha256 } from "./policy.mjs";
import { verifyNativeMigrationEvidence, verifyNativeOperatorIndex } from "../staging-acceptance/evidence.mjs";
import { nativeOperatorObject } from "../ephemeral-staging/native-operator-custody.mjs";

/** Project the inputs the attested staging run actually proved. Migration
 * rehearsal counts remain counts. Native operator receipts must be retained
 * as independently produced evidence when assembling a production bundle. */
export function successorBundleInputs(binding, candidate, stage, stageBytes, acceptance, acceptanceBytes) {
  if (candidate.releaseId !== binding.releaseId || candidate.environment !== "staging" ||
    candidate.contractManifestSha256 !== binding.contractSha256 ||
    candidate.phase2ContractManifestSha256 !== binding.phase2ContractSha256 ||
    stage.releaseId !== binding.releaseId || stage.candidateSha256 !== binding.candidateSha256 ||
    stage.launchNonce !== binding.launchNonce || acceptance.stagedReceiptSha256 !== sha256(stageBytes) ||
    acceptance.releaseId !== binding.releaseId || acceptance.launchNonce !== binding.launchNonce ||
    acceptance.candidateSha256 !== binding.candidateSha256 || acceptance.state !== "accepted" ||
    !same(acceptance.stagingRun, binding.stagingRun) || !same(acceptance.candidateRun, binding.candidateRun) ||
    !same(acceptance.deployment, stage.deployment) || sha256(acceptanceBytes) !== binding.acceptanceSha256 ||
    Object.entries(binding.sources).some(([name, source]) => candidate.sources[name]?.commit !== source.commit) ||
    Object.entries(binding.images).some(([name, image]) => candidate.artifacts[name]?.image !== image)) {
    throw new Error("Production bundle inputs differ from the verified staging release");
  }
  const syntheticMigrations = Object.fromEntries(Object.keys(binding.sources).map(name => {
    const pin = binding.images[`${name}Migration`];
    const verified = stage.hostChecks?.migrations?.[name];
    if (verified?.image !== pin || !Number.isSafeInteger(verified.applied) || verified.applied < 1) {
      throw new Error("Verified disposable migration evidence is required");
    }
    return [name, { image: pin, applied: verified.applied }];
  }));
  const operatorEvidence = stage.hostChecks.operatorEvidence;
  if (operatorEvidence !== undefined) nativeOperatorObject(stage, operatorEvidence);
  return { version: 1, kind: "accepted-staging-bundle-inputs", releaseId: binding.releaseId, launchNonce: stage.launchNonce,
    candidateSha256: binding.candidateSha256, stagingReceiptSha256: sha256(stageBytes), acceptanceSha256: binding.acceptanceSha256,
    sources: binding.sources, images: binding.images, syntheticMigrations,
    ...(Object.values(stage.hostChecks.migrations).some(row => row.native) ?
      { nativeMigrations: verifyNativeMigrationEvidence(stage, candidate), workerRestartVerified: true } : {}),
    ...(Object.values(stage.hostChecks.migrations).some(row => row.operatorReceipts) ?
      { operatorReceipts: verifyNativeOperatorIndex(stage, candidate), operatorEvidence } : {}) };
}
