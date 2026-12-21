import { frontendMigrationFailure, runOwnedFrontendMigrationCommand } from "./run-private-qualification.mjs";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { inspectSourceRevisions } from "../../ops/platform/release-inputs.mjs";
import { ARTIFACT_COMPONENTS, artifactHash, artifactRepository, sourceDirectory } from "../../ops/platform/artifact-build-inputs.mjs";
import { sourceFixture } from "../../ops/platform/release-inputs.fixture.mjs";
import { nativeNodeInputs } from "../../ops/gateway/runtime/shared-node.mjs";
import { verifyCleanContainerStop } from "../../ops/platform/local-images.mjs";
import { readPublicFrontendBundles } from "./collect-frontend-release-evidence.mjs";
import { privateSigningContext } from "./sign-private-candidate.mjs";
import { privateScanNodeContext, qualificationDockerHost } from "./run-private-qualification.mjs";
import { PRIVATE_QUALIFICATION_WORKFLOW, SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS } from "../../ops/platform/source-policy.mjs";

test("the deliberately stopped publisher stays bound to its last observed process and finish time", () => {
  const firstStart = "2026-12-19T01:00:00.123456789Z";
  const restartedAt = "2026-12-19T01:02:00.123456789Z";
  const stoppedAt = "2026-12-19T01:04:00.123456789Z";
  const reference = `ghcr.io/princessdardan/lash-her-private-course-runtime@sha256:${"a".repeat(64)}`;
  const running = { service: "course-publisher", containerId: "1".repeat(64), reference, running: true, startedAt: firstStart };
  const lastRunning = { ...running, startedAt: restartedAt };
  const stopped = { containerId: lastRunning.containerId, reference, state: {
    Running: false, ExitCode: 0, OOMKilled: false, StartedAt: restartedAt, FinishedAt: stoppedAt,
  } };
  assert.equal(verifyCleanContainerStop(lastRunning, stopped), stoppedAt);
  assert.equal(verifyCleanContainerStop(lastRunning, stopped, stoppedAt), stoppedAt);
  assert.throws(() => verifyCleanContainerStop(running, stopped));
  for (const mutate of [
    value => { value.containerId = "2".repeat(64); },
    value => { value.reference = reference.replace("private", "platform"); },
    value => { value.state.Running = true; },
    value => { value.state.ExitCode = 143; },
    value => { value.state.OOMKilled = true; },
    value => { value.state.StartedAt = "2026-12-19T01:03:00Z"; },
    value => { value.state.FinishedAt = "2026-12-19T01:05:00Z"; },
  ]) {
    const changed = structuredClone(stopped);
    mutate(changed);
    assert.throws(() => verifyCleanContainerStop(lastRunning, changed, stoppedAt));
  }
  assert.throws(() => verifyCleanContainerStop({ ...lastRunning, running: false }, stopped, stoppedAt));
});

test("public-only source verification cannot request a private API", async () => {
  const f = sourceFixture();
  const seen = [];
  const result = await inspectSourceRevisions({ branch: "main", revisions: { frontend: f.sha }, frontendOnly: true,
    automatic: true, api: async path => {
      assert.ok(path.startsWith(`/repos/${SOURCE_REPOSITORIES.frontend}`));
      seen.push(path);
      assert.ok(f.responses.has(path));
      return structuredClone(f.responses.get(path));
    } });
  assert.deepEqual(Object.keys(result), ["frontend"]);
  assert.ok(seen.length > 1);
});

