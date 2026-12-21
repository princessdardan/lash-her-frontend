import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertCompatibilityReviewRecord, compatibilityReviewFile } from "../../scripts/api-contract-compatibility-review.mjs";
import { hasCandidateSourceApproval, isGithubId, isRevision, PRIVATE_AUTOMATIC_QUALIFICATION_APPROVAL, PRIVATE_FRONTEND_WORKFLOW, PRIVATE_QUALIFICATION_APPROVAL,
  PRIVATE_QUALIFICATION_WORKFLOW, SOURCE_OPERATOR_ID, SOURCE_REPOSITORIES, privateSourceTuple, validContractRevisions } from "./source-policy.mjs";
import { decodeQualificationTargetJson, parseQualificationTargetProfileRef, QualificationTargetProfileError,
  requireQualificationTargetProfile, resolveQualificationTargetProfile,
  STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE } from "./qualification-target-profile.mjs";

const REPOSITORIES = {
  frontend: "https://github.com/princessdardan/lash-her-frontend.git",
  course: "https://github.com/princessdardan/lash-her-course-api.git",
  community: "https://github.com/princessdardan/lash-her-community-api.git",
};
const ARTIFACTS = ["courseRuntime", "courseMigration", "communityRuntime", "communityMigration", "gateway", "frontendMigration"];
const ARTIFACT_SOURCES = {
  gateway: "frontend", frontendMigration: "frontend", courseRuntime: "course", courseMigration: "course",
  communityRuntime: "community", communityMigration: "community",
};

const ownProfile = (value) => value && typeof value === "object" && Object.hasOwn(value, "qualificationTargetProfile");
const digest = (value) => typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value) && !/^sha256:0+$/u.test(value);

function imageWorkflow(value) {
  return value?.repository === SOURCE_REPOSITORIES.frontend && value.ref === "refs/heads/main" &&
    isRevision(value.commit) && isGithubId(value.runId) && isGithubId(value.attempt);
}

function validImageProducer(value, name) {
  const artifact = value.artifacts?.[name], producer = artifact?.producer, source = ARTIFACT_SOURCES[name];
  const selected = value.sources?.[source]?.commit, workflow = value.buildWorkflow;
  const historical = artifact?.reusedFrom;
  if (!artifact || artifact.selectedSourceCommit !== selected || !isRevision(producer?.sourceCommit) ||
      !imageWorkflow(producer.workflow) || !imageWorkflow(workflow) || workflow.commit !== value.sources?.frontend?.commit ||
      artifact.platform !== "linux/amd64" || !digest(artifact.builderProvenanceSha256) || !digest(artifact.verificationSha256) ||
      !["built", "reused"].includes(artifact.buildMode) ||
      ((source === "frontend") && producer.workflow.commit !== producer.sourceCommit) ||
      (name.endsWith("Migration") && producer.sourceCommit !== selected)) return false;
  if (artifact.buildMode === "built") return historical === undefined && producer.sourceCommit === selected &&
    Object.keys(workflow).every(key => producer.workflow[key] === workflow[key]) &&
    (artifact.buildInputsSha256 === null || digest(artifact.buildInputsSha256));
  return digest(artifact.buildInputsSha256) && digest(historical?.manifestSha256) && imageWorkflow(historical.workflow) &&
    typeof historical.releaseId === "string" && /^p1-[1-9][0-9]*-[1-9][0-9]*$/u.test(historical.releaseId) &&
    historical.releaseId === `p1-${historical.workflow.runId}-${historical.workflow.attempt}` &&
    historical.workflow.runId !== workflow.runId;
}

function profiledCandidateCarriers(value) {
  return [value, value?.sourceApproval, value?.integration, ...Object.values(value?.sources ?? {}), value?.workload,
    value?.approval, ...(value?.frontendMigration === undefined ? [] : [value.frontendMigration])];
}

