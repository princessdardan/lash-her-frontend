import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { COMPATIBILITY_RUNNER_FILES, verifyApiCompatibilityReport, verifyCompatibilityEvidence, verifyCompatibilityInputs,
  verifyRunnerFiles } from "./production-deployment/compatibility-rehearsal.mjs";
import { sha256, stableJson } from "./production-deployment/policy.mjs";
import { verifyRollbackCompatibility } from "./production-deployment/migration-compatibility.mjs";

const keys = Object.fromEntries(["review", "api", "frontend", "final"].map(name => [name, generateKeyPairSync("ed25519")]));
const pem = name => keys[name].publicKey.export({ format: "pem", type: "spki" });
const now = Date.parse("2026-12-17T12:00:00Z"), at = new Date(now).toISOString();
const signed = (kind, payload, key) => ({ version: 1, kind, payload,
  signature: sign(null, Buffer.from(stableJson([1, kind, payload])), keys[key].privateKey).toString("base64url") });
const services = ["frontend", "course", "community"];
const keysOfImages = ["gateway", "courseRuntime", "communityRuntime", "courseMigration", "communityMigration", "frontendMigration"];
const pins = label => Object.fromEntries(keysOfImages.map(name => [name,
  `ghcr.io/princessdardan/lash-her-platform-${name.replace(/[A-Z]/gu, char => `-${char.toLowerCase()}`)}@sha256:${sha256(`${name === "gateway" ? "stable" : label}/${name}`)}`]));
const runtimes = source => Object.fromEntries(["gateway", "courseRuntime", "communityRuntime"].map(name => [name, source[name]]));