test("the frontend publisher is disabled by default and builds only the two public source artifacts", () => {
  const source = readFileSync(new URL("../../.github/workflows/frontend-release-images.yml", import.meta.url), "utf8");
  const workflow = parse(source);
  assert.deepEqual(Object.keys(workflow.on), ["workflow_run", "workflow_dispatch"]);
  assert.deepEqual(workflow.on.workflow_run, {workflows: ["CI"], types: ["completed"], branches: ["main"]});
  assert.match(workflow.jobs.build.if, /vars\.FRONTEND_RELEASE_AUTO_ENABLED == 'true'/u);
  const job = workflow.jobs.build;
  assert.equal(job.name, "build (${{ matrix.component }})");
  assert.match(job.if, /vars\.FRONTEND_RELEASE_IMAGES_ENABLED == 'true'/u);
  assert.match(job.if, /github\.event\.repository\.private == false/u);
  assert.match(job.if, /github\.ref == 'refs\/heads\/main'/u);
  assert.match(job.if, /github\.run_attempt == '1'/u);
  assert.deepEqual(job.strategy.matrix.include.map(x => x.component), ["gateway", "frontend-migration"]);
  assert.doesNotMatch(source, /secrets\.|lash-her-private-|lash-her-course-api|lash-her-community-api|SOURCE_READ_TOKEN/u);
  const names = job.steps.map(step => step.name);
  assert.ok(names.indexOf("Verify the native runtime and enforce HIGH/CRITICAL scan") < names.indexOf("Publish and verify the exact frontend index"));
  assert.ok(names.indexOf("Publish and verify the exact frontend index") < names.indexOf("Attest the exact frontend index"));
  assert.equal(job.steps.find(step => step.id === "image").with.push, false);
  assert.equal(job.steps.find(step => step.id === "image").with["build-contexts"], "${{ steps.shared-node.outputs.context }}");
  const verify = job.steps.find(step => step.name === "Verify the native runtime and enforce HIGH/CRITICAL scan");
  assert.equal(verify.env.SHARED_NODE_CONTEXT, "${{ steps.shared-node.outputs.context }}");
  assert.match(verify.run, /^bash ops\/platform\/qualify-isolated-runtime\.sh/mu);
  for (const name of ["Restore the exact tested OCI archive", "Select the exact upstream tested OCI archive"]) {
    assert.ok(names.indexOf(name) < names.indexOf("Verify the native runtime and enforce HIGH/CRITICAL scan"));
  }
  assert.match(job.steps.find(step => step.id === "image").if, /source-image\.outputs\.id == ''/u);
  const verifier = job.steps.find(step => step.name === "Install the locked migration verifier dependencies");
  assert.equal(verifier.if, "steps.authority.outputs.revision != '' && github.event_name == 'workflow_run'");
  assert.equal(job.steps.find(step => step.id === "authority").env.ALLOW_DOCUMENTATION_DEFERRAL, "true");
  for (const step of job.steps.slice(names.indexOf("Verify signed frontend main and exact successful CI") + 1)) {
    assert.match(step.if, /steps\.authority\.outputs\.revision != ''/u);
  }
  assert.ok(verifier.run.includes('cp ops/platform/frontend-migration-deps/package{,-lock}.json'));
  assert.ok(verifier.run.includes('npm ci --prefix "$verifier" --ignore-scripts'));
  assert.ok(verifier.run.includes('import("./scripts/release-qualification/tested-frontend-image.mjs")'));
  assert.ok(verifier.run.includes('import("./scripts/release-qualification/select-gateway-reuse.mjs")'));
  assert.ok(names.indexOf("Verify signed frontend main and exact successful CI") < names.indexOf(verifier.name));
  assert.ok(names.indexOf(verifier.name) < names.indexOf("Select the exact upstream tested OCI archive"));
  const attestation = job.steps.find(step => step.name === "Attest the exact frontend index");
  assert.match(attestation.with["subject-digest"], /steps\.tested\.outputs\.digest/u);
  const retained = job.steps.find(step => step.name === "Retain the signed schema proof with the original migration index");
  assert.match(retained.if, /steps\.migration-schema-attestation\.outcome == 'success'/u);
  assert.match(retained.run, /oras attach .*"\$IMAGE@\$MIGRATION_DIGEST"/su);
});

