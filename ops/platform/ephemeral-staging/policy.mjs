import { createHash, randomBytes } from "node:crypto";
import { VERCEL_PROJECT_BINDINGS } from "../../../src/lib/env/application-environment.mjs";
import { isAutomaticSourceEvent, isGithubId, isRevision, SOURCE_OPERATOR_ID, SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS, SOURCE_WORKFLOW } from "../source-policy.mjs";

export const repository = SOURCE_REPOSITORIES.frontend;
export const repositoryPath = `/repos/${repository}`;
export const ownerTag = "LashHerEphemeralStagingV1";
export const MAX_CANDIDATE_AGE = 3 * 3600_000;
export const RELEASE_LIFETIME = 2 * 3600_000;
export const isLaunchNonce = value => /^[0-9a-f]{32}$/u.test(value ?? "");
export const resourceTypes = Object.freeze({
  Network: "AWS::EC2::VPC", Internet: "AWS::EC2::InternetGateway", Attachment: "AWS::EC2::VPCGatewayAttachment",
  Subnet: "AWS::EC2::Subnet", Routes: "AWS::EC2::RouteTable", InternetRoute: "AWS::EC2::Route",
  Routing: "AWS::EC2::SubnetRouteTableAssociation", Firewall: "AWS::EC2::SecurityGroup", Host: "AWS::EC2::Instance",
  Address: "AWS::EC2::EIP", AddressBinding: "AWS::EC2::EIPAssociation",
});
export const hash = bytes => createHash("sha256").update(bytes).digest("hex");
export const isDigest = value => /^[0-9a-f]{64}$/u.test(value ?? "");
export const isReleaseId = value => /^p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}$/u.test(value ?? "");
const isSlug = value => typeof value === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value) && value.length <= 63;
const isRepository = value => value?.full_name === repository && String(value.id) === SOURCE_REPOSITORY_IDS.frontend;
const isPositiveInteger = value => Number.isSafeInteger(value) && value > 0;
const demand = (condition, message) => { if (!condition) throw new Error(message); };

export function candidateRun(run, commit, expected) {
  const authorized = isAutomaticSourceEvent(run?.event) || (run?.event === "workflow_dispatch" &&
    String(run.actor?.id) === SOURCE_OPERATOR_ID &&
    ((!expected && !run.triggering_actor) || String(run.triggering_actor?.id) === SOURCE_OPERATOR_ID));
  demand(isPositiveInteger(run?.id) && isPositiveInteger(run.run_attempt) && isRevision(commit) &&
    run.head_sha === commit && run.head_branch === "main" && run.path === SOURCE_WORKFLOW &&
    isRepository(run.repository) && isRepository(run.head_repository) && authorized &&
    run.status === "completed" && run.conclusion === "success" &&
    (!expected || (String(run.id) === expected.runId && String(run.run_attempt) === expected.attempt)),
  "Current successful trusted candidate run required");
  return { repository, commit, ref: "refs/heads/main", runId: String(run.id), attempt: String(run.run_attempt) };
}

export function candidateArtifact(listing, workflow) {
  const name = `platform-candidate-${workflow.runId}-${workflow.attempt}`;
  demand(Array.isArray(listing?.artifacts) && listing.total_count === listing.artifacts.length &&
    listing.artifacts.length <= 1, "Candidate artifact listing is ambiguous");
  if (!listing.artifacts.length) return null;
  const [artifact] = listing.artifacts, producer = artifact.workflow_run;
  demand(artifact.name === name && artifact.expired === false && isPositiveInteger(artifact.id) &&
    isPositiveInteger(artifact.size_in_bytes) && artifact.size_in_bytes <= 32 * 1024 * 1024 &&
    String(producer?.id) === workflow.runId && producer.head_sha === workflow.commit && producer.head_branch === "main" &&
    String(producer.repository_id) === SOURCE_REPOSITORY_IDS.frontend && String(producer.head_repository_id) === SOURCE_REPOSITORY_IDS.frontend,
  "Exact run-bound candidate artifact required");
  return artifact.id;
}

export function candidateEvent(event, commit) {
  demand(event?.action === "completed" && isRepository(event.repository), "Canonical candidate notification required");
  return candidateRun(event.workflow_run, commit);
}

const dedicatedProjectId = "prj_g0158c5rJJcTIkzxLefwE4oXBp6z";

export function approvedVercelTarget(value) {
  const existing = value?.vercelTarget === "reviewed-staging" && value.vercelTeamId === VERCEL_PROJECT_BINDINGS.teamId &&
    value.vercelProjectId === VERCEL_PROJECT_BINDINGS.stagingProjectId;
  if (existing) return true;
  if (value?.vercelTarget !== "dedicated-synthetic") return false;
  if (value.vercelTeamId === VERCEL_PROJECT_BINDINGS.teamId) {
    return value.vercelTeamSlug === "dardan-demiris-projects" &&
      value.vercelProjectId === dedicatedProjectId &&
      value.vercelProjectSlug === "lash-her-ephemeral-synthetic";
  }
  return /^team_[A-Za-z0-9]+$/u.test(value.vercelTeamId ?? "") &&
    /^prj_[A-Za-z0-9]+$/u.test(value.vercelProjectId ?? "") &&
    ![VERCEL_PROJECT_BINDINGS.stagingProjectId, VERCEL_PROJECT_BINDINGS.productionProjectId,
      dedicatedProjectId].includes(value.vercelProjectId) &&
    /^lash-her-ephemeral-[a-z0-9-]+$/u.test(value.vercelProjectSlug ?? "");
}

