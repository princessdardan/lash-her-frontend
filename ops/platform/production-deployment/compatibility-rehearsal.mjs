import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDigest } from "../ephemeral-staging/policy.mjs";
import { same, sha256, stableJson, verifyFrontendExecutablePlan, verifyOperatorEnvelope } from "./policy.mjs";

const harness = fileURLToPath(new URL("../published-recovery-harness.mjs", import.meta.url));
const reviewPublicKeyPath = "/etc/lash-her/automatic-production/compatibility-review-public-key.pem";
const fixtures = ["owned-image-migrate", "owned-grant-seed", "owned-publisher-leases", "owned-admin-fixture", "owned-staging-work"];
export const COMPATIBILITY_RUNNER_FILES = Object.freeze(["published-recovery-harness.mjs", "local-images.mjs", "phase2-harness-profile.mjs",
  "host/staging_fixture.mjs", "host/staging_work.mjs", ...["driver", "observer", "authority", ...fixtures].map(name => `harness/${name}.mjs`)]);
const checkoutFiles = ["ops/platform/configuration.mjs", "ops/platform/compose.yaml", "ops/platform/prometheus.staging.yml",
  "src/lib/api-integration/gateway-transport.ts", "src/lib/api-integration/phase2-gateway-smoke.ts", "package-lock.json", "tsconfig.json"];
const kinds = ["course", "community", "frontend"];
const runtimeKeys = ["gateway", "courseRuntime", "communityRuntime"];
const imageKeys = [...runtimeKeys, "courseMigration", "communityMigration", "frontendMigration"];
const phases = ["current", "compatible-rollback", "restore-current"];
const frontendLanes = ["current", "predecessor"];
const require = (condition, message) => { if (!condition) throw new Error(message); };
const pinned = value => /^ghcr\.io\/princessdardan\/lash-her-platform-[a-z-]+@sha256:[a-f0-9]{64}$/u.test(value ?? "");
const images = manifest => Object.fromEntries(imageKeys.map(name => [name, manifest.artifacts?.[name]?.image]));
const runtimeImages = pins => Object.fromEntries(runtimeKeys.map(name => [name, pins[name]]));
const pub = key => createPublicKey(key).export({ format: "der", type: "spki" });

export function verifyCompatibilityInputs(authorization, reviewKey, currentBytes, predecessorBytes, now = Date.now()) {
  const input = verifyOperatorEnvelope(authorization, reviewKey, "production-compatibility-inputs");
  const current = JSON.parse(currentBytes), predecessor = JSON.parse(predecessorBytes);
  const { binding } = input;
  const permits = [input.apiRunnerPublicKey, input.frontendRunnerPublicKey, input.compatibilityPublicKey, reviewKey].map(key => {
    require(createPublicKey(key).asymmetricKeyType === "ed25519", "Separate Ed25519 compatibility authorities required");
    return sha256(pub(key));
  });
  const age = now - Date.parse(input.approvedAt);
  require(input.version === 1 && age >= 0 && age < 24 * 3600_000 && new Set(permits).size === permits.length &&
    current.releaseId === binding?.releaseId && current.releaseId !== predecessor.releaseId &&
    sha256(currentBytes) === binding.candidateSha256 && sha256(predecessorBytes) === input.predecessorSha256 &&
    current.contractPhase === "p2" && predecessor.contractPhase === "p2" &&
    current.phase2ContractManifestSha256 === binding.phase2ContractSha256 &&
    predecessor.phase2ContractManifestSha256 === binding.phase2ContractSha256 &&
    same(images(current), binding.images) && Object.values(images(current)).every(pinned) && Object.values(images(predecessor)).every(pinned) &&
    same(runtimeImages(images(predecessor)), input.runtime?.apiImages) && binding.images.gateway === input.runtime.apiImages.gateway &&
    Object.keys(input.runnerFiles ?? {}).length === COMPATIBILITY_RUNNER_FILES.length &&
    COMPATIBILITY_RUNNER_FILES.every(path => isDigest(input.runnerFiles[path])) &&
    Object.keys(input.checkoutFiles ?? {}).length === checkoutFiles.length && checkoutFiles.every(path => isDigest(input.checkoutFiles[path])) &&
    kinds.every(name => current.sources?.[name]?.commit === binding.sources?.[name]?.commit &&
      isDigest(input.postMigrationJournals?.[name]) && isDigest(input.migration?.[name]?.journalSha256) &&
      isDigest(input.migration?.[name]?.schemaBaselineSha256)) && input.frontendDeployments?.serving?.id === input.runtime?.serving?.id &&
    input.frontendDeployments?.standby?.id === input.runtime?.standby?.id &&
    [input.frontendDeployments.serving, input.frontendDeployments.standby].every(row => /^p1-[1-9][0-9]*-[1-9][0-9]*$/u.test(row.releaseId)) &&
    input.runtime.serving.commit === predecessor.sources.frontend.commit &&
    same(input.restrictedFeatures, { customerSignIn: false, academy: false, paidCourseCheckout: false, community: false }) &&
    input.migration.frontend.pending?.length === 0,
  "Exact attested compatibility inputs are required");
  const executable = verifyFrontendExecutablePlan(input.frontendExecutables, binding, input.runtime);
  require(executable.predecessor.releaseId === input.frontendDeployments.serving.releaseId,
    "Predecessor executable and original deployment release differ");
  return { input, current, predecessor, claimSha256: sha256(stableJson(authorization)) };
}

