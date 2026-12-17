import { execFile } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { ARTIFACT_COMPONENTS, ARTIFACT_PLATFORM, artifactBuildInputs, artifactHash,
  artifactRepository, isArtifactDigest } from "./artifact-build-inputs.mjs";
import { validateStagingReplacementCandidate } from "./release.mjs";
import { isAutomaticSourceEvent, isGithubId, isRevision, SOURCE_OPERATOR_ID,
  SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS, SOURCE_WORKFLOW } from "./source-policy.mjs";

const repository = SOURCE_REPOSITORIES.frontend;
const repositoryPath = `/repos/${repository}`;
const exec = promisify(execFile);

export async function artifactCommand(program, args) {
  const { stdout } = await exec(program, args, { encoding: "utf8", timeout: 120_000, maxBuffer: 32_000_000 });
  return stdout;
}

export function readArtifactEvidence(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size < 1 || stat.size > 2_000_000) throw new Error("Bounded image evidence required");
  return readFileSync(file);
}

export async function twoAtATime(items, work) {
  const results = [];
  for (let offset = 0; offset < items.length; offset += 2) {
    results.push(...await Promise.all(items.slice(offset, offset + 2).map(work)));
  }
  return results;
}

export function validArtifactWorkflow(workflow) {
  return workflow?.repository === repository && workflow.ref === "refs/heads/main" && isRevision(workflow.commit) &&
    isGithubId(workflow.runId) && isGithubId(workflow.attempt);
}

export function attestationArguments(subject, workflow) {
  if (!validArtifactWorkflow(workflow)) throw new Error("Canonical artifact workflow required");
  return ["attestation", "verify", subject, "--repo", repository, "--signer-workflow", `${repository}/${SOURCE_WORKFLOW}`,
    "--signer-digest", workflow.commit, "--source-digest", workflow.commit, "--source-ref", workflow.ref,
    "--deny-self-hosted-runners", "--format", "json"];
}

export function assertAttestationRun(output, workflow) {
  const run = `https://github.com/${repository}/actions/runs/${workflow.runId}/attempts/${workflow.attempt}`;
  const entries = JSON.parse(output);
  if (!Array.isArray(entries) || !entries.some(({ verificationResult }) =>
    verificationResult?.signature?.certificate?.runInvocationURI === run &&
    verificationResult.statement?.predicate?.runDetails?.metadata?.invocationId === run)) {
    throw new Error("Exact artifact workflow run and attempt required");
  }
}

function canonicalRun(run, proof) {
  const canonical = identity => identity?.full_name === repository && String(identity.id) === SOURCE_REPOSITORY_IDS.frontend;
  return isGithubId(String(run?.id)) && String(run.id) !== proof.sourceApproval.runId &&
    Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0 && run.path === SOURCE_WORKFLOW &&
    run.head_branch === "main" && isRevision(run.head_sha) && canonical(run.repository) && canonical(run.head_repository) &&
    run.status === "completed" && run.conclusion === "success" &&
    (isAutomaticSourceEvent(run.event) || (run.event === "workflow_dispatch" && String(run.actor?.id) === SOURCE_OPERATOR_ID));
}

export function catalogName(workflow) {
  if (!validArtifactWorkflow(workflow)) throw new Error("Canonical catalog producer required");
  return `platform-reuse-${workflow.runId}-${workflow.attempt}`;
}

export function readReuseCatalog(directory, workflow, proof) {
  if (!validArtifactWorkflow(workflow) || workflow.runId === proof.sourceApproval.runId) throw new Error("Canonical reuse catalog workflow required");
  const bundle = join(directory, "manifest-bundle.json");
  readArtifactEvidence(bundle);
  const file = join(directory, "release.candidate.json"), bytes = readArtifactEvidence(file);
  const candidate = JSON.parse(bytes);
  if (candidate.imageEvidenceVersion !== 1 || candidate.contractPhase !== proof.contractPhase ||
      candidate.releaseId !== `p1-${workflow.runId}-${workflow.attempt}` ||
      candidate.contractManifestSha256 !== proof.contractManifestSha256 ||
      candidate.phase2ContractManifestSha256 !== proof.phase2ContractManifestSha256 ||
      candidate.buildWorkflow?.repository !== workflow.repository || candidate.buildWorkflow.commit !== workflow.commit ||
      candidate.buildWorkflow.ref !== workflow.ref || candidate.buildWorkflow.runId !== workflow.runId ||
      candidate.buildWorkflow.attempt !== workflow.attempt ||
      validateStagingReplacementCandidate(candidate).length) throw new Error("Qualified immutable image catalog required");
  return { candidate, directory, sha256: artifactHash(bytes), file, bundle };
}

async function downloadCatalog(run, proof, into, api, execute) {
  try {
    const workflow = { repository, ref: "refs/heads/main", commit: run.head_sha, runId: String(run.id), attempt: String(run.run_attempt) };
    const name = catalogName(workflow);
    const listing = await api(`${repositoryPath}/actions/runs/${run.id}/artifacts?name=${name}&per_page=100`);
    if (!Array.isArray(listing.artifacts) || listing.artifacts.length !== listing.total_count || listing.total_count !== 1) return null;
    const [artifact] = listing.artifacts;
    const origin = artifact.workflow_run;
    if (artifact.name !== name || artifact.expired !== false || !Number.isSafeInteger(artifact.size_in_bytes) ||
        artifact.size_in_bytes < 1 || artifact.size_in_bytes > 4_000_000 || String(origin?.id) !== workflow.runId ||
        origin.head_sha !== workflow.commit || origin.head_branch !== "main" || String(origin.repository_id) !== SOURCE_REPOSITORY_IDS.frontend ||
        String(origin.head_repository_id) !== SOURCE_REPOSITORY_IDS.frontend) return null;
    const directory = join(into, name);
    mkdirSync(directory, { mode: 0o700 });
    await execute("gh", ["run", "download", workflow.runId, "--repo", repository, "--name", name, "--dir", directory]);
    const catalog = readReuseCatalog(directory, workflow, proof);
    const args = attestationArguments(catalog.file, workflow);
    assertAttestationRun(await execute("gh", [...args, "--bundle", catalog.bundle]), workflow);
    if (artifactHash(readArtifactEvidence(catalog.file)) !== catalog.sha256) return null;
    return catalog;
  } catch {
    return null;
  }
}