function fixture() {
  const phase = `sha256:${sha256("p2 fixture")}`;
  const candidate = (index, source) => ({ releaseId: `p1-${index}-1`, contractPhase: "p2", phase2ContractManifestSha256: phase,
    sources: Object.fromEntries(services.map(name => [name, { commit: source.repeat(40) }])),
    artifacts: Object.fromEntries(Object.entries(pins(source)).map(([name, image]) => [name, { image }])) });
  const current = candidate(42, "a"), predecessor = candidate(40, "b"), raw = Buffer.from(JSON.stringify(current));
  const older = Buffer.from(JSON.stringify(predecessor));
  const binding = { releaseId: current.releaseId, candidateSha256: sha256(raw), sources: current.sources,
    images: pins("a"), phase2ContractSha256: phase };
  const serving = { id: "dpl_oldLive", commit: "b".repeat(40), producerSha256: sha256("old-serving") };
  const incoming = { id: "dpl_incoming", commit: "a".repeat(40), producerSha256: sha256("incoming") };
  const input = { version: 1, approvedAt: at, binding, predecessorSha256: sha256(older), apiRunnerPublicKey: pem("api"),
    frontendRunnerPublicKey: pem("frontend"), compatibilityPublicKey: pem("final"),
    runnerFiles: Object.fromEntries(COMPATIBILITY_RUNNER_FILES.map(path => [path, sha256(path)])),
    checkoutFiles: Object.fromEntries(["ops/platform/configuration.mjs", "ops/platform/compose.yaml", "ops/platform/prometheus.staging.yml",
      "src/lib/api-integration/gateway-transport.ts", "src/lib/api-integration/phase2-gateway-smoke.ts", "package-lock.json", "tsconfig.json"]
      .map(path => [path, sha256(path)])),
    frontendExecutables: Object.fromEntries([["current", "a"], ["predecessor", "b"]].map(([lane, ref]) => [lane, {
      deployment: lane === "current" ? incoming : serving, releaseId: lane === "current" ? binding.releaseId : "p1-38-1",
      immutableExecutableSha256: sha256(ref.repeat(40)), buildAttestationSha256: sha256(`build ${ref.repeat(40)}`),
      runtimeConfigSha256: sha256(`runtime ${ref}`),
    }])),
    postMigrationJournals: Object.fromEntries(services.map(name => [name, sha256(`post ${name}`)])),
    migration: Object.fromEntries(services.map(name => [name, { pending: [], journalSha256: sha256(`prior ${name}`),
      schemaBaselineSha256: sha256(`schema ${name}`) }])),
    restrictedFeatures: { customerSignIn: false, academy: false, paidCourseCheckout: false, community: false },
    runtime: { apiImages: runtimes(pins("b")), serving, standby: { id: "dpl_oldStandby" } },
    frontendDeployments: { serving: { id: "dpl_oldLive", releaseId: "p1-38-1" }, standby: { id: "dpl_oldStandby", releaseId: "p1-36-1" } } };
  const authority = signed("production-compatibility-inputs", input, "review");
  const data = verifyCompatibilityInputs(authority, pem("review"), raw, older, now);
  const servicesFor = map => ({ gateway: map.gateway, "course-tls": map.gateway, "community-tls": map.gateway,
    "course-api": map.courseRuntime, "course-publisher": map.courseRuntime, "course-snapshot": map.courseRuntime,
    "course-media": map.courseRuntime, "course-export-cleanup": map.courseRuntime,
    "community-api": map.communityRuntime, "community-worker": map.communityRuntime });
  const journals = { course: input.postMigrationJournals.course, community: input.postMigrationJournals.community };
  const report = { status: "PUBLISHED_APPLICATION_ROLLBACK_AND_DURABLE_RECOVERY_PASS", cachedOnly: true,
    contractPhase: "p2", runnerSha256: input.runnerFiles["published-recovery-harness.mjs"], cleanupPassed: true,
    fixtureHashes: Object.fromEntries(["owned-image-migrate", "owned-grant-seed", "owned-publisher-leases", "owned-admin-fixture", "owned-staging-work"]
      .map(name => [name, input.runnerFiles[`harness/${name}.mjs`]])),
    stagingFixtureSha256: input.runnerFiles["host/staging_fixture.mjs"], stagingWorkSha256: input.runnerFiles["host/staging_work.mjs"],
    productionChanged: false, actualStagingChanged: false,
    applicationVersionOverlapped: false, frontendSource: current.sources.frontend.commit, currentRelease: current.releaseId,
    rollbackRelease: predecessor.releaseId, images: pins("a"), rollbackImages: pins("b"), postMigrationJournals: journals,
    rounds: ["current", "compatible-rollback", "restore-current"].map((phaseName, index) => ({ phase: phaseName,
      releaseId: index === 1 ? predecessor.releaseId : current.releaseId, preservedPriorBusinessRows: true, records: [{ passed: true }],
      runningImages: Object.entries(servicesFor(pins(index === 1 ? "b" : "a"))).map(([service, reference]) =>
        ({ service, reference, localImageId: `sha256:${sha256(reference)}` })),
      gracefulStop: { processes: Array.from({ length: 10 }, () => ({ running: false, exitCode: 0, oomKilled: false })) } })) };
  const api = { version: 1, claimSha256: data.claimSha256, verifiedAt: at, harnessReceiptSha256: sha256(stableJson(report)), postMigrationJournals: journals };
  const apiEvidence = signed("production-api-compatibility-rehearsal", api, "api");
  const executable = (source, lane) => ({ source, deploymentBindingSha256: sha256(stableJson(input.frontendExecutables[lane])),
    immutableExecutableSha256: input.frontendExecutables[lane].immutableExecutableSha256,
    buildAttestationSha256: input.frontendExecutables[lane].buildAttestationSha256,
    applicationReadsPassed: true, writerBoundaryPassed: true, syntheticCheckoutContinuityPassed: true });
  const frontend = { version: 1, claimSha256: data.claimSha256, verifiedAt: at, apiEvidenceSha256: sha256(stableJson(apiEvidence)),
    postMigrationJournalSha256: input.postMigrationJournals.frontend,
    current: executable("a".repeat(40), "current"),
    predecessor: executable("b".repeat(40), "predecessor") };
  return { authority, raw, older, data, report, apiEvidence, frontend };
}