function hasPrivateCandidateAuthority(value) {
  const workflow = value.qualificationWorkflow, approval = value.sourceApproval;
  if (!(workflow?.repository === SOURCE_REPOSITORIES.course && workflow.path === PRIVATE_QUALIFICATION_WORKFLOW &&
    workflow.ref === "refs/heads/main" && isRevision(workflow.commit) &&
    (workflow.sourceCommit ?? workflow.commit) === value.sources?.course?.commit &&
    (workflow.sourceCommit === undefined || (workflow.event && isRevision(workflow.sourceCommit) &&
      workflow.sourceCommit !== workflow.commit)) &&
    isGithubId(workflow.runId) && workflow.attempt === "1" && approval?.runId === workflow.runId && approval.runAttempt === 1 &&
    value.buildWorkflow?.path === PRIVATE_FRONTEND_WORKFLOW)) return false;
  if (approval.mode === PRIVATE_QUALIFICATION_APPROVAL) {
    return approval.operatorGithubUserId === SOURCE_OPERATOR_ID && !Object.hasOwn(workflow, "event") &&
      !Object.hasOwn(value.buildWorkflow, "event");
  }
  if (approval.mode !== PRIVATE_AUTOMATIC_QUALIFICATION_APPROVAL || Object.hasOwn(approval, "operatorGithubUserId") ||
      !digest(approval.frontendWorkflowSha256) || !digest(approval.qualificationWorkflowSha256) ||
      !isGithubId(workflow.actorGithubUserId) || !Number.isFinite(Date.parse(approval.verifiedAt)) ||
      ![undefined, "workflow_run"].includes(value.buildWorkflow.event)) return false;
  const trigger = workflow.trigger;
  if (!Object.hasOwn(SOURCE_REPOSITORIES, trigger?.service) || !isGithubId(trigger.runId)) return false;
  if (trigger.service === "course" ? workflow.event !== "workflow_run" || workflow.actorGithubUserId !== SOURCE_OPERATOR_ID :
    workflow.event !== "workflow_dispatch" || workflow.actorGithubUserId === SOURCE_OPERATOR_ID ||
    !isGithubId(trigger.notificationRunId) || !["automatic", "owner-redelivery"].includes(trigger.delivery)) return false;
  if (trigger.commit !== value.sources[trigger.service]?.commit ||
      trigger.runId !== (trigger.service === "frontend" ? value.buildWorkflow.runId : value.sources[trigger.service]?.ciRunId)) return false;
  const revisions = {};
  for (const service of Object.keys(SOURCE_REPOSITORIES)) {
    const source = value.sources?.[service];
    if (!isRevision(source?.commit) || source.ciAttempt !== 1 || source.ciEvent !== "push" ||
        source.sourceProtection !== "signed-owner-merge-and-ci") return false;
    revisions[service] = source.commit;
  }
  return approval.sourceTupleSha256 === privateSourceTuple(revisions);
}

