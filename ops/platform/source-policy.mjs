import { createHash } from "node:crypto";

export const SOURCE_REPOSITORIES = Object.freeze({
  frontend: "princessdardan/lash-her-frontend",
  course: "princessdardan/lash-her-course-api",
  community: "princessdardan/lash-her-community-api",
});
export const SOURCE_REPOSITORY_IDS = Object.freeze({ frontend: "1114139712", course: "1296925924", community: "1332194577" });
export const SOURCE_OPERATOR_ID = "8996309";
export const SOURCE_WORKFLOW = ".github/workflows/platform-artifacts.yml";
export const SOURCE_CI_WORKFLOW = ".github/workflows/ci.yml";
export const PRIVATE_QUALIFICATION_WORKFLOW = ".github/workflows/private-release-qualification.yml";
export const PRIVATE_FRONTEND_WORKFLOW = ".github/workflows/frontend-release-images.yml";
export const PRIVATE_QUALIFICATION_APPROVAL = "private-operator-dispatch";
export const PRIVATE_AUTOMATIC_QUALIFICATION_APPROVAL = "private-automatic-ci-v1";

export function privateSourceTuple(revisions) {
  const repositories = Object.keys(SOURCE_REPOSITORIES);
  if (Object.keys(revisions ?? {}).length !== repositories.length ||
      !repositories.every(service => isRevision(revisions[service]))) throw new Error("Exact source tuple required");
  const bytes = JSON.stringify([1, ...repositories.map(service => revisions[service])]);
  return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

export const SOURCE_DISPATCH_TYPE = "source-ci-passed";
const signedApiJobs = Object.freeze(["quality", "postgres", "containers", "trusted-containers", "attest-private-platform-images"]);
export const SKIPPED_SIGNED_API_JOBS = Object.freeze(["private-registry-seed", "unprivileged-containers"]);
export const REQUIRED_SOURCE_JOBS = Object.freeze({
  frontend: ["frontend-operator-migrations", "gateway-and-platform", "application-scope", "quality-and-unit", "database",
    "audit", "build", "browser", "browser (chromium)", "browser (firefox)", "browser (webkit)"],
  course: signedApiJobs,
  community: signedApiJobs,
});
export const isRevision = (value) => typeof value === "string" && /^[0-9a-f]{40}$/u.test(value) && !/^0+$/u.test(value);

// GitHub's authenticated manual dispatch is the source-build approval.
// This policy does not claim independence from a compromised GitHub account.
export const SOURCE_APPROVAL_MODE = "single-operator-dispatch";
export const AUTOMATIC_SOURCE_APPROVAL_MODE = "trusted-main-ci";
export const isGithubId = (value) => typeof value === "string" && /^[1-9][0-9]{0,19}$/u.test(value);
export const isAutomaticSourceEvent = (event) => ["workflow_run", "repository_dispatch"].includes(event);

export function validContractRevisions(revisions) {
  return Object.keys(revisions ?? {}).length === 3 && isRevision(revisions.course) &&
    isRevision(revisions.community) && revisions.enrollmentEvent === revisions.community;
}

export function hasCandidateSourceApproval(candidate, { sourceProof = false } = {}) {
  const approval = candidate?.sourceApproval;
  if (approval?.mode === SOURCE_APPROVAL_MODE) return approval.operatorGithubUserId === SOURCE_OPERATOR_ID;
  if (approval?.mode !== AUTOMATIC_SOURCE_APPROVAL_MODE || Object.hasOwn(approval, "operatorGithubUserId") ||
      candidate.contractPhase !== "p2" || !validContractRevisions(candidate.phase2ContractRevisions) ||
      !isGithubId(approval.runId) || !Number.isSafeInteger(approval.runAttempt) || approval.runAttempt < 1 ||
      typeof approval.verifiedAt !== "string" || !Number.isFinite(Date.parse(approval.verifiedAt)) ||
      new Date(approval.verifiedAt).toISOString() !== approval.verifiedAt) return false;
  const workflow = candidate.buildWorkflow;
  if (!sourceProof && (workflow?.repository !== SOURCE_REPOSITORIES.frontend || workflow.ref !== "refs/heads/main" ||
      !isRevision(workflow.commit) || workflow.commit !== candidate.sources?.frontend?.commit ||
      workflow.runId !== approval.runId || workflow.attempt !== String(approval.runAttempt))) return false;
  const trigger = approval.trigger;
  if (!Object.hasOwn(SOURCE_REPOSITORIES, trigger?.source) || !isGithubId(trigger.actorGithubUserId) ||
      (trigger.source === "frontend" ? trigger.event !== "workflow_run" : trigger.event !== "repository_dispatch")) return false;
  const source = candidate.sources?.[trigger.source];
  return isRevision(trigger.commit) && trigger.commit === source?.commit &&
    isGithubId(trigger.ciRunId) && trigger.ciRunId === source?.ciRunId &&
    Number.isSafeInteger(trigger.ciAttempt) && trigger.ciAttempt > 0 && trigger.ciAttempt === source?.ciAttempt &&
    source?.ciEvent === "push";
}

// Source implementation does not approve Google allocation. Register a literal
// case only after the exact administrator, project, private custody paths and
// SDK closure have been selected and the concrete action separately approved.
// These cases never confer target registration or first-install authority.
export const P2Q_GOOGLE_PROJECT_CAPTURE_CASES = Object.freeze({});

export function assertSourceContext(context, { requirePhase2 = false, resolveRevisions = false } = {}) {
  const automatic = isAutomaticSourceEvent(context?.event);
  const hint = context?.hint;
  const approvedEvent = automatic
    ? context.contractRevisionPolicy === "reviewed-bytes" && isGithubId(context.actorId) &&
      Object.hasOwn(SOURCE_REPOSITORIES, hint?.source) && isRevision(hint.sha) &&
      (context.event === "workflow_run" ? hint.source === "frontend" && isGithubId(hint.runId) &&
        Number.isSafeInteger(hint.runAttempt) && hint.runAttempt > 0 :
        hint.source !== "frontend" && isGithubId(context.dispatchBotId) && context.actorId === context.dispatchBotId)
    : context?.event === "workflow_dispatch" && context.actorId === SOURCE_OPERATOR_ID;
  if (context?.repository !== SOURCE_REPOSITORIES.frontend || context.repositoryId !== SOURCE_REPOSITORY_IDS.frontend ||
      context.ownerId !== SOURCE_OPERATOR_ID || !approvedEvent ||
      context.branch !== "main" || context.workflowRef !== `refs/heads/${context.branch}` ||
      !isRevision(context.workflowSha) ||
      (!(automatic && resolveRevisions && context.revisions === undefined) &&
        (context.revisions?.frontend !== context.workflowSha ||
         !Object.keys(SOURCE_REPOSITORIES).every((name) => isRevision(context.revisions?.[name])))) ||
      !isGithubId(context.runId) || !isGithubId(context.runAttempt) ||
      !/^sha256:[0-9a-f]{64}$/u.test(context.contractManifestSha256 ?? "") || /^sha256:0+$/u.test(context.contractManifestSha256)) {
    throw new Error("Canonical operator-dispatched source context required");
  }
  if (requirePhase2 || context.contractPhase !== undefined || context.phase2ContractManifestSha256 !== undefined) {
    if (context.contractPhase !== "p2" || !/^sha256:[0-9a-f]{64}$/u.test(context.phase2ContractManifestSha256 ?? "") ||
      /^sha256:0+$/u.test(context.phase2ContractManifestSha256) || !validContractRevisions(context.phase2ContractRevisions) ||
      (context.contractRevisionPolicy !== "reviewed-bytes" &&
        (context.phase2ContractRevisions.course !== context.revisions.course ||
         context.phase2ContractRevisions.community !== context.revisions.community))) throw new Error("Exact phase 2 source contract pins required");
  }
}

// Staging and production share a source. The target is selected independently.
export function sourceBranchFor(name, coordinatorBranch) {
  if (!Object.hasOwn(SOURCE_REPOSITORIES, name) || coordinatorBranch !== "main") throw new Error("Source branch selection refused");
  return "main";
}
