import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { verifyPublishedPhase2Contracts } from "../../scripts/api-contract-compatibility-review.mjs";
import { contractManifestHash, phase2ContractManifestBinding } from "./release.mjs";
import { SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS, SOURCE_OPERATOR_ID, SOURCE_WORKFLOW, SOURCE_CI_WORKFLOW, SOURCE_DISPATCH_TYPE,
  REQUIRED_SOURCE_JOBS, SKIPPED_SIGNED_API_JOBS, SOURCE_APPROVAL_MODE, AUTOMATIC_SOURCE_APPROVAL_MODE, assertSourceContext,
  isAutomaticSourceEvent, isGithubId, isRevision, sourceBranchFor } from "./source-policy.mjs";
import { createHash } from "node:crypto";
const sourceHash = (value) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
export { SOURCE_REPOSITORIES } from "./source-policy.mjs";

export function githubSourceApi(token, fetch = globalThis.fetch) {
  return async (path) => {
    try {
      if (!token || !path.startsWith("/repos/princessdardan/")) throw new Error();
      return await readBoundedJson(await fetch(`https://api.github.com${path}`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2026-03-10" },
        signal: AbortSignal.timeout(10_000), redirect: "error",
      }));
    } catch { throw new Error("Source CI verification unavailable"); }
  };
}

function isSourceRepository(value, name) {
  return value?.full_name === SOURCE_REPOSITORIES[name] && String(value.id) === SOURCE_REPOSITORY_IDS[name];
}

export async function verifyCoordinatorRun(api, context) {
  assertSourceContext(context, { requirePhase2: true, resolveRevisions: true });
  const run = await api(`/repos/${SOURCE_REPOSITORIES.frontend}/actions/runs/${context.runId}`);

  if (String(run.id) !== context.runId || String(run.run_attempt) !== context.runAttempt || run.path !== SOURCE_WORKFLOW ||
      run.event !== context.event || run.head_sha !== context.workflowSha || run.head_branch !== context.branch ||
      String(run.actor?.id) !== context.actorId || ![context.actorId, SOURCE_OPERATOR_ID].includes(String(run.triggering_actor?.id)) ||
      !isSourceRepository(run.repository, "frontend") || !isSourceRepository(run.head_repository, "frontend") ||
      run.status !== "in_progress" || run.conclusion !== null) throw new Error("Current trusted coordinator run required");
  const head = await api(`/repos/${SOURCE_REPOSITORIES.frontend}/branches/${context.branch}`);
  if (head.name !== context.branch || head.commit?.sha !== context.workflowSha) throw new Error("Current coordinator head required");
}

function isCanonicalApiPush(run) {
  return run.name === "CI" && run.event === "push" && run.run_attempt === 1 &&
    String(run.actor?.id) === SOURCE_OPERATOR_ID && String(run.triggering_actor?.id) === SOURCE_OPERATOR_ID;
}

function qualifiedJobs(name, run, jobs) {
  const required = REQUIRED_SOURCE_JOBS[name];
  // The frontend retains its existing successful job checks. Its coordinator
  // may be automatic or manually dispatched, independently of the API CI mode.
  if (name === "frontend") {
    return required.every(jobName => jobs.filter(job => job?.name === jobName).length === 1) &&
      jobs.every(job => job?.status === "completed" && job.conclusion === "success");
  }
  const expected = new Map([
    ...required.map(jobName => [jobName, "success"]),
    ...SKIPPED_SIGNED_API_JOBS.map(jobName => [jobName, "skipped"]),
  ]);
  return jobs.length === expected.size && new Set(jobs.map(job => job?.name)).size === expected.size &&
    jobs.every(job => expected.has(job?.name) && job.conclusion === expected.get(job.name) &&
      job.status === "completed" && job.run_id === run.id && job.run_attempt === run.run_attempt &&
      job.workflow_name === run.name && job.head_sha === run.head_sha && job.head_branch === run.head_branch);
}