export function reusableArtifactRecord(component, record, buildInput, source) {
  const producer = record?.producer;
  return isArtifactDigest(buildInput) && record?.buildInputsSha256 === buildInput && record.platform === ARTIFACT_PLATFORM &&
    record.scan === "passed" && ["built", "reused"].includes(record.buildMode) &&
    record.image?.startsWith(`${artifactRepository(component)}@`) &&
    isArtifactDigest(record.image.slice(artifactRepository(component).length + 1)) &&
    isArtifactDigest(record.provenanceSha256) && isArtifactDigest(record.builderProvenanceSha256) &&
    isArtifactDigest(record.sbomSha256) && isRevision(record.selectedSourceCommit) && isRevision(producer?.sourceCommit) &&
    validArtifactWorkflow(producer.workflow) && (!component.sourceBound || producer.sourceCommit === source.commit);
}

export async function selectArtifactReuse({ proof, inputs, catalogs, verifyImage }) {
  const choices = await twoAtATime(ARTIFACT_COMPONENTS, async component => {
    for (const { candidate, directory, sha256 } of catalogs) {
      const record = candidate.artifacts?.[component.key], source = proof.sources[component.source];
      if (!reusableArtifactRecord(component, record, inputs[component.key], source) ||
          record.selectedSourceCommit !== candidate.sources[component.source]?.commit ||
          (record.buildMode === "built" && record.producer.sourceCommit !== record.selectedSourceCommit)) continue;
      try {
        const bundle = join(directory, `${component.local}-bundle.json`);
        if (artifactHash(readArtifactEvidence(bundle)) !== record.provenanceSha256) continue;
        await verifyImage(component, source, record, bundle);
        return [component.key, {
          record, bundle,
          catalog: { releaseId: candidate.releaseId, workflow: candidate.buildWorkflow, manifestSha256: sha256 },
        }];
      } catch { /* An unavailable or unsuitable predecessor never suppresses a build. */ }
    }
    return [component.key, null];
  });
  return Object.fromEntries(choices);
}

export async function planReleaseArtifacts({ proof, sourceRoot, directory, force, api, verifyImage, execute = artifactCommand }) {
  const inputs = artifactBuildInputs(sourceRoot, proof);
  let previous = [];
  if (!force && Object.values(inputs).some(Boolean)) {
    try {
      const history = await api(`${repositoryPath}/actions/workflows/platform-artifacts.yml/runs?branch=main&status=success&per_page=12`);
      if (Array.isArray(history.workflow_runs) && history.workflow_runs.length <= 12) {
        const runs = history.workflow_runs.filter(run => canonicalRun(run, proof));
        // Skip successful duplicate/no-artifact runs without downloading any
        // unbounded history. Each network batch has at most two workers.
        for (let offset = 0; offset < runs.length && previous.length < 2; offset += 2) {
          const batch = await twoAtATime(runs.slice(offset, offset + 2),
            run => downloadCatalog(run, proof, directory, api, execute));
          previous.push(...batch.filter(Boolean).slice(0, 2 - previous.length));
        }
      }
    } catch { /* API or prior evidence unavailable: build all eligible images. */ }
  }
  const reuse = await selectArtifactReuse({ proof, inputs, catalogs: previous, verifyImage });
  return { version: 1, workflowSha: proof.workflowSha, runId: proof.sourceApproval.runId,
    runAttempt: proof.sourceApproval.runAttempt, inputs, reuse };
}

export function imagePlanOutputs(plan) {
  return `reuse_enabled=${Object.values(plan.reuse).some(Boolean)}\n` + ARTIFACT_COMPONENTS.map(component => {
    const image = plan.reuse[component.key]?.record?.image;
    return `${component.env.toLowerCase()}_digest=${image?.split("@")[1] ?? ""}\n`;
  }).join("");
}

export function writeImageReuseCatalog(directory, manifestBundle) {
  const manifest = join(directory, "release.candidate.json");
  const { buildWorkflow } = JSON.parse(readArtifactEvidence(manifest));
  if (!validArtifactWorkflow(buildWorkflow)) throw new Error("Canonical catalog producer required");
  assertAttestationRun(readArtifactEvidence(join(directory, "manifest-verification.json")), buildWorkflow);
  const catalog = join(directory, "image-reuse-catalog");
  mkdirSync(catalog, { mode: 0o700 });
  for (const [from, name] of [
    [manifest, "release.candidate.json"], [manifestBundle, "manifest-bundle.json"],
    ...ARTIFACT_COMPONENTS.map(({ local }) => [join(directory, `${local}-bundle.json`), `${local}-bundle.json`]),
  ]) writeFileSync(join(catalog, name), readArtifactEvidence(from), { mode: 0o600, flag: "wx" });
}