test("anonymous OCI attestations must link the exact public image index and bundle bytes", () => {
  const ociIndex = "application/vnd.oci.image.index.v1+json";
  const ociManifest = "application/vnd.oci.image.manifest.v1+json";
  const sigstoreBundle = "application/vnd.dev.sigstore.bundle.v0.3+json";
  const bytes = value => Buffer.from(JSON.stringify(value));
  const descriptor = (content, mediaType) => ({ mediaType, size: content.length, digest: artifactHash(content) });
  const index = bytes({ schemaVersion: 2, mediaType: ociIndex, manifests: [] });
  const bundle = bytes({ mediaType: sigstoreBundle });
  const unrelated = descriptor(bytes({ unrelated: true }), ociManifest);
  const fixture = (component, mutate) => {
    const image = artifactRepository(component);
    const files = new Map();
    const data = { manifest: { schemaVersion: 2, mediaType: ociManifest, artifactType: sigstoreBundle,
      subject: descriptor(index, ociIndex), layers: [descriptor(bundle, sigstoreBundle)] },
      bundle, manifestBytes: undefined, referrers: undefined };
    mutate?.(data);
    const body = data.manifestBytes ?? bytes(data.manifest);
    const entry = { ...descriptor(bytes(data.manifest), ociManifest), artifactType: sigstoreBundle };
    const referrers = data.referrers ? data.referrers(entry) : [unrelated, entry];
    files.set(`manifest ${image}:${artifactHash(index).replace(":", "-")}`, bytes({ schemaVersion: 2, mediaType: ociIndex, manifests: referrers }));
    files.set(`manifest ${image}@${entry.digest}`, body);
    files.set(`blob ${image}@${data.manifest.layers[0].digest}`, data.bundle);
    return { component, index, fetch: (type, reference, limit) => {
      assert.ok(limit <= 262_144);
      const found = files.get(`${type} ${reference}`);
      assert.ok(found);
      return found;
    } };
  };
  for (const component of ARTIFACT_COMPONENTS.filter(component => component.source === "frontend")) {
    assert.deepEqual(readPublicFrontendBundles(fixture(component)), [bundle]);
    const bad = [
      data => { data.manifest.subject = descriptor(bytes({ wrongIndex: true }), ociIndex); },
      data => { data.manifestBytes = bytes({ ...data.manifest, artifactType: "foreign" }); },
      data => { data.bundle = bytes({ mediaType: sigstoreBundle, tampered: true }); },
      data => { data.manifest.layers[0].size++; },
      data => { data.manifest.layers.push(data.manifest.layers[0]); },
      data => { data.referrers = entry => [entry, entry]; },
      data => { data.referrers = () => [unrelated]; },
      data => { data.referrers = entry => [entry, ...Array(12).fill(unrelated)]; },
      data => { data.referrers = entry => [{ ...entry, digest: "https://outside.invalid" }]; },
    ];
    for (const mutate of bad) assert.throws(() => readPublicFrontendBundles(fixture(component, mutate)));
  }
  assert.throws(() => readPublicFrontendBundles(fixture(ARTIFACT_COMPONENTS.find(component => component.source === "course"))));
});

