import { createHash, createPublicKey, verify } from "node:crypto";
import { ARTIFACT_COMPONENTS, isArtifactDigest } from "../artifact-build-inputs.mjs";
import { isGithubId, isRevision, SOURCE_OPERATOR_ID } from "../source-policy.mjs";
import { isDigest, isLaunchNonce, repository } from "../ephemeral-staging/policy.mjs";

export const PRODUCTION_PROJECT = "prj_wvBLVsXzC1XMZ11hSIfBi2bHXsyy";
export const PRODUCTION_HOST = "lash-her-api-production-successor-p600";
export const PRODUCTION_DATABASE_HOST = "postgres.production.lashher.internal";
export const PRODUCTION_CLUSTER = "7711592703488815152";
export const PRODUCTION_ORIGIN = "https://release-operator.lashher.com";
export const RELEASE_TICKET_MS = 10 * 60_000;
export const RELEASE_OPERATION_MS = 25 * 60_000;
export const RELEASE_RECOVERY_MS = 5 * 60_000;
export const SELECTED_SERVICES = ["frontend", "course", "community"];
const aliases = ["lashher.com", "lash-her-frontend.vercel.app"];

const productionDatabase = name => `lash_her_${name}_production`;
const cleanRecord = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const deploymentId = value => typeof value === "string" && /^dpl_[A-Za-z0-9]+$/u.test(value);
const timestamp = value => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const age = (value, now, minutes) => timestamp(value) && Date.parse(value) <= now && now - Date.parse(value) <= minutes * 60_000;
const validTag = value => typeof value === "string" && /^[0-9]{4}_[a-z0-9_]+$/u.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const require = (condition, message) => { if (!condition) throw new Error(message); };
const runtimeImages = value => cleanRecord(value, ["gateway", "courseRuntime", "communityRuntime"]) &&
  Object.entries(value).every(([name, image]) => {
    const component = ARTIFACT_COMPONENTS.find(item => item.key === name);
    return typeof image === "string" && image.startsWith(`ghcr.io/princessdardan/${component.image}@`) &&
      isArtifactDigest(image.split("@")[1]);
  });

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

export const stableJson = value => JSON.stringify(canonical(value));
export const sha256 = value => createHash("sha256").update(value).digest("hex");
export const same = (left, right) => stableJson(left) === stableJson(right);

export function verifyOperatorEnvelope(envelope, pem, kind) {
  require(cleanRecord(envelope, ["version", "kind", "payload", "signature"]) && envelope.version === 1 &&
    envelope.kind === kind && typeof envelope.signature === "string" && /^[A-Za-z0-9_-]{86}$/u.test(envelope.signature),
  "Signed production operator evidence required");
  const verifier = createPublicKey(pem);
  require(verifier.asymmetricKeyType === "ed25519" && verify(null,
    Buffer.from(stableJson([1, kind, envelope.payload])), verifier, Buffer.from(envelope.signature, "base64url")),
  "Production operator signature refused");
  return envelope.payload;
}

export function releaseBinding({ candidate, candidateSha256, workflow }, stage, acceptanceSha256, stagingRun, environmentId) {
  require(stagingRun.attempt === "1" && stagingRun.repository === repository && stagingRun.ref === "refs/heads/main" &&
    isGithubId(stagingRun.runId) && isGithubId(String(environmentId)) && isDigest(candidateSha256) &&
    isDigest(acceptanceSha256) && isLaunchNonce(stage.launchNonce) && stage.releaseId === candidate.releaseId &&
    stage.candidateSha256 === candidateSha256 &&
    candidate.releaseId === `p1-${workflow.runId}-${workflow.attempt}` &&
    candidate.sources.frontend.commit === stagingRun.commit, "Exact reviewed production release required");
  const sources = Object.fromEntries(SELECTED_SERVICES.map(name => {
    const value = candidate.sources[name];
    require(isRevision(value.commit) && isGithubId(value.ciRunId) && positive(value.ciAttempt) &&
      value.requiredChecks === "passed" && isArtifactDigest(value.ciWorkflowSha256), "Passing exact source CI required");
    return [name, { commit: value.commit, ciRunId: value.ciRunId, ciAttempt: value.ciAttempt, ciWorkflowSha256: value.ciWorkflowSha256 }];
  }));
  const images = Object.fromEntries(ARTIFACT_COMPONENTS.map(({ key, image }) => {
    const immutable = candidate.artifacts[key]?.image;
    require(typeof immutable === "string" && immutable.startsWith(`ghcr.io/princessdardan/${image}@`) &&
      isArtifactDigest(immutable.split("@")[1]), "Exact immutable production image required");
    return [key, immutable];
  }));
  return { repository, releaseId: candidate.releaseId, candidateSha256, acceptanceSha256, launchNonce: stage.launchNonce,
    stagingRun, candidateRun: workflow, environmentId: String(environmentId), reviewerId: SOURCE_OPERATOR_ID,
    productionHost: PRODUCTION_HOST, productionProject: PRODUCTION_PROJECT, databaseHost: PRODUCTION_DATABASE_HOST,
    contractSha256: candidate.contractManifestSha256, phase2ContractSha256: candidate.phase2ContractManifestSha256,
    sources, images };
}

