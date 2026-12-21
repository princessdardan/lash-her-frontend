import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { artifactHash, isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { isGithubId, isRevision, SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS } from "../../ops/platform/source-policy.mjs";
import { verifyAutomaticFrontendPublisher } from "./automatic-frontend-publisher.mjs";
import { readPrivateBuildkitEvidence } from "./private-buildkit-evidence.mjs";
import { privateQualificationSourceApi } from "./release-source-authority.mjs";

const components = {
  gateway: { job: "gateway-and-platform", buildStep: "Build gateway and private TLS artifact", tag: "lash-her-gateway:ci" },
  "frontend-migration": { job: "frontend-operator-migrations", buildStep: "Build the immutable frontend migration image without publishing", tag: "lash-her-frontend-migration:ci" },
};
const repository = SOURCE_REPOSITORIES.frontend;
const maxArchive = 512 * 1024 * 1024;
const uploadStep = "Transfer the exact tested public image";
const repositoryId = Number(SOURCE_REPOSITORY_IDS.frontend);
const nameFor = (component, run) => "tested-" + component + "-" + run + "-1";

function testedJob(component, proof, jobs) {
  assert.ok(Object.hasOwn(components, component) && isRevision(proof.commit) && isGithubId(proof.ciRunId));
  const names = components[component];
  const matches = jobs.filter(job => job.name === names.job);
  assert.equal(matches.length, 1);
  const [job] = matches;
  assert.ok(String(job.run_id) === proof.ciRunId && job.run_attempt === 1 && job.head_branch === "main" &&
    job.head_sha === proof.commit && job.status === "completed" && job.conclusion === "success");
  return job;
}

function testedStep(job,name) {
  const rows = job.steps.filter(row => row.name === name);
  assert.ok(rows.length === 1 && rows[0].status === "completed");
  return rows[0].conclusion;
}

export function hasTestedMigrationReuse(proof,jobs) {
  const job = testedJob("frontend-migration",proof,jobs);
  const reuseStep = "Transfer the selected migration proof to its publisher";
  const candidates = job.steps.filter(step => step.name === reuseStep);
  assert.ok(candidates.length <= 1 && candidates.every(step => step.status === "completed" &&
    ["success","skipped"].includes(step.conclusion)));
  if (candidates[0]?.conclusion !== "success") return false;
  assert.equal(testedStep(job,components["frontend-migration"].buildStep),"skipped");
  assert.equal(testedStep(job,uploadStep),"skipped");
  for (const name of ["Select a signed migration image and retained schema proof","Load the verified historical migration index",
    "Verify migration-only image boundaries offline","Scan frontend migration image against verified backport evidence"]) {
    assert.equal(testedStep(job,name),"success");
  }
  return true;
}

export function selectTestedFrontendImage({ component, proof, jobs, listing }) {
  const job = testedJob(component,proof,jobs);
  const names = components[component];
  const step = name => testedStep(job,name);
  assert.ok(listing.total_count === listing.artifacts?.length && listing.total_count <= 1);
  if (component === "gateway" && step(names.buildStep) === "skipped") {
    assert.equal(step(uploadStep), "skipped");
    assert.equal(listing.total_count, 0);
    return null;
  }
  if (component === "frontend-migration" && hasTestedMigrationReuse(proof,jobs)) {
    assert.equal(listing.total_count,0,"Unexpected tested archive alongside migration reuse");
    return null;
  }
  assert.equal(step(names.buildStep), "success");
  assert.equal(step(uploadStep), "success");
  assert.equal(listing.total_count, 1);
  const [artifact] = listing.artifacts;
  const origin = artifact.workflow_run;
  assert.ok(isGithubId(String(artifact.id)) && artifact.name === nameFor(component, proof.ciRunId) &&
    artifact.expired === false && isArtifactDigest(artifact.digest) && Number.isSafeInteger(artifact.size_in_bytes) &&
    artifact.size_in_bytes > 0 && artifact.size_in_bytes <= maxArchive &&
    String(origin?.id) === proof.ciRunId && origin.head_branch === "main" && origin.head_sha === proof.commit &&
    origin.repository_id === repositoryId && origin.head_repository_id === repositoryId);
  return { id: String(artifact.id), checksum: artifact.digest, bytes: artifact.size_in_bytes };
}

export function verifyTestedFrontendArchive({ component, commit, read }) {
  assert.ok(Object.hasOwn(components, component) && isRevision(commit));
  const oci = JSON.parse(read("index.json", 262_144));
  const imageIndex = "application/vnd.oci.image.index.v1+json";
  assert.equal(oci.schemaVersion, 2);
  assert.equal(oci.manifests?.length, 1);
  const [descriptor] = oci.manifests;
  assert.equal(descriptor.mediaType, imageIndex);
  assert.equal(oci.mediaType, imageIndex);
  assert.equal(descriptor.annotations?.["io.containerd.image.name"], "docker.io/library/" + components[component].tag);
  assert.equal(descriptor.annotations?.["org.opencontainers.image.ref.name"], "ci");
  function blob(digest, maximum) {
    assert.ok(isArtifactDigest(digest));
    const data = read("blobs/sha256/" + digest.slice(7), maximum);
    assert.equal(artifactHash(data), digest);
    return data;
  }
  const index = blob(descriptor.digest, 262_144);
  assert.ok(index.length === descriptor.size && JSON.parse(index).mediaType === imageIndex);
  readPrivateBuildkitEvidence(index, { repository, kind: component, commit },
    digest => blob(digest, 65_536), (digest, size) => blob(digest, size));
  return descriptor.digest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [mode, component, archive] = process.argv.slice(2);
  try {
    const env = process.env;
    assert.ok(Object.hasOwn(components, component) && isRevision(env.GITHUB_SHA));
    if (mode === "plan") {
      const api = privateQualificationSourceApi(env.GH_TOKEN);
      const proof = await verifyAutomaticFrontendPublisher({ api, environment: env,
        payload: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) });
      const base = "/repos/" + repository + "/actions/runs/" + proof.ciRunId;
      const [jobs, listing] = await Promise.all([
        api(base + "/attempts/1/jobs?per_page=100"),
        api(base + "/artifacts?per_page=2&name=" + nameFor(component, proof.ciRunId)),
      ]);
      assert.equal(jobs.total_count,jobs.jobs.length);
      const selected = selectTestedFrontendImage({ component, proof, jobs: jobs.jobs, listing });
      if (selected) appendFileSync(env.GITHUB_OUTPUT,
        "id=" + selected.id + "\nchecksum=" + selected.checksum + "\nbytes=" + selected.bytes + "\n");
    } else {
      assert.equal(mode, "archive");
      const stat = lstatSync(archive);
      assert.ok(stat.isFile() && stat.size > 0 && stat.size <= maxArchive);
      const digest = verifyTestedFrontendArchive({ component, commit: env.SOURCE_REVISION ?? env.GITHUB_SHA,
        read: (name, maximum) => execFileSync("tar", ["-xOf", archive, name],
          { maxBuffer: maximum, timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] }) });
      process.stdout.write(digest + "\n");
    }
  } catch {
    console.error("TESTED_FRONTEND_IMAGE_" + (mode === "plan" ? "PLAN" : "ARCHIVE") + "_REFUSED");
    process.exitCode = 1;
  }
}
