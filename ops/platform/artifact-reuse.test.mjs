import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { assertRegistryPlatform, bindStagingCandidateProfile } from "./artifact-candidate.mjs";
import { ARTIFACT_COMPONENTS, artifactBuildInputs, artifactHash, artifactRepository, sourceDirectory } from "./artifact-build-inputs.mjs";
import { assertAttestationRun, catalogName, imagePlanOutputs, planReleaseArtifacts, selectArtifactReuse, twoAtATime } from "./artifact-reuse.mjs";
import { validateStagingReplacementCandidate } from "./release.mjs";
import { SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS, SOURCE_WORKFLOW } from "./source-policy.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const fixedTime = "2026-12-17T12:00:00.000Z";
const selected = { frontend: "a".repeat(40), course: "b".repeat(40), community: "c".repeat(40) };
const inputDigest = name => artifactHash(`owned input corpus for ${name}`);
const catalogBytes = Buffer.from("owned attestation bundle fixture\n");
const repository = SOURCE_REPOSITORIES.frontend;

function proofFrom(revisions = selected) {
  return { workflowSha: revisions.frontend, contractPhase: "p2", contractManifestSha256: artifactHash("v1"),
    phase2ContractManifestSha256: artifactHash("p2"), sources: Object.fromEntries(Object.keys(SOURCE_REPOSITORIES).map(name => [name, {
      repository: `https://github.com/${SOURCE_REPOSITORIES[name]}.git`, commit: revisions[name], requiredChecks: "passed",
    }])), sourceApproval: { mode: "single-operator-dispatch", operatorGithubUserId: "8996309",
      runId: "3000", runAttempt: 1, verifiedAt: fixedTime } };
}