function writer(value) {
  return cleanRecord(value, ["id", "commit", "producerSha256"]) && deploymentId(value.id) &&
    isRevision(value.commit) && isDigest(value.producerSha256);
}

export function verifyFrontendExecutablePlan(value, binding, runtime) {
  const lanes = ["current", "predecessor"];
  require(cleanRecord(value, lanes) && lanes.every(lane => {
    const row = value[lane];
    return cleanRecord(row, ["deployment", "releaseId", "immutableExecutableSha256", "buildAttestationSha256", "runtimeConfigSha256"]) &&
      writer(row.deployment) && /^p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}$/u.test(row.releaseId) &&
      [row.immutableExecutableSha256, row.buildAttestationSha256, row.runtimeConfigSha256].every(isDigest);
  }) && same(value.predecessor.deployment, runtime.serving) &&
    value.current.deployment.commit === binding.sources.frontend.commit,
  "Exact attested frontend executable plan required");
  const { current, predecessor } = value;
  require(current.deployment.commit === predecessor.deployment.commit ? same(current, predecessor) :
    current.releaseId === binding.releaseId && ![runtime.serving.id, runtime.standby.id].includes(current.deployment.id) &&
    ![runtime.serving.producerSha256, runtime.standby.producerSha256].includes(current.deployment.producerSha256),
  "Qualified frontend replacement identity differs");
  return value;
}

function migrations(value) {
  return cleanRecord(value, SELECTED_SERVICES) && SELECTED_SERVICES.every(name => {
    const row = value[name];
    return cleanRecord(row, ["database", "journalSha256", "schemaBaselineSha256", "pending"]) &&
      row.database === productionDatabase(name) && isDigest(row.journalSha256) && isDigest(row.schemaBaselineSha256) &&
      Array.isArray(row.pending) && row.pending.length <= 32 && new Set(row.pending.map(item => item?.tag)).size === row.pending.length &&
      row.pending.every(item => cleanRecord(item, ["tag", "sqlSha256", "compatibility"]) &&
        validTag(item.tag) && isDigest(item.sqlSha256) && item.compatibility === "backward-compatible");
  });
}

export function verifyPreflight(proof, binding, { now = Date.now(), approvedPlan, maxAgeMinutes = 10 } = {}) {
  const executable = proof?.frontendExecutables;
  require(cleanRecord(proof, ["bindingSha256", "observedAt", "target", "migration", "recovery", "runtime", "operation",
    ...(executable === undefined ? [] : ["frontendExecutables"])]) &&
    proof.bindingSha256 === sha256(stableJson(binding)) && age(proof.observedAt, now, maxAgeMinutes),
  "Recent exact production preflight required");
  const { target, migration, recovery, runtime, operation } = proof;
  require(cleanRecord(target, ["host", "databaseHost", "cluster", "project"]) &&
    target.host === PRODUCTION_HOST && target.databaseHost === PRODUCTION_DATABASE_HOST &&
    target.cluster === PRODUCTION_CLUSTER && target.project === PRODUCTION_PROJECT, "Production target identity changed");
  require(migrations(migration), "Reviewed production migration hashes and backward compatibility required");
  require(cleanRecord(recovery, ["baseVersionSha256", "archiveHeadSha256", "restoreDrillSha256", "archiveObservedAt", "snapshotSha256"]) &&
    [recovery.baseVersionSha256, recovery.archiveHeadSha256, recovery.restoreDrillSha256, recovery.snapshotSha256].every(isDigest) &&
    age(recovery.archiveObservedAt, Date.parse(proof.observedAt), 15), "Usable versioned backup, recent WAL and restore evidence required");
  require(cleanRecord(runtime, ["serving", "standby", "aliases", "activeWriters", "epoch", "managedSquareIntake",
    "squareReplayOwner", "unsettledPayments", "schedules", "configurationSha256", "squareConfigSha256", "apiImages"]) &&
    writer(runtime.serving) && writer(runtime.standby) && runtime.serving.id !== runtime.standby.id &&
    runtime.serving.producerSha256 !== runtime.standby.producerSha256 && cleanRecord(runtime.aliases, aliases) &&
    aliases.every(name => runtime.aliases[name] === runtime.serving.id) && runtime.activeWriters === 1 && positive(runtime.epoch) &&
    runtime.managedSquareIntake === true && runtime.squareReplayOwner === runtime.serving.id &&
    runtime.unsettledPayments === 0 && runtime.schedules === 9 && isDigest(runtime.configurationSha256) &&
    isDigest(runtime.squareConfigSha256) && runtimeImages(runtime.apiImages),
  "Confirmed current writer, payment and producer state required");
  require(cleanRecord(operation, ["planSha256", "compatibilitySha256", "rollbackSha256"]) &&
    Object.values(operation).every(isDigest), "Reviewed production operator plan required");
  const plan = { bindingSha256: proof.bindingSha256, target, migration, runtime, operation,
    ...(executable === undefined ? {} : { frontendExecutables: verifyFrontendExecutablePlan(executable, binding, runtime) }) };
  require(!approvedPlan || same(plan, approvedPlan), "Production plan changed after the approval request");
  return plan;
}

