import assert from "node:assert/strict";
import { join } from "node:path";
import { artifactHash, isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { readArtifactEvidence } from "../../ops/platform/artifact-reuse.mjs";
import { privateQualificationSourceApi, privateSourceFailureCategory } from "./release-source-authority.mjs";
import { verifyCompletedPrivateQualification, verifyPrivateQualificationInputs } from "./private-candidate-qualification.mjs";
import { verifyOfflinePrivateRollback, verifySealedCandidateSignature } from "./private-image-evidence.mjs";
import { privateSigningContext } from "./sign-private-candidate.mjs";
import { verifyOriginalGatewayRun } from "./select-gateway-reuse.mjs";
import { assertAutomaticCompletionBinding, verifyFrontendProducer } from "./automatic-private-release.mjs";

let stage = "operator inputs";
try {
  const [operation, input, sourceRoot, custody] = process.argv.slice(2);
  assert.equal(process.argv.length, 6);
  assert.ok(["duplicate", "recheck"].includes(operation));
  const qualificationWorkflow = privateSigningContext(process.env);
  assert.ok(qualificationWorkflow.event);
  const config = JSON.parse(readArtifactEvidence(input));
  const api = privateQualificationSourceApi(process.env.PRIVATE_QUALIFICATION_SOURCE_TOKEN);
  // Keep the read credential in the API closure and out of all child environments.
  delete process.env.PRIVATE_QUALIFICATION_SOURCE_TOKEN;
  const inputs = { api, revisions: config.revisions, frontendWorkflow: config.frontendWorkflow, qualificationWorkflow };
  stage = "current source authority";
  const current = await verifyPrivateQualificationInputs(inputs);
  assert.equal(current.tuple, config.tuple);
  stage = "signed candidate";
  const sealed = join(custody, "sealed");
  const expectedHash = readArtifactEvidence(join(sealed, "candidate-sha256")).toString().trim();
  assert.ok(isArtifactDigest(expectedHash));
  const trust = Object.fromEntries(["public", "private"].map(kind => [kind,
    { bytes: readArtifactEvidence(config.roots[kind].path), sha256: config.roots[kind].sha256 }]));
  const manifest = { file: join(sealed, "release.candidate.json"), bundle: join(sealed, "manifest-bundle.json"), expectedHash,
    trust, sourceRoot, evidence: join(custody, "evidence") };
  const candidate = verifySealedCandidateSignature(manifest);
  stage = "signed source profile and current authority";
  assertAutomaticCompletionBinding(candidate, current, operation);
  if (operation === "duplicate") {
    stage = "previous qualification and producer invocations";
    await verifyCompletedPrivateQualification(api, candidate.qualificationWorkflow, Date.now(), {allowAutomatic: true, requireFresh: false});
    await verifyFrontendProducer(api, candidate.buildWorkflow, candidate.sources.frontend);
  }
  if (current.gatewayReused) {
    stage = "original gateway publication";
    await verifyOriginalGatewayRun(api, candidate.artifacts.gateway.producer.workflow);
  }
  stage = "rollback evidence";
  const compatibilityFile = join(sealed, "compatibility-proof.json");
  verifyOfflinePrivateRollback({ current: manifest, previous: config.predecessor, compatibilityFile,
    compatibilityBundle: join(sealed, "compatibility-bundle.json"),
    compatibilityHash: artifactHash(readArtifactEvidence(compatibilityFile)), trust });
  stage = "final current source authority";
  assert.deepEqual(await verifyPrivateQualificationInputs(inputs), current);
  process.stdout.write(operation === "duplicate" ? "Previously sealed exact candidate verified\n" : "Current candidate verified before custody\n");
} catch (error) {
  const category = privateSourceFailureCategory(error);
  process.stderr.write(`Automatic private candidate completion refused at ${stage} (${category})\n`);
  process.exitCode = 1;
}