export function verifyRunnerFiles(input, read, readCheckout) {
  for (const file of COMPATIBILITY_RUNNER_FILES) require(sha256(read(file)) === input.runnerFiles[file], "Reviewed compatibility runner closure differs");
  for (const file of checkoutFiles) require(sha256(readCheckout(file)) === input.checkoutFiles[file], "Reviewed compatibility checkout closure differs");
}

export function verifyApiCompatibilityReport(report, { input, current, predecessor }) {
  require(report.status === "PUBLISHED_APPLICATION_ROLLBACK_AND_DURABLE_RECOVERY_PASS" && report.cachedOnly === true &&
    report.contractPhase === "p2" && report.runnerSha256 === input.runnerFiles["published-recovery-harness.mjs"] && report.cleanupPassed === true &&
    fixtures.every(name => report.fixtureHashes?.[name] === input.runnerFiles[`harness/${name}.mjs`]) &&
    report.stagingFixtureSha256 === input.runnerFiles["host/staging_fixture.mjs"] && report.stagingWorkSha256 === input.runnerFiles["host/staging_work.mjs"] &&
    report.productionChanged === false && report.actualStagingChanged === false &&
    report.applicationVersionOverlapped === false && report.frontendSource === current.sources.frontend.commit &&
    report.currentRelease === current.releaseId && report.rollbackRelease === predecessor.releaseId &&
    same(report.images, images(current)) && same(report.rollbackImages, images(predecessor)), "Owned API compatibility runner refused");
  const journals = Object.fromEntries(["course", "community"].map(name => [name, input.postMigrationJournals[name]]));
  require(same(report.postMigrationJournals, journals) && Array.isArray(report.rounds) && report.rounds.length === phases.length &&
    report.rounds.every((round, index) => {
      const manifest = index === 1 ? predecessor : current;
      const pins = images(manifest);
      const expected = { gateway: pins.gateway, "course-tls": pins.gateway, "community-tls": pins.gateway,
        "course-api": pins.courseRuntime, "course-publisher": pins.courseRuntime, "course-snapshot": pins.courseRuntime,
        "course-media": pins.courseRuntime, "course-export-cleanup": pins.courseRuntime,
        "community-api": pins.communityRuntime, "community-worker": pins.communityRuntime };
      return round.phase === phases[index] && round.releaseId === manifest.releaseId && round.preservedPriorBusinessRows === true &&
        Array.isArray(round.records) && round.records.length > 0 && round.records.every(record => record.passed === true) &&
        Array.isArray(round.runningImages) && round.runningImages.every(row => /^sha256:[a-f0-9]{64}$/u.test(row.localImageId)) &&
        same(Object.fromEntries(round.runningImages.map(row => [row.service, row.reference])), expected) &&
        round.runningImages.length === Object.keys(expected).length && round.gracefulStop?.processes?.length === Object.keys(expected).length &&
        round.gracefulStop.processes.every(row => row.running === false && row.exitCode === 0 && row.oomKilled === false);
    }), "Old and new API runtimes were not verified on the exact post-migration journals");
  return journals;
}