export function executionRequest(binding, plan, requestSha256, now = Date.now()) {
  require(isDigest(requestSha256) && plan.bindingSha256 === sha256(stableJson(binding)), "Exact signed approval request required");
  return { version: 1, operation: "deploy-reviewed-release", binding, planSha256: sha256(stableJson(plan)),
    requestSha256, deadline: new Date(now + RELEASE_TICKET_MS).toISOString() };
}

export function frontendChanges(binding, plan) {
  return binding.sources.frontend.commit !== plan.runtime.serving.commit;
}

export function verifyRoutedWriter(state, expected, epoch, { transferred = false } = {}) {
  require(writer(expected) && same(state?.current, expected) && cleanRecord(state.aliases, aliases) &&
    aliases.every(name => state.aliases[name] === expected.id) && state.activeWriters === 1 && positive(state.epoch) &&
    (transferred ? state.epoch >= epoch + 2 && (state.epoch - epoch) % 4 === 2 : state.epoch === epoch),
  "Verified exact production routing and writer epoch required");
}

export function verifyPaymentState(state, deployment) {
  require(state?.squareReplayOwner === deployment && state.managedSquareIntake === true &&
    state.unsettledPayments === 0 && state.schedules === 9, "Verified production replay and payment state required");
}

export function verifyExecutionReceipt(value, request, plan, now = Date.now()) {
  require(cleanRecord(value, ["requestSha256", "planSha256", "observedAt", "state", "reason", "result"]) &&
    value.requestSha256 === sha256(stableJson(request)) && value.planSha256 === request.planSha256 &&
    age(value.observedAt, now, 35), "Exact production execution receipt required");
  if (value.state === "running") {
    require(value.reason === null && value.result === null, "Ambiguous production execution receipt");
    return value.state;
  }
  if (value.state === "held") {
    require(["migration-partial", "payment-uncertain", "routing-uncertain", "writer-uncertain", "scope-lost",
      "qualification-missing", "preflight-drift", "smoke-failed"].includes(value.reason) && value.result === null,
    "Ambiguous production hold receipt");
    return value.state;
  }
  const result = value.result;
  const transfer = frontendChanges(request.binding, plan);
  require(["deployed", "rolled-back"].includes(value.state) && value.reason === null &&
    cleanRecord(result, ["current", "standby", "forward", "aliases", "epoch", "activeWriters", "migrationReceipts", "apiImages",
      "databaseCompatibilitySha256", "squareReplayOwner", "managedSquareIntake", "unsettledPayments", "schedules", "smoke"]) &&
    writer(result.current) && writer(result.standby) && result.current.id !== result.standby.id &&
    result.current.producerSha256 !== result.standby.producerSha256 && cleanRecord(result.migrationReceipts, SELECTED_SERVICES) &&
    Object.values(result.migrationReceipts).every(isDigest), "Verified writer transfer, migration and payment state required");
  const forward = result.forward;
  if (transfer) {
    require(cleanRecord(forward, ["current", "epoch"]) && writer(forward.current) &&
      forward.current.commit === request.binding.sources.frontend.commit &&
      [plan.runtime.serving, plan.runtime.standby].every(prior =>
        prior.id !== forward.current.id && prior.producerSha256 !== forward.current.producerSha256) &&
      positive(forward.epoch) && forward.epoch >= plan.runtime.epoch + 2 && (forward.epoch - plan.runtime.epoch) % 4 === 2,
    "Exact forward deployment and writer epoch required");
  } else {
    require(same(forward, { current: plan.runtime.serving, epoch: plan.runtime.epoch }), "API-only release must preserve the frontend writer");
  }
  verifyPaymentState(result, result.current.id);
  if (value.state === "deployed") {
    verifyRoutedWriter(result, forward.current, forward.epoch);
    require(same(result.standby, transfer ? plan.runtime.serving : plan.runtime.standby) &&
      same(result.apiImages, Object.fromEntries(["gateway", "courseRuntime", "communityRuntime"].map(key => [key, request.binding.images[key]]))) &&
      result.databaseCompatibilitySha256 === plan.operation.compatibilitySha256, "Wrong forward production deployment");
  } else {
    verifyRoutedWriter(result, plan.runtime.serving, forward.epoch, { transferred: transfer });
    require(same(result.standby, plan.runtime.standby) &&
      result.databaseCompatibilitySha256 === plan.operation.rollbackSha256 &&
      same(result.apiImages, plan.runtime.apiImages),
    "Compatible rollback evidence required");
  }
  require(cleanRecord(result.smoke, ["publicAliases", "inventory", "writerAdmission", "squareReadOnly", "workerReadiness", "tls"]) &&
    Object.values(result.smoke).every(check => check === "passed"), "Production smoke checks required");
  return value.state;
}