// Exact revisions and current successful CI are required even when native
// branch protections are unavailable. Record protection without requiring it.
export async function inspectSourceRevisions({ branch, revisions, api, automatic = false, frontendOnly = false, verifyCurrent }) {
  const repositories = frontendOnly ? [["frontend", SOURCE_REPOSITORIES.frontend]] : Object.entries(SOURCE_REPOSITORIES);
  if (branch !== "main" || !repositories.every(([name]) => isRevision(revisions?.[name]))) throw new Error("Exact source revisions required");
  const sources = {};
  for (const [name, repository] of repositories) {
    const sha = revisions[name], sourceBranch = sourceBranchFor(name, branch);
    const metadata = await api(`/repos/${repository}`);
    if (metadata.full_name !== repository || String(metadata.id) !== SOURCE_REPOSITORY_IDS[name] || String(metadata.owner?.id) !== SOURCE_OPERATOR_ID ||
        metadata.private !== (name !== "frontend")) throw new Error("Pinned source repository identity required");
    const headPath = `/repos/${repository}/branches/${sourceBranch}`;
    const readCurrent = async () => {
      const head = await api(headPath);
      if (head.name !== sourceBranch || typeof head.protected !== "boolean") throw new Error(`${name} source head mismatch`);
      if (head.commit?.sha !== sha) {
        if (!verifyCurrent) throw new Error(`${name} source head mismatch`);
        await verifyCurrent(api, name, sha, head);
      }
      return head;
    };
    const head = await readCurrent();
    const runs = await api(`/repos/${repository}/actions/workflows/ci.yml/runs?branch=${sourceBranch}&head_sha=${sha}&per_page=100`);
    if (!Array.isArray(runs.workflow_runs) || runs.total_count < 1 || runs.total_count > 100 || runs.total_count !== runs.workflow_runs.length) throw new Error(`${name} CI history incomplete`);
    const run = [...runs.workflow_runs].sort((a, b) => b.run_number - a.run_number || b.run_attempt - a.run_attempt)[0];
    if (!Number.isSafeInteger(run?.id) || run.id < 1 || !Number.isSafeInteger(run.run_number) || run.run_number < 1 ||
        !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1 || run.path !== SOURCE_CI_WORKFLOW || run.head_sha !== sha || run.head_branch !== sourceBranch ||
        !isSourceRepository(run.repository, name) || !isSourceRepository(run.head_repository, name) ||
        (name === "frontend" ? !["push", "workflow_dispatch"].includes(run.event) : !isCanonicalApiPush(run)) ||
        run.status !== "completed" || run.conclusion !== "success") throw new Error(`${name} current CI run must pass`);
    const jobs = await api(`/repos/${repository}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
    if (!Array.isArray(jobs.jobs) || jobs.total_count !== jobs.jobs.length || jobs.total_count > 100 ||
        !qualifiedJobs(name, run, jobs.jobs)) throw new Error(`${name} required jobs must all pass`);
    const workflow = await api(`/repos/${repository}/contents/.github/workflows/ci.yml?ref=${sha}`);
    if (workflow.type !== "file" || workflow.encoding !== "base64" || !Number.isSafeInteger(workflow.size) || workflow.size < 1 || workflow.size > 262_144 || typeof workflow.content !== "string") throw new Error("Pinned CI workflow required");
    const encoded = workflow.content.replace(/\n/gu, ""), bytes = Buffer.from(encoded, "base64");
    if (bytes.length !== workflow.size || bytes.toString("base64") !== encoded) throw new Error("Pinned CI workflow required");
    const finalHead = await readCurrent();
    if (finalHead.protected !== head.protected) throw new Error(`${name} source moved during verification`);
    sources[name] = { repository: `https://github.com/${repository}.git`, repositoryId: SOURCE_REPOSITORY_IDS[name], commit: sha,
      requiredChecks: "passed", branch: sourceBranch, branchProtected: head.protected,
      sourceProtection: head.protected ? "native-branch-protection" : automatic ? "trusted-main-and-ci" : "operator-dispatch-and-ci",
      ciRunId: String(run.id), ciAttempt: run.run_attempt, ciWorkflowSha256: sourceHash(bytes),
      ...(automatic ? { ciEvent: run.event } : {}),
      ciUrl: `https://github.com/${repository}/actions/runs/${run.id}` };
  }
  return sources;
}

async function currentRevisions(api) {
  const entries = await Promise.all(Object.entries(SOURCE_REPOSITORIES).map(async ([name, repository]) => {
    const head = await api(`/repos/${repository}/branches/main`);
    if (head.name !== "main" || !isRevision(head.commit?.sha)) throw new Error("Current source heads required");
    return [name, head.commit.sha];
  }));
  return Object.fromEntries(entries);
}