test("private scans require the exact signed anonymous runtime for all six components", t => {
  const sourceRoot = mkdtempSync(join(realpathSync("/tmp"), "private-scan-context-"));
  t.after(() => rmSync(sourceRoot, { recursive: true, force: true }));
  const gateway = new URL("../../ops/gateway/Dockerfile", import.meta.url);
  const migration = new URL("../../ops/platform/Dockerfile.frontend-migration", import.meta.url);
  const originalRuntime = new URL("../../ops/gateway/runtime/", import.meta.url);
  const { files, inputs } = nativeNodeInputs(gateway, fileURLToPath(originalRuntime));
  const apiRecipe = readFileSync(gateway, "utf8")
    .replaceAll("node-runtime", "node-build").replaceAll("/node-build/", "/node-runtime/")
    .replace("COPY runtime/build-node.sh runtime/node-inputs.lock.json runtime/*-cve-*.patch",
      "COPY ops/runtime/build-node.sh ops/runtime/node-inputs.lock.json ops/runtime/*-cve-*.patch");
  const manifest = Buffer.from('{"schemaVersion":2,"localFixture":true}');
  const digest = createHash("sha256").update(manifest).digest("hex");
  const image = "ghcr.io/princessdardan/lash-her-patched-node-runtime@sha256:" + digest;
  const authority = generateKeyPairSync("ed25519");
  const pin = (source, value = inputs) => {
    const root = sourceDirectory(sourceRoot, source);
    const runtime = join(root, source === "frontend" ? "ops/gateway/runtime" : "ops/runtime");
    const bytes = Buffer.from(JSON.stringify({ version: 1, platform: "linux/amd64", image, inputs: value, nodeSha256: "d".repeat(64) }));
    const path = join(runtime, "shared-node.pin.json");
    writeFileSync(path, JSON.stringify({ receipt: bytes.toString("base64"),
      signature: sign(null, bytes, authority.privateKey).toString("base64") }));
    return path;
  };
  for (const source of ["frontend", "course", "community"]) {
    const root = sourceDirectory(sourceRoot, source);
    const runtime = join(root, source === "frontend" ? "ops/gateway/runtime" : "ops/runtime");
    mkdirSync(runtime, { recursive: true });
    for (const file of files) copyFileSync(new URL(file, originalRuntime), join(runtime, file));
    writeFileSync(join(runtime, "shared-node-authority.pub"), authority.publicKey.export({ type: "spki", format: "pem" }));
    if (source === "frontend") {
      mkdirSync(join(root, "ops/platform"));
      copyFileSync(gateway, join(root, "ops/gateway/Dockerfile"));
      copyFileSync(migration, join(root, "ops/platform/Dockerfile.frontend-migration"));
    } else writeFileSync(join(root, "Dockerfile"), apiRecipe);
    pin(source);
  }
  const env = { DOCKER_CONFIG: join(sourceRoot, "empty"), DOCKER_HOST: "unix:///owned/docker.sock" };
  const seen = [];
  const execute = (program, args, root, actualEnv) => {
    assert.equal(program, "docker");
    assert.deepEqual(args, ["buildx", "imagetools", "inspect", "--raw", image]);
    assert.equal(actualEnv, env);
    seen.push(root);
    return manifest;
  };
  for (const component of ARTIFACT_COMPONENTS) {
    const stage = component.source === "frontend" ? "node-runtime" : "node-build";
    assert.equal(privateScanNodeContext({ sourceRoot, component, env, execute }), stage + "=docker-image://" + image);
  }
  assert.deepEqual(seen, ARTIFACT_COMPONENTS.map(component => sourceDirectory(sourceRoot, component.source)));
  const component = ARTIFACT_COMPONENTS.find(item => item.key === "communityMigration");
  for (const response of [Buffer.from("wrong"), Buffer.alloc(0), Buffer.alloc(262_145)]) {
    assert.throws(() => privateScanNodeContext({ sourceRoot, component, env, execute: () => response }), /manifest mismatch/u);
  }
  assert.throws(() => privateScanNodeContext({ sourceRoot, component, env, execute: () => { throw new Error("no anonymous pull"); } }), /no anonymous pull/u);
  const refuse = () => assert.fail("Missing or mismatched pin reached Docker");
  const stale = pin("community", "f".repeat(64));
  assert.throws(() => privateScanNodeContext({ sourceRoot, component, env, execute: refuse }), /require the signed Node context/u);
  rmSync(stale);
  assert.throws(() => privateScanNodeContext({ sourceRoot, component, env, execute: refuse }), /require the signed Node context/u);
});