test("API compatibility requires real round and receipt identities across both exact cached image sets", () => {
  const f = fixture();
  verifyRunnerFiles(f.data.input, path => Buffer.from(path), path => Buffer.from(path));
  assert.throws(() => verifyRunnerFiles(f.data.input, () => Buffer.from("unreviewed helper"), path => Buffer.from(path)), /runner closure/u);
  assert.deepEqual(verifyApiCompatibilityReport(f.report, f.data), f.report.postMigrationJournals);
  for (const change of [{ cachedOnly: false }, { rounds: f.report.rounds.slice(1) }, { cleanupPassed: false },
    { postMigrationJournals: { ...f.report.postMigrationJournals, community: sha256("wrong journal") } }]) {
    assert.throws(() => verifyApiCompatibilityReport({ ...f.report, ...change }, f.data));
  }
  const altered = structuredClone(f.report);
  altered.rounds[1].runningImages.find(item => item.service === "course-api").reference = f.report.images.courseRuntime;
  assert.throws(() => verifyApiCompatibilityReport(altered, f.data), /exact post-migration/u);
  assert.throws(() => verifyCompatibilityInputs(f.authority, pem("review"), f.raw, Buffer.from("{}"), now), /attested/u);
  assert.throws(() => verifyCompatibilityInputs(f.authority, pem("api"), f.raw, f.older, now), /signature refused/u);
});

test("production compatibility requires a separate attested executable frontend rehearsal for both versions", () => {
  const f = fixture();
  const issue = value => signed("production-frontend-compatibility-rehearsal", value, "frontend");
  assert.throws(() => verifyCompatibilityEvidence(f.data, f.apiEvidence, undefined, now), /signed production/iu);
  const proof = verifyCompatibilityEvidence(f.data, f.apiEvidence, issue(f.frontend), now);
  assert.deepEqual(proof.rollback.postMigrationJournals, f.data.input.postMigrationJournals);
  assert.deepEqual(proof.forward.frontendExecutables, f.data.input.frontendExecutables);
  assert.deepEqual(proof.rollback.frontendExecutables, proof.forward.frontendExecutables);
  assert.notEqual(proof.forward.frontendDeployments.serving.releaseId, f.data.predecessor.releaseId);
  const rollbackBytes = Buffer.from(stableJson(signed("production-rollback-compatibility", proof.rollback, "final")));
  const rollback = { binding: f.data.input.binding, forwardImages: runtimes(f.data.input.binding.images),
    fallbackImages: f.data.input.runtime.apiImages, forwardFrontendCommit: f.data.current.sources.frontend.commit,
    fallbackFrontend: f.data.input.runtime.serving, frontendExecutables: f.data.input.frontendExecutables, now };
  assert.deepEqual(verifyRollbackCompatibility(rollbackBytes, pem("final"), rollback), proof.rollback);
  assert.throws(() => verifyRollbackCompatibility(rollbackBytes, pem("final"), { ...rollback,
    forwardImages: { ...rollback.forwardImages, gateway: pins("wrong").courseRuntime } }), /qualified application rollback/iu);
  const swapped = structuredClone(rollback.frontendExecutables);
  swapped.current.deployment.id = "dpl_other";
  assert.throws(() => verifyRollbackCompatibility(rollbackBytes, pem("final"), { ...rollback,
    frontendExecutables: swapped }), /qualified application rollback/iu);
  for (const change of [{ apiEvidenceSha256: sha256("different run") }, { postMigrationJournalSha256: sha256("wrong frontend baseline") },
    { predecessor: { ...f.frontend.predecessor, syntheticCheckoutContinuityPassed: false } },
    { current: { ...f.frontend.current, buildAttestationSha256: null } },
    { current: { ...f.frontend.current, immutableExecutableSha256: sha256("another build of the same commit") } },
    { predecessor: { ...f.frontend.predecessor, buildAttestationSha256: sha256("different valid attestation digest") } }]) {
    assert.throws(() => verifyCompatibilityEvidence(f.data, f.apiEvidence, issue({ ...f.frontend, ...change }), now), /executable frontend/u);
  }
});