function validatePlatformManifest(value, expectedQualificationTargetProfile, offlinePrivate = false) {
  const failures = [];
  const require = (condition, message) => { if (!condition) failures.push(message); };
  const commit = (value) => typeof value === "string" && /^[0-9a-f]{40}$/u.test(value) && !/^0+$/u.test(value);
  if (!value || typeof value !== "object") return ["Release manifest required"];
  let expected, profile;
  try {
    if (expectedQualificationTargetProfile !== undefined) {
      expected = parseQualificationTargetProfileRef(expectedQualificationTargetProfile);
      profile = resolveQualificationTargetProfile(expected);
      requireQualificationTargetProfile(expected, ...profiledCandidateCarriers(value));
    } else if (profiledCandidateCarriers(value).some(ownProfile)) {
      throw new QualificationTargetProfileError("QUALIFICATION_TARGET_PROFILE_REFUSED");
    }
  } catch (error) {
    failures.push(error instanceof QualificationTargetProfileError ? error.code : "QUALIFICATION_TARGET_PROFILE_REFUSED");
  }
  require(value.version === (offlinePrivate ? 4 : expected === undefined ? 2 : 3), "Unsupported release version");
  require(offlinePrivate ? value.artifactRegistryProfile === "private-api-v1" : !Object.hasOwn(value, "artifactRegistryProfile"),
    "Unsupported artifact registry profile");
  require(["staging", "production"].includes(value.environment), "Explicit environment required");
  require(typeof value.releaseId === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/u.test(value.releaseId), "Invalid release identifier");
  for (const [name, repository] of Object.entries(REPOSITORIES)) {
    require(value.sources?.[name]?.repository === repository && commit(value.sources?.[name]?.commit), `Exact ${name} source pin required`);
    require(value.sources?.[name]?.requiredChecks === "passed", `${name} required checks must pass`);
  }
  require(digest(value.contractManifestSha256), "Contract artifact hash required");
  if (value.contractPhase !== undefined || value.phase2ContractManifestSha256 !== undefined) {
    require(value.contractPhase === "p2" && digest(value.phase2ContractManifestSha256) &&
      value.frontendMigration?.contractPhase === "p2" && value.frontendMigration.phase2ContractManifestSha256 === value.phase2ContractManifestSha256,
    "Phase 2 contract artifact binding required");
  }
  require((offlinePrivate && Object.hasOwn(value, "qualificationWorkflow") ? hasPrivateCandidateAuthority(value) : hasCandidateSourceApproval(value)) &&
    typeof value.sourceApproval?.runId === "string" && /^[1-9][0-9]{0,19}$/u.test(value.sourceApproval.runId) &&
    Number.isSafeInteger(value.sourceApproval?.runAttempt) && value.sourceApproval.runAttempt > 0 &&
    Number.isFinite(Date.parse(value.sourceApproval?.verifiedAt)), "Operator dispatch and CI evidence required");
  if (Object.hasOwn(value, "phase2ContractRevisions")) require(value.contractPhase === "p2" &&
    validContractRevisions(value.phase2ContractRevisions), "Reviewed contract revisions required");
  for (const name of ARTIFACTS) {
    const artifact = value.artifacts?.[name];
    require(typeof artifact?.image === "string" && /^(?:ghcr\.io\/princessdardan\/[a-z0-9-]+|prom\/(?:prometheus|node-exporter))@sha256:[0-9a-f]{64}$/u.test(artifact.image) && !/@sha256:0+$/u.test(artifact.image), `${name} immutable image required`);
    require(digest(artifact?.sbomSha256) && digest(artifact?.provenanceSha256), `${name} SBOM and verified provenance required`);
    require(artifact?.scan === "passed", `${name} dependency/image scan must pass`);
    if (offlinePrivate) {
      require([2, 3, 4].includes(value.imageEvidenceVersion), "Private image evidence version required");
      const gatewayReuse = name === "gateway" && (value.imageEvidenceVersion === 3 ||
        (value.imageEvidenceVersion === 4 && artifact?.reusedGateway !== undefined));
      const migrationReuse = name === "frontendMigration" && value.imageEvidenceVersion === 4;
      if (gatewayReuse || migrationReuse) {
        const reuse = gatewayReuse ? artifact?.reusedGateway : artifact?.reusedMigration;
        require(artifact?.buildMode === "reused" && reuse?.version === 1 &&
          digest(reuse.inputsSha256) && digest(reuse.selectionBundleSha256), "Private image evidence mode mismatches its version");
        require(!Object.hasOwn(artifact ?? {}, gatewayReuse ? "reusedMigration" : "reusedGateway"), "Unexpected image reuse record");
      } else require(artifact?.buildMode === "built" && !Object.hasOwn(artifact, "reusedGateway") &&
        !Object.hasOwn(artifact, "reusedMigration"), "Private image evidence mode mismatches its version");
    } else {
      // A private manifest stripped of its version/profile must still be
      // refused by every existing release and staging entry point.
      require(typeof artifact?.image !== "string" || !artifact.image.startsWith("ghcr.io/princessdardan/lash-her-private-"), "Private registry profile is offline only");
      if (value.imageEvidenceVersion !== undefined || artifact?.producer !== undefined) {
        require(value.imageEvidenceVersion === 1 && validImageProducer(value, name), `${name} immutable image producer required`);
      }
    }
  }
  require(value.artifacts?.courseRuntime?.image !== value.artifacts?.courseMigration?.image, "Course runtime and migration artifacts must differ");
  require(value.artifacts?.communityRuntime?.image !== value.artifacts?.communityMigration?.image, "Community runtime and migration artifacts must differ");
  require(value.workload?.environment === "production" && typeof value.workload?.projectId === "string" && /^prj_[A-Za-z0-9]+$/u.test(value.workload.projectId), "Exact workload project/target required");
  if (expected !== undefined) require(profile?.kind === "existing-staging" && profile.selectionPolicy === "existing-staging-v1" &&
    value.environment === profile.environment && value.environment === "staging" &&
    value.workload?.environment === profile.frontend?.workloadEnvironment && value.workload?.projectId === profile.frontend?.projectId,
  "QUALIFICATION_TARGET_PROFILE_POLICY_REFUSED");
  return failures;
}