test("private signing requires the one first-attempt owner workflow on canonical private main", () => {
  const repository = SOURCE_REPOSITORIES.course, sha = "a".repeat(40);
  const env = { PRIVATE_QUALIFICATION_ENABLED: "true", GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted",
    GITHUB_REPOSITORY: repository, GITHUB_REPOSITORY_ID: SOURCE_REPOSITORY_IDS.course, GITHUB_REPOSITORY_OWNER_ID: "8996309",
    GITHUB_WORKFLOW_REF: `${repository}/${PRIVATE_QUALIFICATION_WORKFLOW}@refs/heads/main`, GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main", GITHUB_ACTOR_ID: "8996309", GITHUB_TRIGGERING_ACTOR: "princessdardan",
    GITHUB_RUN_ID: "132", GITHUB_RUN_ATTEMPT: "1", GITHUB_WORKFLOW_SHA: sha, GITHUB_SHA: sha };
  assert.deepEqual(privateSigningContext(env), { repository, path: PRIVATE_QUALIFICATION_WORKFLOW, ref: "refs/heads/main",
    commit: sha, runId: "132", attempt: "1" });
  for (const [key, value] of Object.entries({ PRIVATE_QUALIFICATION_ENABLED: "", RUNNER_ENVIRONMENT: "self-hosted",
    GITHUB_REPOSITORY: SOURCE_REPOSITORIES.frontend, GITHUB_RUN_ATTEMPT: "2", GITHUB_EVENT_NAME: "pull_request",
    GITHUB_WORKFLOW_SHA: "b".repeat(40), GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/ci.yml@refs/heads/main` })) {
    assert.throws(() => privateSigningContext({ ...env, [key]: value }));
  }
});

test("the isolated Docker socket must match the setup action output and live under its runner directory", async t => {
  const root = mkdtempSync(join(realpathSync("/tmp"), "p5-socket-"));
  const directory = join(root, "qualification-docker");
  mkdirSync(directory);
  const file = join(directory, "docker.sock");
  const server = createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(file, resolve); });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); });
  const env = { RUNNER_TEMP: root, DOCKER_HOST: file, PRIVATE_QUALIFICATION_DOCKER_SOCKET: `unix://${file}` };
  assert.equal(qualificationDockerHost(env), `unix://${file}`);
  assert.equal(qualificationDockerHost({ ...env, DOCKER_HOST: `unix://${file}` }), `unix://${file}`);
  assert.throws(() => qualificationDockerHost({ ...env, DOCKER_HOST: "tcp://127.0.0.1:2375" }));
  assert.throws(() => qualificationDockerHost({ ...env, PRIVATE_QUALIFICATION_DOCKER_SOCKET: "/var/run/docker.sock" }));
  const symlink = join(directory, "alias");
  symlinkSync(file, symlink);
  assert.throws(() => qualificationDockerHost({ ...env, DOCKER_HOST: symlink, PRIVATE_QUALIFICATION_DOCKER_SOCKET: symlink }));
});


test("frontend migration diagnostics emit only bounded owned fixture checkpoints", () => {
  const known = { status: "OWNED_FRONTEND_MIGRATION_FAILED", providerTouched: false,
    phase: "customer-lifecycle-owned-database", fixtureDetail: "ignored synthetic content" };
  assert.equal(frontendMigrationFailure({ stderr: Buffer.from(JSON.stringify(known)) }), known.phase);
  assert.equal(frontendMigrationFailure({ code: "ETIMEDOUT" }), "timeout");
  assert.equal(frontendMigrationFailure({ status: 137 }), "exit-137");
  assert.equal(frontendMigrationFailure({ code: "ENOBUFS" }), "output-limit");
  let checkpoint;
  const child = "console.error(" + JSON.stringify(JSON.stringify(known)) + ");process.exit(1);";
  assert.throws(() => runOwnedFrontendMigrationCommand(process.execPath, ["-e", child], process.cwd(),
    {}, stage => { checkpoint = stage; }), { message: "Owned frontend migration fixture refused" });
  assert.equal(checkpoint, "frontend PostgreSQL migration fixture: customer-lifecycle-owned-database");
  for (const stderr of [
    "unexpected raw child output", "x".repeat(32_769), JSON.stringify({ ...known, phase: "unreviewed content" }),
    JSON.stringify({ ...known, providerTouched: true }), JSON.stringify(known) + "\n" + JSON.stringify(known),
  ]) assert.equal(frontendMigrationFailure({ stderr }), "unclassified");
});