export function verifyCompatibilityEvidence(caseData, apiEnvelope, frontendEnvelope, now = Date.now()) {
  const { input, current, predecessor, claimSha256 } = caseData;
  const api = verifyOperatorEnvelope(apiEnvelope, input.apiRunnerPublicKey, "production-api-compatibility-rehearsal");
  const frontend = verifyOperatorEnvelope(frontendEnvelope, input.frontendRunnerPublicKey, "production-frontend-compatibility-rehearsal");
  const fresh = value => {
    const age = now - Date.parse(value);
    return age >= 0 && age < 24 * 3600_000 && Date.parse(value) >= Date.parse(input.approvedAt);
  };
  require(api.version === 1 && api.claimSha256 === claimSha256 && fresh(api.verifiedAt) && isDigest(api.harnessReceiptSha256) &&
    same(api.postMigrationJournals, { course: input.postMigrationJournals.course, community: input.postMigrationJournals.community }) &&
    frontend.version === 1 && frontend.claimSha256 === claimSha256 && fresh(frontend.verifiedAt) &&
    frontend.apiEvidenceSha256 === sha256(stableJson(apiEnvelope)) && frontend.postMigrationJournalSha256 === input.postMigrationJournals.frontend &&
    frontend.current.source === current.sources.frontend.commit && frontend.predecessor.source === predecessor.sources.frontend.commit &&
    frontendLanes.every(lane => {
      const { deploymentBindingSha256, immutableExecutableSha256, buildAttestationSha256,
        applicationReadsPassed, writerBoundaryPassed, syntheticCheckoutContinuityPassed } = frontend[lane];
      return applicationReadsPassed === true && writerBoundaryPassed === true && syntheticCheckoutContinuityPassed === true &&
        immutableExecutableSha256 === input.frontendExecutables[lane].immutableExecutableSha256 &&
        buildAttestationSha256 === input.frontendExecutables[lane].buildAttestationSha256 &&
        deploymentBindingSha256 === sha256(stableJson(input.frontendExecutables[lane]));
    }),
  "Exact executable frontend rehearsal and matching API evidence are required");
  const attach = { apiEvidenceSha256: sha256(stableJson(apiEnvelope)), frontendEvidenceSha256: sha256(stableJson(frontendEnvelope)),
    verifiedAt: new Date(now).toISOString() };
  return { forward: { version: 1, ...attach, bindingSha256: sha256(stableJson(input.binding)), migration: input.migration,
    runtime: input.runtime, frontendDeployments: input.frontendDeployments, frontendExecutables: input.frontendExecutables,
    restrictedFeatures: input.restrictedFeatures, backwardCompatible: true },
  rollback: { version: 1, ...attach, releaseId: input.binding.releaseId, candidateSha256: input.binding.candidateSha256,
    forwardImages: runtimeImages(images(current)), fallbackImages: runtimeImages(images(predecessor)),
    forwardFrontendCommit: current.sources.frontend.commit, fallbackFrontend: input.runtime.serving, frontendExecutables: input.frontendExecutables,
    postMigrationJournals: input.postMigrationJournals, oldAndNewRuntimePassed: true, backwardCompatible: true, databaseRestore: false } };
}

