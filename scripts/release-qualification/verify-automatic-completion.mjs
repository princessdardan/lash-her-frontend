import assert from "node:assert/strict";
import { join } from "node:path";
import { artifactHash, isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { readArtifactEvidence } from "../../ops/platform/artifact-reuse.mjs";
import { PRIVATE_AUTOMATIC_QUALIFICATION_APPROVAL } from "../../ops/platform/source-policy.mjs";
import { privateQualificationSourceApi } from "./release-source-authority.mjs";
import { verifyCompletedPrivateQualification, verifyPrivateQualificationInputs } from "./private-candidate-qualification.mjs";
import { verifyOfflinePrivateRollback, verifySealedCandidateSignature } from "./private-image-evidence.mjs";
import { privateSigningContext } from "./sign-private-candidate.mjs";
import { verifyFrontendProducer } from "./automatic-private-release.mjs";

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
  const current = await verifyPrivateQualificationInputs(inputs);
  assert.equal(current.tuple, config.tuple);
  const sealed = join(custody, "sealed");
  const expectedHash = readArtifactEvidence(join(sealed, "candidate-sha256")).toString().trim();
  assert.ok(isArtifactDigest(expectedHash));
  const trust = Object.fromEntries(["public", "private"].map(kind => [kind,
    { bytes: readArtifactEvidence(config.roots[kind].path), sha256: config.roots[kind].sha256 }]));
  const manifest = { file: join(sealed, "release.candidate.json"), bundle: join(sealed, "manifest-bundle.json"), expectedHash,
    trust, sourceRoot, evidence: join(custody, "evidence") };
  const candidate = verifySealedCandidateSignature(manifest);
  assert.equal(candidate.sourceApproval.mode, PRIVATE_AUTOMATIC_QUALIFICATION_APPROVAL);
  assert.equal(candidate.sourceApproval.sourceTupleSha256, current.tuple);
  assert.deepEqual(candidate.sources, current.sources);
  if (operation === "duplicate") {
    assert.notEqual(candidate.qualificationWorkflow.runId, qualificationWorkflow.runId);
    await verifyCompletedPrivateQualification(api, candidate.qualificationWorkflow, Date.now(), {allowAutomatic: true, requireFresh: false});
    await verifyFrontendProducer(api, candidate.buildWorkflow, candidate.sources.frontend);
  } else {
    assert.deepEqual(candidate.qualificationWorkflow, qualificationWorkflow);
    assert.deepEqual(candidate.buildWorkflow, current.frontendWorkflow);
  }
  const compatibilityFile = join(sealed, "compatibility-proof.json");
  verifyOfflinePrivateRollback({ current: manifest, previous: config.predecessor, compatibilityFile,
    compatibilityBundle: join(sealed, "compatibility-bundle.json"),
    compatibilityHash: artifactHash(readArtifactEvidence(compatibilityFile)), trust });
  assert.deepEqual(await verifyPrivateQualificationInputs(inputs), current);
  process.stdout.write(operation === "duplicate" ? "Previously sealed exact candidate verified\n" : "Current candidate verified before custody\n");
} catch {
  process.stderr.write("Automatic private candidate completion refused\n");
  process.exitCode = 1;
}