export async function verifyReleaseInputs({ context, token, fetch = globalThis.fetch, now = new Date() }) {
  // These checks use GitHub's authenticated API and ordinary workflow context.
  // They are not independent cryptographic approval of repository-controlled code.
  const automatic = isAutomaticSourceEvent(context?.event);
  assertSourceContext(context, { requirePhase2: true, resolveRevisions: true });
  const api = githubSourceApi(token, fetch);
  await verifyCoordinatorRun(api, context);
  const revisions = context.revisions ?? await currentRevisions(api);
  assertSourceContext({ ...context, revisions }, { requirePhase2: true });
  const sources = await inspectSourceRevisions({ branch: context.branch, revisions, api, automatic });
  let trigger;
  if (automatic) {
    const hint = context.hint, source = sources[hint.source];
    if (hint.sha !== source.commit || source.ciEvent !== "push" ||
        (context.event === "workflow_run" && (hint.runId !== source.ciRunId || hint.runAttempt !== source.ciAttempt))) {
      throw new Error("Current successful main push notification required");
    }
    trigger = { event: context.event, source: hint.source, commit: source.commit, ciRunId: source.ciRunId,
      ciAttempt: source.ciAttempt, actorGithubUserId: context.actorId };
  }
  // Re-read every ref after checking all repositories. This catches a change
  // to the first repository while the remaining CI receipts are verified.
  const latest = await currentRevisions(api);
  if (Object.keys(sources).some(name => latest[name] !== revisions[name])) throw new Error("Source tuple changed during verification");
  const checkedAt = now.toISOString();
  const reviewedBytes = automatic || context.phase2ContractRevisions.course !== revisions.course ||
    context.phase2ContractRevisions.community !== revisions.community;
  return { version: reviewedBytes ? 5 : 4, checkedAt, workflowSha: context.workflowSha, workflowRef: context.workflowRef,
    contractManifestSha256: context.contractManifestSha256, contractPhase: "p2", phase2ContractManifestSha256: context.phase2ContractManifestSha256, sources,
    ...(reviewedBytes ? { phase2ContractRevisions: context.phase2ContractRevisions } : {}),
    sourceApproval: { ...(automatic ? { mode: AUTOMATIC_SOURCE_APPROVAL_MODE, trigger } :
      { mode: SOURCE_APPROVAL_MODE, operatorGithubUserId: SOURCE_OPERATOR_ID }),
      runId: context.runId, runAttempt: Number(context.runAttempt), verifiedAt: checkedAt } };
}

export function sourceHint(eventName, payload, dispatchBotId) {
  if (!isSourceRepository(payload?.repository, "frontend")) throw new Error("Canonical notification repository required");
  if (eventName === "workflow_run") {
    const run = payload.workflow_run;
    if (payload.action !== "completed" || run?.event !== "push" || run.head_branch !== "main" ||
        run.status !== "completed" || run.conclusion !== "success" || run.path !== SOURCE_CI_WORKFLOW ||
        !isSourceRepository(run.head_repository, "frontend") || !isSourceRepository(run.repository, "frontend") ||
        !isRevision(run.head_sha) || !isGithubId(String(run.id)) ||
        !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) throw new Error("Trusted frontend CI notification required");
    return { source: "frontend", sha: run.head_sha, runId: String(run.id), runAttempt: run.run_attempt };
  }
  const input = payload.client_payload;
  const source = ["course", "community"].find(name => input?.repository === SOURCE_REPOSITORIES[name]);
  if (eventName !== "repository_dispatch" || payload.action !== SOURCE_DISPATCH_TYPE || !source || !isRevision(input.sha) ||
      Object.keys(input).length !== 2 || !isGithubId(dispatchBotId) || payload.sender?.type !== "Bot" ||
      String(payload.sender?.id) !== dispatchBotId) throw new Error("Trusted API notification required");
  return { source, sha: input.sha };
}

export function candidateTupleArtifact(proof) {
  const tuple = [...Object.keys(SOURCE_REPOSITORIES).map(name => proof.sources[name].commit), proof.phase2ContractManifestSha256];
  return `platform-qualified-${sourceHash(JSON.stringify(tuple)).slice(7)}`;
}