export function readSettings(raw) {
  const value = JSON.parse(raw);
  demand(value?.version === 1 && value.mode === "synthetic-only" && /^[0-9]{12}$/u.test(value.account ?? "") &&
    /^(?:us|ca|eu|ap|sa|me|af|il|mx)-(?:[a-z]+-)+[1-9][0-9]*$/u.test(value.region ?? "") &&
    /^ami-[0-9a-f]{17}$/u.test(value.ami ?? "") &&
    isDigest(value.ssmDocumentHash) &&
    /^lash-her-ephemeral-stage-[a-z0-9-]{6,34}$/u.test(value.bucket ?? "") &&
    /^team_[A-Za-z0-9]+$/u.test(value.vercelTeamId ?? "") &&
    /^prj_[A-Za-z0-9]+$/u.test(value.vercelProjectId ?? "") &&
    approvedVercelTarget(value) &&
    /^[a-z]{3}[1-9][0-9]?$/u.test(value.vercelFunctionRegion ?? "") &&
    isSlug(value.vercelTeamSlug) && isSlug(value.vercelProjectSlug),
  "Scoped ephemeral staging settings and an approved Vercel staging identity required");
  return value;
}

function validLaunchIdentity(releaseId, nonce) {
  return typeof releaseId === "string" && isReleaseId(releaseId) &&
    typeof nonce === "string" && isLaunchNonce(nonce) && nonce !== "0".repeat(32);
}

export function stackName(releaseId, nonce) {
  demand(validLaunchIdentity(releaseId, nonce), "Invalid ephemeral release or launch identity");
  return `lash-her-ephemeral-${releaseId}-${nonce}`;
}

export function matchesStackId(id, settings, plan) {
  if (!validLaunchIdentity(plan.releaseId, plan.launchNonce)) return false;
  const name = stackName(plan.releaseId, plan.launchNonce);
  const prefix = `arn:aws:cloudformation:${settings.region}:${settings.account}:stack/${name}/`;
  return typeof id === "string" && id.startsWith(prefix) &&
    /^(?!00000000-0000-0000-0000-000000000000$)[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(id.slice(prefix.length));
}

export function stackTags({ releaseId, candidateSha256, templateSha256, expiresAt, launchNonce }) {
  return { ManagedBy: ownerTag, Environment: "ephemeral-staging", ReleaseId: releaseId,
    CandidateSha256: candidateSha256, TemplateSha256: templateSha256, ExpiresAt: expiresAt, LaunchNonce: launchNonce };
}

export function creationPlan(workflow, candidateSha256, templateSha256, now = new Date()) {
  const releaseId = `p1-${workflow.runId}-${workflow.attempt}`;
  demand(isGithubId(workflow.runId) && isGithubId(workflow.attempt) && isDigest(candidateSha256) && isDigest(templateSha256),
    "Verified candidate and reviewed template digests required");
  return { releaseId, candidateSha256, templateSha256, launchNonce: randomBytes(16).toString("hex"),
    expiresAt: new Date(now.getTime() + RELEASE_LIFETIME).toISOString() };
}

export function assertOwnedStack(stack, settings, plan, now = new Date(), { completedPrivateArn } = {}) {
  // CloudFormation may omit this field after deletion. Only a persisted,
  // independently bound terminal ARN can use the historical representation.
  const omittedAfterDelete = typeof completedPrivateArn === "string" && stack?.StackId === completedPrivateArn &&
    stack.StackStatus === "DELETE_COMPLETE" && !Object.hasOwn(stack, "EnableTerminationProtection");
  const expected = stackTags(plan), name = stackName(plan.releaseId, plan.launchNonce);
  demand(isDigest(plan.candidateSha256) && isDigest(plan.templateSha256) &&
    matchesStackId(stack?.StackId, settings, plan) &&
    stack.StackName === name && stack.RoleARN === `arn:aws:iam::${settings.account}:role/lash-her-ephemeral-stack` &&
    (stack.EnableTerminationProtection === false || omittedAfterDelete) && Array.isArray(stack.Tags) && stack.Tags.length === Object.keys(expected).length &&
    Object.entries(expected).every(([Key, Value]) => stack.Tags.filter(tag => tag.Key === Key && tag.Value === Value).length === 1),
  "Exact ephemeral stack ownership required");
  const created = Date.parse(stack.CreationTime), expires = Date.parse(plan.expiresAt);
  demand(Number.isFinite(created) && created <= now.getTime() && Number.isFinite(expires) &&
    new Date(expires).toISOString() === plan.expiresAt && expires - created >= RELEASE_LIFETIME - 10 * 60_000 && expires - created <= RELEASE_LIFETIME,
  "Ephemeral stack lifetime is outside the creation window");
  return stack.StackId;
}

export function assertOwnedResources(resources, expected = resourceTypes) {
  demand(Array.isArray(resources) && resources.length > 0 && resources.length <= Object.keys(expected).length &&
    new Set(resources.map(resource => resource.LogicalResourceId)).size === resources.length &&
    resources.every(resource => Object.hasOwn(expected, resource.LogicalResourceId) &&
      expected[resource.LogicalResourceId] === resource.ResourceType), "Ephemeral stack resource inventory refused");
}
