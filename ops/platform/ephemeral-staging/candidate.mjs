import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { artifactCommand, assertAttestationRun, attestationArguments, readArtifactEvidence } from "../artifact-reuse.mjs";
import { githubSourceApi, inspectSourceRevisions } from "../release-inputs.mjs";
import { validateStagingReplacementCandidate } from "../release.mjs";
import { MAX_CANDIDATE_AGE, candidateArtifact, candidateEvent, candidateRun, hash, repositoryPath } from "./policy.mjs";
import { AUTOMATIC_SOURCE_APPROVAL_MODE, isAutomaticSourceEvent, SOURCE_APPROVAL_MODE, SOURCE_REPOSITORIES } from "../source-policy.mjs";

export async function recheckCandidate(api, event, commit, candidate, maxAge = MAX_CANDIDATE_AGE) {
  const workflow = candidateEvent(event, commit);
  const run = await api(`${repositoryPath}/actions/runs/${workflow.runId}`);
  candidateRun(run, commit, workflow);
  if (run.event !== event.workflow_run.event) throw new Error("Candidate trigger differs from the canonical run");
  const ended = Date.parse(run.updated_at);
  if (!Number.isFinite(ended) || ended > Date.now() || Date.now() - ended > maxAge) {
    throw new Error("Recent candidate run required");
  }
  if (!candidate) return workflow;
  if (isAutomaticSourceEvent(run.event) && String(run.actor?.id) !== candidate.sourceApproval.trigger.actorGithubUserId) {
    throw new Error("Candidate trigger actor differs from the canonical run");
  }
  const revisions = Object.fromEntries(Object.keys(SOURCE_REPOSITORIES).map(name => [name, candidate.sources[name].commit]));
  const current = await inspectSourceRevisions({ branch: "main", revisions, api, automatic: isAutomaticSourceEvent(run.event) });
  for (const [name, source] of Object.entries(current)) {
    for (const field of ["repositoryId", "commit", "ciRunId", "ciAttempt", "ciEvent", "ciWorkflowSha256"]) {
      if (source[field] !== candidate.sources[name][field]) throw new Error("Signed candidate CI identity is no longer current");
    }
  }
  await Promise.all(Object.entries(SOURCE_REPOSITORIES).map(async ([name, repo]) => {
    const head = await api(`/repos/${repo}/branches/main`);
    if (head.name !== "main" || head.commit?.sha !== revisions[name]) throw new Error("Candidate source moved during verification");
  }));
  return workflow;
}

export async function selectCandidate({ api, event, commit, directory, download, execute = artifactCommand, maxAge = MAX_CANDIDATE_AGE }) {
  const workflow = await recheckCandidate(api, event, commit, undefined, maxAge);
  const name = `platform-candidate-${workflow.runId}-${workflow.attempt}`;
  const listing = await api(`${repositoryPath}/actions/runs/${workflow.runId}/artifacts?name=${name}&per_page=2`);
  const artifactId = candidateArtifact(listing, workflow);
  if (!artifactId) return null;
  await download(artifactId, directory);
  const file = join(directory, "release.candidate.json"), bundle = join(directory, "manifest-bundle.json");
  const bytes = readArtifactEvidence(file);
  readArtifactEvidence(bundle);
  assertAttestationRun(await execute("gh", [...attestationArguments(file, workflow), "--bundle", bundle]), workflow);
  const candidate = JSON.parse(bytes);
  const sourceEvent = event.workflow_run.event;
  const sourceMode = isAutomaticSourceEvent(sourceEvent) ? AUTOMATIC_SOURCE_APPROVAL_MODE : SOURCE_APPROVAL_MODE;
  if (validateStagingReplacementCandidate(candidate).length || candidate.imageEvidenceVersion !== 1 ||
    candidate.sourceApproval?.mode !== sourceMode ||
    (sourceMode === AUTOMATIC_SOURCE_APPROVAL_MODE && candidate.sourceApproval.trigger?.event !== sourceEvent) ||
    candidate.environment !== "staging" || candidate.releaseId !== `p1-${workflow.runId}-${workflow.attempt}` ||
    Object.entries(workflow).some(([key, value]) => candidate.buildWorkflow[key] !== value)) {
    throw new Error("Exact qualified staging candidate required");
  }
  await recheckCandidate(api, event, commit, candidate, maxAge);
  return { candidate, candidateSha256: hash(bytes), workflow };
}

export function stagingInputs(env) {
  if (env.GITHUB_EVENT_NAME !== "workflow_run" || env.GITHUB_REF !== "refs/heads/main" ||
    env.EPHEMERAL_STAGING_ENABLED !== "true" || env.GITHUB_REPOSITORY !== repositoryPath.slice(7)) {
    throw new Error("Ephemeral staging workflow is disabled or the context is invalid");
  }
  return { api: githubSourceApi(env.SOURCE_READ_TOKEN), event: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")),
    commit: env.GITHUB_SHA };
}

export function downloadCandidate(artifactId, directory) {
  const archive = join(directory, "candidate.zip");
  writeFileSync(archive, execFileSync("gh", ["api", `${repositoryPath}/actions/artifacts/${artifactId}/zip`],
    { maxBuffer: 32 * 1024 * 1024, timeout: 90_000, stdio: ["ignore", "pipe", "ignore"] }), { mode: 0o600 });
  const extract = args => execFileSync("unzip", args, { maxBuffer: 2_000_000, timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] });
  const entries = extract(["-Z1", archive]).toString().split("\n");
  for (const name of ["release.candidate.json", "manifest-bundle.json"]) {
    if (entries.filter(entry => entry === name).length !== 1) throw new Error("Candidate archive contents refused");
    writeFileSync(join(directory, name), extract(["-p", archive, name]), { mode: 0o600 });
  }
}