export async function hasQualifiedTuple(proof, api) {
  const name = candidateTupleArtifact(proof), repositoryPath = `/repos/${SOURCE_REPOSITORIES.frontend}`;
  const list = await api(`${repositoryPath}/actions/artifacts?name=${name}&per_page=100`);
  if (!Array.isArray(list.artifacts) || list.total_count !== list.artifacts.length) throw new Error("Candidate history incomplete");
  for (const artifact of list.artifacts) {
    const producer = artifact.workflow_run;
    if (artifact.name !== name || artifact.expired !== false || !isGithubId(String(producer?.id)) ||
        String(producer.id) === proof.sourceApproval.runId || producer.head_branch !== "main" ||
        producer.head_sha !== proof.workflowSha || String(producer.repository_id) !== SOURCE_REPOSITORY_IDS.frontend ||
        String(producer.head_repository_id) !== SOURCE_REPOSITORY_IDS.frontend) continue;
    const run = await api(`${repositoryPath}/actions/runs/${producer.id}`);
    if (String(run.id) !== String(producer.id) || run.path !== SOURCE_WORKFLOW ||
        !isSourceRepository(run.repository, "frontend") || !isSourceRepository(run.head_repository, "frontend") ||
        run.head_branch !== "main" || run.head_sha !== proof.workflowSha ||
        (run.event === "workflow_dispatch" ? String(run.actor?.id) !== SOURCE_OPERATOR_ID : !isAutomaticSourceEvent(run.event))) continue;
    if (run.status === "completed" && run.conclusion === "success") return true;
  }
  return false;
}

export async function readBoundedJson(response, maximum = 2 * 1024 * 1024) {
  if (!response.ok || !response.body) throw new Error("Bounded JSON response required");
  const reader = response.body.getReader(); let length = 0; const chunks = [];
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      length += value.length;
      if (length > maximum) throw new Error("JSON response too large");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function sourceContextFromEnvironment(environment = process.env, sourceRoot = undefined, { historicalPhase1 = false } = {}) {
  const automatic = isAutomaticSourceEvent(environment.GITHUB_EVENT_NAME);
  let hint;
  if (automatic) {
    if (environment.RELEASE_AUTO_ENABLED !== "true" || historicalPhase1) throw new Error("Automatic candidates are disabled");
    hint = sourceHint(environment.GITHUB_EVENT_NAME, JSON.parse(readFileSync(environment.GITHUB_EVENT_PATH, "utf8")),
      environment.RELEASE_DISPATCH_BOT_USER_ID);
  }
  const revisions = { frontend: environment.FRONTEND_REVISION, course: environment.COURSE_REVISION, community: environment.COMMUNITY_REVISION };
  if (!historicalPhase1) verifyPublishedPhase2Contracts(sourceRoot ?? fileURLToPath(new URL("../..", import.meta.url)), environment.GITHUB_SHA);
  return { repository: environment.GITHUB_REPOSITORY, repositoryId: environment.GITHUB_REPOSITORY_ID,
    ownerId: environment.GITHUB_REPOSITORY_OWNER_ID, actorId: environment.GITHUB_ACTOR_ID, event: environment.GITHUB_EVENT_NAME,
    branch: environment.SOURCE_BRANCH, workflowRef: environment.GITHUB_REF, workflowSha: environment.GITHUB_SHA,
    runId: environment.GITHUB_RUN_ID, runAttempt: environment.GITHUB_RUN_ATTEMPT,
    revisions: automatic && Object.values(revisions).every(value => !value) ? undefined : revisions,
    ...(automatic ? { hint, dispatchBotId: environment.RELEASE_DISPATCH_BOT_USER_ID } : {}),
    ...(!historicalPhase1 && environment.RELEASE_REVIEWED_CONTRACT_BYTES === "true" ? { contractRevisionPolicy: "reviewed-bytes" } : {}),
    contractManifestSha256: contractManifestHash(), ...(historicalPhase1 ? {} : phase2ContractManifestBinding(sourceRoot, { requireReleased: true })) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3 || process.argv[2].startsWith("--")) throw new Error("Usage");
    const context = sourceContextFromEnvironment();
    const token = process.env.SOURCE_READ_TOKEN;
    const proof = await verifyReleaseInputs({ context, token });
    if (process.env.RELEASE_INITIAL_CHECK === "true") {
      const artifact = candidateTupleArtifact(proof);
      const duplicate = isAutomaticSourceEvent(context.event) && await hasQualifiedTuple(proof, githubSourceApi(token));
      const pins = Object.keys(SOURCE_REPOSITORIES).map(name => `${name}_revision=${proof.sources[name].commit}`);
      appendFileSync(process.env.GITHUB_OUTPUT, [`build=${!duplicate}`, `tuple_artifact=${artifact}`, ...pins, ""].join("\n"));
      if (duplicate) {
        console.log("This source tuple already has a qualified candidate");
        process.exit(0);
      }
    }
    writeFileSync(process.argv[2], JSON.stringify(proof, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    console.log(isAutomaticSourceEvent(context.event) ? "Trusted coordinator, exact source revisions and current CI verified" :
      "Operator dispatch, exact source revisions and current CI verified");
  } catch { process.stderr.write("Source verification refused\n"); process.exitCode = 1; }
}