export function validatePlatformRelease(value, now = new Date(), expectedQualificationTargetProfile) {
  const failures = validatePlatformManifest(value, expectedQualificationTargetProfile);
  if (!value || typeof value !== "object") return failures;
  const require = (condition, message) => { if (!condition) failures.push(message); };
  require(value.approval?.state === "approved" && value.approval?.operator === "Dardan" &&
    value.approval.environment === value.environment && value.approval.releaseId === value.releaseId &&
    Number.isFinite(Date.parse(value.approval.approvedAt)) && Date.parse(value.approval.approvedAt) <= now.getTime(),
    "Operator approval for this release and environment required");
  if (value.environment === "production") {
    const staging = value.staging;
    require(staging?.state === "passed" && typeof staging.releaseId === "string" && staging.releaseId.length > 0 &&
      Number.isFinite(Date.parse(staging.verifiedAt)) && Date.parse(staging.verifiedAt) <= now.getTime() &&
      typeof staging.receiptRef === "string" && staging.receiptRef.length > 0 &&
      staging.contractManifestSha256 === value.contractManifestSha256 &&
      staging.contractPhase === value.contractPhase && staging.phase2ContractManifestSha256 === value.phase2ContractManifestSha256 &&
      Object.keys(REPOSITORIES).every((name) => staging.sources?.[name]?.commit === value.sources?.[name]?.commit) &&
      ARTIFACTS.every((name) => staging.artifacts?.[name]?.image === value.artifacts?.[name]?.image),
      "Production requires the exact staging-tested source and artifact digests");
  }
  require(value.migrations?.course?.state === "verified" && value.migrations?.community?.state === "verified", "Locked migration/lineage receipts required");
  require(value.migrations?.frontend?.state === "verified", "Frontend migration/lineage receipt required");
  require(value.recovery?.state === "verified", "Compatible recovery/rollback evidence required");
  // Dardan's November 1 scope decision removes billing/spending evidence from
  // release acceptance. Affordability metadata is advisory, not authorization.
  require(value.scheduler?.state === "verified" && value.scheduler?.cancellation === "verified", "Qualified scheduler and strict cancellation required");
  // Operational monitoring/alerts are deferred by the operator's October 29
  // scope decision. They do not gate this plan's release manifest.
  return failures;
}

// A replacement plan binds a qualified build before live receipts can exist.
export function validateStagingReplacementCandidate(value) {
  return validateQualifiedStagingCandidate(value, STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE);
}

function validateQualifiedStagingCandidate(value, expectedProfile, offlinePrivate = false) {
  const failures = validatePlatformManifest(value, expectedProfile, offlinePrivate);
  if (failures.length) return failures;
  const { buildWorkflow, sourceApproval, integration, approval, migrations, recovery, scheduler, staging } = value;
  if (value.environment !== "staging" || value.contractPhase !== "p2" || buildWorkflow?.repository !== "princessdardan/lash-her-frontend" ||
      buildWorkflow?.ref !== "refs/heads/main" || !isRevision(buildWorkflow.commit) ||
      (buildWorkflow.sourceCommit ?? buildWorkflow.commit) !== value.sources.frontend.commit ||
      (buildWorkflow.sourceCommit !== undefined && (!(offlinePrivate && value.qualificationWorkflow?.event &&
        buildWorkflow.event === "workflow_run") || buildWorkflow.sourceCommit === buildWorkflow.commit)) ||
      (!(offlinePrivate && Object.hasOwn(value, "qualificationWorkflow")) &&
        (buildWorkflow.runId !== sourceApproval.runId || buildWorkflow.attempt !== String(sourceApproval.runAttempt))) ||
      integration?.state !== "passed" || !digest(integration.reportSha256) || !digest(integration.frontendMigrationRehearsalSha256)) {
    failures.push("Qualified staging candidate build required");
  }
  if (approval?.state !== "pending" || approval.operator !== "Dardan" || approval.approvedAt !== null ||
      approval.environment !== value.environment || approval.releaseId !== value.releaseId ||
      migrations?.course?.state !== "held" || migrations?.community?.state !== "held" || migrations.frontend !== undefined ||
      recovery?.state !== "pending" || scheduler?.state !== "pending" || scheduler.cancellation !== "pending" ||
      (staging !== undefined && staging?.state !== "pending")) {
    failures.push("Unapplied staging candidate required");
  }
  return failures;
}

// Shared candidate shape checks for offline evidence inspection only. Live
// entry points continue to select the existing profile and legacy validator.
export function validateOfflineStagingCandidateEnvelope(value, profile) {
  if (profile === "private-api-v1") return validateQualifiedStagingCandidate(value, STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE, true);
  if (profile === "historical") return validateQualifiedStagingCandidate(value,
    value?.version === 3 ? STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE : undefined);
  return ["Unknown offline registry profile"];
}

function readCarrier(file) {
  let descriptor;
  try {
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = fstatSync(descriptor);
    if (!before.isFile() || before.size < 1 || before.size > 2_000_000) throw new Error("Release manifest input refused");
    const bytes = Buffer.alloc(before.size); let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(descriptor, bytes, offset, bytes.length - offset, null);
      if (count < 1) throw new Error("Release manifest input refused");
      offset += count;
    }
    if (readSync(descriptor, Buffer.alloc(1), 0, 1, null) !== 0 || !isUtf8(bytes)) throw new Error("Release manifest input refused");
    const after = fstatSync(descriptor);
    if (["dev", "ino", "size", "mtimeMs", "ctimeMs"].some((key) => before[key] !== after[key])) throw new Error("Release manifest input refused");
    return decodeQualificationTargetJson(bytes, "carrier");
  } finally { if (descriptor !== undefined) closeSync(descriptor); }
}