function readPrivate(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    require(stat.isFile() && stat.uid === process.geteuid() && stat.nlink === 1 && (stat.mode & 0o077) === 0 &&
      stat.size > 0 && stat.size <= 2_000_000, "Private bounded compatibility input required");
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

function pinnedReviewKey() {
  const fd = openSync(reviewPublicKeyPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    require(realpathSync(reviewPublicKeyPath) === reviewPublicKeyPath && stat.isFile() && stat.uid === 0 && stat.nlink === 1 &&
      (stat.mode & 0o022) === 0 && stat.size > 0 && stat.size < 4096, "Independently installed compatibility review trust anchor required");
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

function writeNew(path, value) {
  const fd = openSync(path, "wx", 0o600);
  try { writeFileSync(fd, stableJson(value) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
}

function signedResult(kind, payload, envKey, configuredPublicKey) {
  const key = createPrivateKey(envKey);
  require(key.asymmetricKeyType === "ed25519" && sha256(pub(key)) === sha256(pub(configuredPublicKey)), "Exact compatibility signer required");
  return { version: 1, kind, payload, signature: sign(null, Buffer.from(stableJson([1, kind, payload])), key).toString("base64url") };
}

function main() {
  const [mode, directory, source] = process.argv.slice(2);
  require(process.env.LASH_SUCCESSOR_OFFLINE_COMPATIBILITY_ENABLED === "true" && ["api", "combine"].includes(mode) &&
    process.argv.length === (mode === "api" ? 5 : 4) && realpathSync(directory) === directory, "Offline compatibility runner disabled");
  const privateDir = lstatSync(directory);
  require(privateDir.isDirectory() && privateDir.uid === process.geteuid() && (privateDir.mode & 0o777) === 0o700,
    "Private compatibility run directory required");
  const file = name => join(directory, name);
  const read = name => JSON.parse(readPrivate(file(name)));
  const caseData = verifyCompatibilityInputs(read("authorized-inputs.json"), pinnedReviewKey(),
    readPrivate(file("current-candidate.json")), readPrivate(file("predecessor-candidate.json")));
  if (mode === "api") {
    const { current, predecessor, input, claimSha256 } = caseData;
    require(realpathSync(source) === source, "Exact compatibility checkout required");
    const verifyFiles = () => verifyRunnerFiles(input, path => readFileSync(join(dirname(harness), path)),
      path => readFileSync(join(source, path)));
    verifyFiles();
    const selected = m => ({ releaseId: m.releaseId, contractPhase: m.contractPhase,
      sources: Object.fromEntries(kinds.map(name => [name, m.sources[name].commit])), images: images(m) });
    writeNew(file("api-current.json"), selected(current));
    writeNew(file("api-predecessor.json"), selected(predecessor));
    const dockerSettings = file("empty-docker-config");
    mkdirSync(dockerSettings, { mode: 0o700 });
    execFileSync(process.execPath, [harness, "--cached-only", "--source-root", source,
      "--candidate", file("api-current.json"), "--rollback-candidate", file("api-predecessor.json"),
      "--docker-host", "unix:///var/run/docker.sock", "--output", file("api-harness.json")], {
      env: { PATH: process.env.PATH, HOME: directory, LANG: "C", DOCKER_CONFIG: dockerSettings }, timeout: 900_000, stdio: "ignore",
    });
    const raw = readPrivate(file("api-harness.json"));
    verifyFiles();
    const postMigrationJournals = verifyApiCompatibilityReport(JSON.parse(raw), caseData);
    writeNew(file("api-evidence.json"), signedResult("production-api-compatibility-rehearsal", { version: 1, claimSha256,
      verifiedAt: new Date().toISOString(), postMigrationJournals, harnessReceiptSha256: sha256(raw) },
    process.env.LASH_API_COMPATIBILITY_SIGNING_KEY, input.apiRunnerPublicKey));
  } else {
    const { forward, rollback } = verifyCompatibilityEvidence(caseData, read("api-evidence.json"), read("frontend-evidence.json"));
    const secret = process.env.LASH_PRODUCTION_COMPATIBILITY_SIGNING_KEY, key = caseData.input.compatibilityPublicKey;
    writeNew(file("forward-compatibility.json"), signedResult("production-forward-compatibility", forward, secret, key));
    writeNew(file("rollback-compatibility.json"), signedResult("production-rollback-compatibility", rollback, secret, key));
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { main(); }
  catch { process.stderr.write("Offline release compatibility is disabled or unverified\n"); process.exitCode = 1; }
}