function ownedSource(t) {
  const sourceRoot = mkdtempSync(join(tmpdir(), "artifact-inputs-"));
  t.after(() => rmSync(sourceRoot, { recursive: true, force: true }));
  const revisions = {};
  const put = (name, path, bytes) => {
    const file = join(sourceDirectory(sourceRoot, name), path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  };
  const commit = name => {
    const cwd = sourceDirectory(sourceRoot, name);
    git(cwd, "add", "-A");
    git(cwd, "-c", "user.email=owned@example.invalid", "-c", "user.name=Owned fixture",
      "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "-qm", "Owned source change");
    revisions[name] = git(cwd, "rev-parse", "HEAD");
  };
  for (const name of Object.keys(SOURCE_REPOSITORIES)) {
    const cwd = sourceDirectory(sourceRoot, name);
    mkdirSync(cwd);
    git(cwd, "init", "-q");
    if (name === "frontend") {
      for (const path of [SOURCE_WORKFLOW, "ops/platform/artifact-build-inputs.mjs", "ops/platform/artifact-reuse.mjs",
        "ops/platform/artifact-candidate.mjs", "ops/platform/qualify-isolated-runtime.sh",
        "ops/platform/prewarm-candidate-runtime.mjs", "ops/platform/release.mjs", "ops/platform/source-policy.mjs",
        "ops/gateway/Dockerfile", "ops/gateway/.dockerignore", "ops/gateway/ephemeral-acceptance.mjs",
        "ops/gateway/package-lock.json", "ops/platform/Dockerfile.frontend-migration",
        "ops/platform/frontend-migration-deps/package-lock.json"]) put(name, path, readFileSync(join(root, path)));
      put(name, "ops/gateway/routes.json", "{}\n");
      put(name, "drizzle/owned.sql", "select 1;\n");
    } else {
      const approvedSource = process.env[`PHASE2_TEST_${name.toUpperCase()}_SOURCE`];
      for (const path of ["Dockerfile", ".dockerignore", "package.json", "package-lock.json", "tsconfig.json",
        "tsconfig.build.json", "tsconfig.migration-build.json"]) {
        put(name, path, approvedSource ? readFileSync(join(approvedSource, path)) : "owned unregistered fixture\n");
      }
      put(name, "src/server.ts", "export {};\n");
      put(name, "ops/runtime/inputs.lock.json", "{}\n");
      put(name, "drizzle/owned.sql", "select 1;\n");
    }
    commit(name);
  }
  return { sourceRoot, put, commit, get proof() { return proofFrom(revisions); },
    inputs() { return artifactBuildInputs(sourceRoot, this.proof); } };
}

test("build inputs ignore an unrelated frontend change while enforcing embedded migration identity and gateway bytes", t => {
  const f = ownedSource(t), first = f.inputs();
  assert.ok(first.gateway && first.frontendMigration);
  f.put("frontend", "docs/local.md", "Editorial change\n"); f.commit("frontend");
  const editorial = f.inputs();
  assert.equal(editorial.gateway, first.gateway);
  assert.notEqual(editorial.frontendMigration, first.frontendMigration);
  f.put("frontend", "ops/gateway/routes.json", '{"changed":true}\n'); f.commit("frontend");
  const mixed = f.inputs();
  assert.notEqual(mixed.gateway, editorial.gateway);
  assert.notEqual(mixed.frontendMigration, editorial.frontendMigration);
  f.put("frontend", "ops/gateway/ephemeral-acceptance.mjs", "export {};\n"); f.commit("frontend");
  assert.notEqual(f.inputs().gateway, mixed.gateway);
  f.put("frontend", "ops/gateway/Dockerfile", "FROM scratch\n"); f.commit("frontend");
  assert.equal(f.inputs().gateway, null);
});

test("the lockfile and build specification are part of the reuse fingerprint", t => {
  const f = ownedSource(t), first = f.inputs();
  f.put("frontend", "ops/gateway/package-lock.json", "{}\n"); f.commit("frontend");
  const lock = f.inputs();
  assert.notEqual(lock.gateway, first.gateway);
  f.put("frontend", SOURCE_WORKFLOW, "# changed publisher configuration\n"); f.commit("frontend");
  assert.notEqual(f.inputs().gateway, lock.gateway);
  assert.notEqual(f.inputs().frontendMigration, lock.frontendMigration);
});

for (const name of ["course", "community"]) {
  test(`${name} registered recipe separates runtime inputs from migration source identity`, {
    skip: !process.env[`PHASE2_TEST_${name.toUpperCase()}_SOURCE`],
  }, t => {
    const f = ownedSource(t), first = f.inputs();
    const runtime = `${name}Runtime`, migration = `${name}Migration`;
    assert.ok(first[runtime] && first[migration]);
    f.put(name, "docs/local.md", "Docs only\n"); f.commit(name);
    const docs = f.inputs();
    assert.equal(docs[runtime], first[runtime]);
    assert.notEqual(docs[migration], first[migration]);
    f.put(name, "src/server.ts", "export const value = 2;\n"); f.commit(name);
    const mixed = f.inputs();
    assert.notEqual(mixed[runtime], docs[runtime]);
    assert.notEqual(mixed[migration], docs[migration]);
    assert.equal(mixed.gateway, docs.gateway);
    f.put(name, "ops/runtime/inputs.lock.json", '{"changed":true}\n'); f.commit(name);
    assert.notEqual(f.inputs()[runtime], mixed[runtime]);
  });
}

function ownedCatalog(t, proof = proofFrom(), inputs = Object.fromEntries(ARTIFACT_COMPONENTS.map(({ key }) => [key, inputDigest(key)]))) {
  const directory = mkdtempSync(join(tmpdir(), "artifact-catalog-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const candidate = JSON.parse(readFileSync(new URL("./release.candidate.json", import.meta.url)));
  const workflow = { repository, commit: proof.workflowSha, ref: "refs/heads/main", runId: "2000", attempt: "1" };
  Object.assign(candidate, { releaseId: "p1-2000-1", sources: structuredClone(proof.sources), buildWorkflow: workflow,
    sourceApproval: { ...proof.sourceApproval, runId: workflow.runId }, contractPhase: "p2",
    contractManifestSha256: proof.contractManifestSha256, phase2ContractManifestSha256: proof.phase2ContractManifestSha256,
    imageEvidenceVersion: 1, integration: { state: "passed", reportSha256: artifactHash("harness"),
      frontendMigrationRehearsalSha256: artifactHash("rehearsal") },
    frontendMigration: { contractPhase: "p2", phase2ContractManifestSha256: proof.phase2ContractManifestSha256 } });
  candidate.approval.releaseId = candidate.releaseId;
  for (const component of ARTIFACT_COMPONENTS) {
    const sourceCommit = proof.sources[component.source].commit;
    candidate.artifacts[component.key] = {
      image: `${artifactRepository(component)}@${artifactHash(component.key)}`, scan: "passed", platform: "linux/amd64",
      buildMode: "built", buildInputsSha256: inputs[component.key], selectedSourceCommit: sourceCommit,
      producer: { sourceCommit, workflow: { ...workflow } }, provenanceSha256: artifactHash(catalogBytes),
      builderProvenanceSha256: artifactHash("buildkit"), sbomSha256: artifactHash("sbom"), verificationSha256: artifactHash("verification"),
    };
    writeFileSync(join(directory, `${component.local}-bundle.json`), catalogBytes);
  }
  const profiled = bindStagingCandidateProfile(candidate, workflow.ref);
  assert.deepEqual(validateStagingReplacementCandidate(profiled), []);
  return { candidate: profiled, directory, sha256: artifactHash(JSON.stringify(profiled)), inputs };
}

test("matching inputs keep the original runtime producer while mixed or source-bound changes build", async t => {
  const prior = ownedCatalog(t), current = proofFrom({ ...selected, course: "d".repeat(40) });
  const inputs = { ...prior.inputs, gateway: artifactHash("a changed route") };
  const results = await selectArtifactReuse({ proof: current, inputs, catalogs: [prior], verifyImage: async () => {} });
  assert.equal(results.gateway, null);
  assert.equal(results.courseMigration, null);
  assert.equal(results.courseRuntime.record.producer.sourceCommit, selected.course);
  assert.equal(results.courseRuntime.record.selectedSourceCommit, selected.course);
  assert.equal(results.courseRuntime.catalog.manifestSha256, prior.sha256);
  assert.ok(results.frontendMigration && results.communityRuntime && results.communityMigration);
  const outputs = imagePlanOutputs({ reuse: results });
  assert.match(outputs, /^reuse_enabled=true\n/u);
  assert.match(outputs, /\bgateway_digest=\n/u);
  assert.match(outputs, /\bcourse_runtime_digest=sha256:[0-9a-f]{64}\n/u);
});

test("unknown input, substituted digest, bad bundles and failed authentications all rebuild", async t => {
  const prior = ownedCatalog(t), { inputs } = prior;
  prior.candidate.artifacts.gateway.image = `ghcr.io/foreign/gateway@${artifactHash("foreign")}`;
  prior.candidate.artifacts.courseRuntime.platform = "linux/arm64";
  writeFileSync(join(prior.directory, "community-runtime-bundle.json"), "substituted");
  const results = await selectArtifactReuse({ proof: proofFrom(), catalogs: [prior],
    inputs: { ...inputs, frontendMigration: null },
    verifyImage: async () => { throw new Error("Untrusted or unavailable remote evidence"); } });
  assert.ok(Object.values(results).every(choice => choice === null));
  assert.match(imagePlanOutputs({ reuse: results }), /^reuse_enabled=false\n/u);
});

test("the pending candidate binds reused runtime provenance and refuses a source-mismatched migration", t => {
  const prior = ownedCatalog(t);
  const newer = proofFrom({ ...selected, course: "d".repeat(40) });
  const { candidate } = ownedCatalog(t, newer, prior.inputs);
  const earlierWorkflow = { ...prior.candidate.buildWorkflow, runId: "1000" };
  const earlier = { releaseId: "p1-1000-1", workflow: earlierWorkflow, manifestSha256: prior.sha256 };
  const useEarlier = key => {
    candidate.artifacts[key].buildMode = "reused";
    candidate.artifacts[key].producer = { sourceCommit: selected.course, workflow: earlierWorkflow };
    candidate.artifacts[key].reusedFrom = earlier;
  };
  useEarlier("courseRuntime");
  assert.deepEqual(validateStagingReplacementCandidate(candidate), []);
  useEarlier("courseMigration");
  assert.ok(validateStagingReplacementCandidate(candidate).includes("courseMigration immutable image producer required"));
  candidate.artifacts.courseRuntime.selectedSourceCommit = selected.course;
  assert.ok(validateStagingReplacementCandidate(candidate).includes("courseRuntime immutable image producer required"));
});

test("explicit full rebuild skips discovery and missing history cannot suppress a build", async t => {
  const f = ownedSource(t);
  let calls = 0;
  const options = { proof: f.proof, sourceRoot: f.sourceRoot, directory: f.sourceRoot,
    api: async () => { calls++; throw new Error("Unavailable"); }, verifyImage: async () => assert.fail("unverified image") };
  assert.ok(Object.values((await planReleaseArtifacts({ ...options, force: true })).reuse).every(choice => choice === null));
  assert.equal(calls, 0);
  assert.ok(Object.values((await planReleaseArtifacts(options)).reuse).every(choice => choice === null));
  assert.equal(calls, 1);
});

const runUri = workflow => `https://github.com/${repository}/actions/runs/${workflow.runId}/attempts/${workflow.attempt}`;
const attestationEntry = (workflow, certificate = workflow) => ({
  attestation: { bundle: {} },
  verificationResult: {
    signature: { certificate: {
      certificateIssuer: "https://token.actions.githubusercontent.com",
      sourceRepositoryIdentifier: SOURCE_REPOSITORY_IDS.frontend,
      runInvocationURI: certificate && runUri(certificate),
    } },
    statement: { predicate: { runDetails: { metadata: { invocationId: runUri(workflow) } } } },
  },
});
const attestedRun = workflow => JSON.stringify([attestationEntry(workflow)]);

test("catalog discovery validates successful canonical GitHub metadata and the manifest's signed run", async t => {
  const f = ownedSource(t), prior = ownedCatalog(t, f.proof, f.inputs());
  const { buildWorkflow: workflow } = prior.candidate;
  const identity = { id: Number(SOURCE_REPOSITORY_IDS.frontend), full_name: repository };
  const historyRun = { id: Number(workflow.runId), run_attempt: 1, path: SOURCE_WORKFLOW, head_branch: "main",
    head_sha: workflow.commit, repository: identity, head_repository: identity, event: "workflow_dispatch",
    status: "completed", conclusion: "success", actor: { id: 8996309 } };
  const response = { total_count: 1, artifacts: [{ name: catalogName(workflow), size_in_bytes: 1024, expired: false,
    workflow_run: { id: historyRun.id, head_branch: "main", head_sha: workflow.commit,
      repository_id: identity.id, head_repository_id: identity.id } }] };
  const options = { proof: f.proof, sourceRoot: f.sourceRoot,
    api: async path => path.includes("/artifacts?") ? response : { workflow_runs: [historyRun] },
    verifyImage: async () => {},
  };
  const plan = async ({ signed = true } = {}) => planReleaseArtifacts({ ...options,
    directory: mkdtempSync(join(f.sourceRoot, "runner-")),
    execute: async (_program, args) => {
      if (args[0] === "run") {
        const output = args.at(-1);
        for (const { local } of ARTIFACT_COMPONENTS) copyFileSync(join(prior.directory, `${local}-bundle.json`), join(output, `${local}-bundle.json`));
        writeFileSync(join(output, "release.candidate.json"), JSON.stringify(prior.candidate));
        writeFileSync(join(output, "manifest-bundle.json"), catalogBytes);
        return "";
      }
      assert.ok(args.includes(workflow.commit));
      return attestedRun(signed ? workflow : { ...workflow, attempt: "9" });
    },
  });
  assert.ok((await plan()).reuse.gateway);
  assert.ok(Object.values((await plan({ signed: false })).reuse).every(choice => choice === null));
  prior.candidate.releaseId = prior.candidate.approval.releaseId = "p1-2000-2";
  assert.ok(Object.values((await plan()).reuse).every(choice => choice === null));
  prior.candidate.releaseId = prior.candidate.approval.releaseId = "p1-2000-1";
  response.artifacts[0].workflow_run.head_repository_id = 123;
  assert.ok(Object.values((await plan()).reuse).every(choice => choice === null));
});

test("architecture and attested attempt are independently checked", () => {
  const workflow = { runId: "100", attempt: "2" };
  assert.doesNotThrow(() => assertAttestationRun(attestedRun(workflow), workflow));
  assert.throws(() => assertAttestationRun(attestedRun({ ...workflow, attempt: "3" }), workflow), /run and attempt/u);
  assert.throws(() => assertAttestationRun(JSON.stringify([attestationEntry(workflow, { ...workflow, attempt: "3" })]), workflow), /run and attempt/u);
  assert.throws(() => assertAttestationRun(JSON.stringify([attestationEntry(workflow, null)]), workflow), /run and attempt/u);
  const other = { ...workflow, attempt: "3" };
  assert.throws(() => assertAttestationRun(JSON.stringify([attestationEntry(workflow, other), attestationEntry(other, workflow)]), workflow),
    /run and attempt/u);
  const index = { manifests: [{ platform: { os: "linux", architecture: "amd64" }, digest: artifactHash("linux") }] };
  assert.doesNotThrow(() => assertRegistryPlatform(JSON.stringify(index)));
  index.manifests.push({ platform: { os: "unknown", architecture: "unknown" }, digest: artifactHash("proof"),
    annotations: { "vnd.docker.reference.type": "attestation-manifest", "vnd.docker.reference.digest": artifactHash("linux") } });
  assert.doesNotThrow(() => assertRegistryPlatform(JSON.stringify(index)));
  index.manifests.push({ platform: { os: "linux", architecture: "arm64" }, digest: artifactHash("other") });
  assert.throws(() => assertRegistryPlatform(JSON.stringify(index)), /registry platform/u);
});

test("independent history and artifact verification is bounded to two at a time", async () => {
  let active = 0, peak = 0;
  const result = await twoAtATime([1, 2, 3, 4, 5, 6], async item => {
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return item * 2;
  });
  assert.deepEqual(result, [2, 4, 6, 8, 10, 12]);
  assert.equal(peak, 2);
});