export function contractManifestHash() {
  return `sha256:${createHash("sha256").update(readFileSync(new URL("../../contracts/api-integration/v1/manifest.json", import.meta.url))).digest("hex")}`;
}

export function matchesContractRevisionPins(candidate, approved) {
  if (candidate.phase2ContractRevisions !== undefined) {
    const recorded = candidate.phase2ContractRevisions;
    return validContractRevisions(recorded) && Object.keys(recorded).every(name => recorded[name] === approved[name]);
  }
  return candidate.sources?.course?.commit === approved.course &&
    candidate.sources?.community?.commit === approved.community && candidate.sources?.community?.commit === approved.enrollmentEvent;
}

// This additive identity never changes the frozen v1 contract hash semantics.
export function phase2ContractManifestBinding(sourceRoot = fileURLToPath(new URL("../..", import.meta.url)), { requireReleased = false } = {}) {
  const directory = join(sourceRoot, "contracts/api-integration/p2-candidate");
  const bytes = readFileSync(join(directory, "manifest.json")), manifest = JSON.parse(bytes);
  const digest = value => createHash("sha256").update(value).digest("hex");
  const demand = ok => { if (!ok) throw new Error("Phase 2 contract source binding required"); };
  demand(manifest.version === 1 && ["candidate", "released"].includes(manifest.status) && (!requireReleased || manifest.status === "released") &&
    JSON.stringify(Object.keys(manifest.artifacts ?? {}).sort()) === JSON.stringify(["community", "course", "enrollmentEvent"]));
  const revisions = {};
  for (const [name, repository, file, source] of [
    ["course", "lash-her-course-api", "course-api.json", "openapi/course-api.json"],
    ["community", "lash-her-community-api", "community-api.json", "openapi/community-api.json"],
    ["enrollmentEvent", "lash-her-community-api", "enrollment-event.schema.json", "contracts/course-enrollment/v1/enrollment-event.schema.json"],
  ]) {
    const artifact = manifest.artifacts?.[name];
    demand(artifact?.repository === repository && artifact.file === file && artifact.sourcePath === source &&
      /^[a-f0-9]{40}$/u.test(artifact.revision ?? "") && !/^0+$/u.test(artifact.revision) &&
      digest(readFileSync(join(directory, file))) === artifact.sha256);
    revisions[name] = artifact.revision;
  }
  demand(digest(readFileSync(join(directory, "boundary-contracts.json"))) === manifest.boundarySha256);
  if (manifest.status === "released" || manifest.readmeSha256 !== undefined) demand(digest(readFileSync(join(directory, "README.md"))) === manifest.readmeSha256);
  if (manifest.status === "released") {
    const review = assertCompatibilityReviewRecord(JSON.parse(readFileSync(join(directory, compatibilityReviewFile))));
    demand(review.candidate.manifestSha256 === digest(bytes));
  }
  return { contractPhase: "p2", phase2ContractManifestSha256: `sha256:${digest(bytes)}`, phase2ContractRevisions: revisions };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const profiled = args[0] === "--check-profiled-current";
    if (!(args.length === 1 || profiled && args.length === 2)) throw new Error("ARGUMENTS_REFUSED");
    // Source policy is selected and resolved before any caller carrier is opened.
    const expected = profiled ? STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE : undefined;
    if (expected !== undefined) resolveQualificationTargetProfile(expected);
    const manifest = readCarrier(args[profiled ? 1 : 0]);
    const failures = validatePlatformRelease(manifest, new Date(), expected);
    if (manifest.contractManifestSha256 !== contractManifestHash()) failures.push("Pinned contract manifest does not match source");
    if (manifest.contractPhase === "p2" && manifest.phase2ContractManifestSha256 !== phase2ContractManifestBinding().phase2ContractManifestSha256)
      failures.push("Pinned phase 2 contract manifest does not match source");
    // Only fixed diagnostics are printed; manifest inputs can contain private data.
    if (failures.length) { process.stderr.write(`${failures.join("\n")}\n`); process.exitCode = 1; }
    else process.stdout.write("Platform manifest structure passed; actual release receipt/provenance verification remains required\n");
  } catch {
    process.stderr.write("Platform manifest verification refused\n"); process.exitCode = 1;
  }
}
