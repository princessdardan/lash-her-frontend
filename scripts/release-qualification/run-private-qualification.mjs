import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ARTIFACT_COMPONENTS, ARTIFACT_PLATFORM, artifactHash, isArtifactDigest, sourceDirectory } from "../../ops/platform/artifact-build-inputs.mjs";
import { readArtifactEvidence } from "../../ops/platform/artifact-reuse.mjs";
import { recoveryHarnessFailureCheckpoint } from "../../ops/platform/phase2-harness-profile.mjs";
import { fixtureSourceProjection, prepareMigrationFixtureSource } from "./migration-fixture-source.mjs";
import { frontendWriterInventory } from "../../ops/platform/frontend-writer-inventory.mjs";
import { verifyMigrationSelectionFiles } from "./verify-migration-image-source.mjs";
import { restoreReusablePrivateFixture, retainedFixtureDir, verifyRetainedPrivateFixture } from "./retained-migration-fixture.mjs";
import { migrationFixtureDependenciesSha256 } from "./migration-fixture-dependencies.mjs";
import { gatewayReuseBinding } from "./gateway-reuse-binding.mjs";
import { collectFrontendReleaseEvidence } from "./collect-frontend-release-evidence.mjs";
import { collectPrivateApiEvidence } from "./collect-private-api-evidence.mjs";
import { phase2ContractManifestBinding } from "../../ops/platform/release.mjs";
import { verifyPrivateQualificationInputs } from "./private-candidate-qualification.mjs";
import { validateOfflineTrustRoots, verifyFrontendImageIndexEvidence, verifyOfflineHistoricalManifest, verifyGatewaySelectionAttestation, verifyPrivateImageIndexEvidence } from "./private-image-evidence.mjs";
import { privateQualificationSourceApi, privateRegistryReader } from "./private-registry-evidence.mjs";
import { readBoundedJson } from "../../ops/platform/release-inputs.mjs";
import { privateSigningContext } from "./sign-private-candidate.mjs";
import { verifySourceCheckouts } from "../../ops/platform/source-checkout.mjs";
import { selectSharedNode } from "../../ops/gateway/runtime/shared-node.mjs";

const recoveryPostgres = "postgres@sha256:edb0c08dc33befd0262ab3b5cf1c4f3f8cfd8b09e88c05b45adee29d6761ddb6";

export function qualificationDockerHost({ DOCKER_HOST: host, PRIVATE_QUALIFICATION_DOCKER_SOCKET: expected, RUNNER_TEMP: temp }) {
  const normalize = value => value?.startsWith("unix:///") ? value.slice("unix://".length) : value;
  const socket = normalize(host);
  assert.ok(socket?.startsWith("/") && socket === normalize(expected));
  const runner = realpathSync(temp);
  assert.ok(realpathSync(socket).startsWith(`${runner}/qualification-docker/`) && lstatSync(socket).isSocket(),
    "Isolated runner Docker socket required");
  return `unix://${socket}`;
}

function cleanEnvironment(dockerConfig) {
  const dockerHost = qualificationDockerHost(process.env);
  const permitted = ["PATH", "HOME", "TMPDIR", "RUNNER_TEMP", "LANG", "SYSTEMROOT", "CI"];
  return { ...Object.fromEntries(permitted.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]])),
    DOCKER_CONFIG: dockerConfig, DOCKER_HOST: dockerHost, TRIVY_LIST_ALL_PKGS: "true", TRIVY_IMAGE_SRC: "docker" };
}

function run(program, args, cwd, env) {
  return execFileSync(program, args, { cwd, env, timeout: 180 * 60_000, maxBuffer: 16_000_000, stdio: ["ignore", "pipe", "ignore"] });
}

function requireContainerd(frontend, env) {
  const version = run("docker", ["version", "--format", "{{.Client.Version}}/{{.Server.Version}}"], frontend, env).toString("utf8").trim();
  assert.equal(version, "29.4.0/29.4.0");
  const driver = JSON.parse(run("docker", ["info", "--format", "{{json .DriverStatus}}"], frontend, env));
  assert.ok(driver.some(([key, value]) => key === "driver-type" && value === "io.containerd.snapshotter.v1"), "Containerd image store required");
}

function publishedPackages(token) {
  assert.ok(typeof token === "string" && token.length > 0);
  return async name => readBoundedJson(await fetch(`https://api.github.com/users/princessdardan/packages/container/${name}`, {
    redirect: "error", signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json", "x-github-api-version": "2026-03-10" },
  }), 128_000);
}

function fileFor(evidence, name) { return join(evidence, name); }

async function prepare({ config, sourceRoot, evidence, dockerConfig, qualificationWorkflow, trust, enter }) {
  const api = privateQualificationSourceApi(process.env.PRIVATE_QUALIFICATION_SOURCE_TOKEN);
  const inputs = { api, revisions: config.revisions, frontendWorkflow: config.frontendWorkflow, qualificationWorkflow };
  enter("source authority");
  const authority = await verifyPrivateQualificationInputs(inputs);
  const frontend = sourceDirectory(sourceRoot, "frontend");
  enter("isolated Docker daemon");
  const docker = cleanEnvironment(dockerConfig);
  requireContainerd(frontend, docker);
  enter("clean contract source checkouts");
  const { phase2ContractRevisions } = phase2ContractManifestBinding(frontend, { requireReleased: true });
  verifySourceCheckouts(sourceRoot, authority.sources, { requirePhase2: true, reviewedRevisions: phase2ContractRevisions });
  mkdirSync(evidence, { mode: 0o700 });
  enter("frontend publish evidence");
  const published = await collectFrontendReleaseEvidence({ workflow: config.frontendWorkflow, evidence, trust,
    gatewayReused: authority.gatewayReused, migrationReused: authority.migrationReused, root: frontend, api });
  enter("private API publish evidence");
  const registry = privateRegistryReader(realpathSync(dockerConfig));
  for (const service of ["course", "community"]) {
    const output = fileFor(evidence, `${service}-publication`);
    const record = await collectPrivateApiEvidence({ service, commit: config.revisions[service], output, trust, api,
      packageMetadata: publishedPackages(process.env.PRIVATE_QUALIFICATION_PACKAGES_READ_TOKEN), run: registry });
    assert.deepEqual(record.authority.workflow, authority.producers[service]);
    for (const component of ARTIFACT_COMPONENTS.filter(item => item.source === service)) {
      const artifact = record.artifacts[component.key];
      published[component.key] = artifact.image;
      for (const [kind, digest] of Object.entries(artifact.files)) {
        const name = `${component.local}-${kind}.json`;
        assert.equal(artifactHash(readArtifactEvidence(join(output, name))), digest);
        copyFileSync(join(output, name), fileFor(evidence, name));
      }
    }
  }
  if (authority.qualificationWorkflow.event) {
    enter("retained frontend migration fixture");
    try {
      const revision = config.revisions.frontend;
      const signedSelection = authority.migrationReused ? (await verifyMigrationSelectionFiles({evidence,sourceRoot,revision,
        current:config.frontendWorkflow,image:published.frontendMigration,trust})).binding : undefined;
      const dependencyObservation = migrationFixtureDependenciesSha256(join(frontend,"node_modules"));
      const verified = await restoreReusablePrivateFixture({ api,registryRead:registry,evidence,frontend,
        currentRunId:qualificationWorkflow.runId,trust,sourceRoot,revisions:config.revisions,signedSelection,
        migrationImageDigest:published.frontendMigration.split("@")[1],dependencyObservation,
        expectedHintBotId:process.env.PRIVATE_QUALIFICATION_HINT_BOT_ID });
      if (verified) writeFileSync(fileFor(evidence,"frontend-migration-retained-dependencies.json"),
        JSON.stringify({dependencyObservation})+"\n",{mode:0o600,flag:"wx"});
    } catch { /* An unavailable or invalid private origin requires a fresh owned fixture. */ }
  }
  enter("pinned image intake");
  assert.deepEqual(await verifyPrivateQualificationInputs(inputs), authority);
  // Authenticate only the bounded index pulls. The raw Docker credential is
  // absent when any checked-out application code, image or scan runs.
  const previous = verifyOfflineHistoricalManifest({ ...config.predecessor, trust });
  const predecessorRuntime = ["gateway", "courseRuntime", "communityRuntime"].map(key => previous.artifacts[key].image);
  for (const image of [...new Set([...Object.values(published), ...predecessorRuntime, recoveryPostgres])]) run("docker", ["pull", "--platform", ARTIFACT_PLATFORM, image], frontend,
    docker);
  writeFileSync(fileFor(evidence, "verified-pulls.json"), JSON.stringify({ authority, images: published }) + "\n", { flag: "wx", mode: 0o600 });
}

async function requireCachedImages({ config, evidence, frontend, env, qualificationWorkflow, sourceRoot, trust }) {
  const { authority, images: selected } = JSON.parse(readArtifactEvidence(fileFor(evidence, "verified-pulls.json")));
  const { sourceCommit, ...execution } = authority.qualificationWorkflow;
  assert.deepEqual(execution, qualificationWorkflow);
  assert.equal(sourceCommit ?? execution.commit, config.revisions.course);
  assert.deepEqual(authority.producers.frontend, config.frontendWorkflow);
  assert.deepEqual(Object.fromEntries(Object.entries(authority.sources).map(([service, source]) => [service, source.commit])), config.revisions);
  const { phase2ContractRevisions } = phase2ContractManifestBinding(frontend, { requireReleased: true });
  verifySourceCheckouts(sourceRoot, authority.sources, { requirePhase2: true, reviewedRevisions: phase2ContractRevisions });
  assert.deepEqual(Object.keys(selected).sort(), ARTIFACT_COMPONENTS.map(item => item.key).sort());
  for (const component of ARTIFACT_COMPONENTS) {
    const image = selected[component.key];
    const { local, source } = component;
    const publicImage = source === "frontend";
    const repository = publicImage ? `lash-her-platform-${local}` : `lash-her-private-${local}`;
    const index = readArtifactEvidence(fileFor(evidence, `${local}-index.json`));
    const digest = artifactHash(index);
    assert.equal(image, `ghcr.io/princessdardan/${repository}@${digest}`);
    const verify = publicImage ? verifyFrontendImageIndexEvidence : verifyPrivateImageIndexEvidence;
    let workflow = authority.producers[source];
    assert.equal(workflow.sourceCommit ?? workflow.commit, config.revisions[source]);
    if (component.key === "gateway" && authority.gatewayReused) {
      const reuse = JSON.parse(readArtifactEvidence(fileFor(evidence, "gateway-reuse-origin.json")));
      assert.equal(reuse.digest, digest);
      assert.deepEqual(reuse.binding, gatewayReuseBinding(frontend, config.revisions.frontend, reuse.workflow));
      verifyGatewaySelectionAttestation({ current: workflow, origin: reuse.workflow, digest, binding: reuse.binding, trust,
        bundle: readArtifactEvidence(fileFor(evidence, "gateway-reuse-selection-bundle.json")) });
      workflow = reuse.workflow;
    } else if (component.key === "frontendMigration" && authority.migrationReused) {
      const selected = await verifyMigrationSelectionFiles({evidence,sourceRoot,revision:config.revisions.frontend,
        current:workflow,image,trust});
      workflow = selected.binding.original;
    }
    verify({ component, workflow, index, digest, trust, bundle: readArtifactEvidence(fileFor(evidence, `${local}-bundle.json`)) });
    const [observed] = JSON.parse(run("docker", ["image", "inspect", image], frontend, env));
    assert.ok(observed.RepoDigests?.includes(image) && observed.Os === "linux" && observed.Architecture === "amd64");
  }
  return selected;
}

export function privateScanNodeContext({ sourceRoot, component, env, execute = run }) {
  const root = sourceDirectory(sourceRoot, component.source);
  const frontend = component.source === "frontend";
  const runtime = join(root, frontend ? "ops/gateway/runtime" : "ops/runtime");
  const recipe = join(root, component.key === "gateway" ? "ops/gateway/Dockerfile"
    : component.key === "frontendMigration" ? "ops/platform/Dockerfile.frontend-migration" : "Dockerfile");
  const selected = selectSharedNode(recipe, runtime, ARTIFACT_PLATFORM);
  assert.ok(selected, "Private scans require the signed Node context for the selected source");
  const bytes = execute("docker", ["buildx", "imagetools", "inspect", "--raw", selected.image], root, env);
  assert.ok(bytes.length > 0 && bytes.length <= 262_144 && artifactHash(bytes) === selected.image.split("@")[1],
    "Anonymous signed Node manifest mismatch");
  return selected.context;
}

async function privateScans({ sourceRoot, evidence, emptyConfig, enter, ...binding }) {
  enter("isolated Docker daemon for scans");
  const frontend = sourceDirectory(sourceRoot, "frontend"), env = cleanEnvironment(emptyConfig);
  requireContainerd(frontend, env);
  enter("cached image evidence for scans");
  const images = await requireCachedImages({ ...binding, sourceRoot, evidence, frontend, env });
  // Resolve every checked-out recipe before scanning. The source-specific
  // verifier then independently checks this context and the installed binary.
  const contexts = ARTIFACT_COMPONENTS.map(component => {
    enter(`signed Node context for ${component.local}`);
    return privateScanNodeContext({ sourceRoot, component, env });
  });
  for (const [index, component] of ARTIFACT_COMPONENTS.entries()) {
    const local = component.local, image = images[component.key];
    const raw = fileFor(evidence, `${local}-raw-scan.json`), output = fileFor(evidence, `${local}-runtime`);
    enter(`raw scan for ${local}`);
    run("trivy", ["image", "--image-src", "docker", "--format", "json", "--exit-code", "0", "--output", raw, image], frontend, env);
    const root = sourceDirectory(sourceRoot, component.source);
    const verify = join(root, component.source === "frontend" ? "ops/gateway/runtime/verify.mjs" : "ops/runtime/verify.mjs");
    enter(`installed runtime and scan policy for ${local}`);
    run(process.execPath, [verify, image, raw, output], root,
      { ...env, SHARED_NODE_CONTEXT: contexts[index], ...(component.key === "frontendMigration" ? { FRONTEND_RUNTIME_IMAGE: "migration" } : {}) });
    copyFileSync(join(output, "scan.json"), fileFor(evidence, `${local}-scan.json`));
  }
}

const ownedMigrationPhases = new Set([
  "initialization", "cluster", "source-fixture", "p506-physical-witness-pg18", "reference-schema",
  "operator-search-path-shadow-control", "fresh-cli", "noop-cli", "profiled-current-readonly-cli",
  "locked-frontend-continuation", "idle-session-loss-during-continuation", "successful-sql-failed-frontend-continuation",
  "data-bearing-upgrade", "negative-cli", "production-promotion", "durable-frontend-admission",
  "historical-frontend-logins", "frontend-writer-route-admission", "frontend-reconciliation-owned-route",
  "frontend-interactive-owned-route", "frontend-worker-owned-route", "frontend-bootstrap-owned-probe",
  "customer-identity-owned-database", "customer-lifecycle-owned-database", "frontend-identity-admin-lifecycle-owned-routes",
]);

export function frontendMigrationFailure(error) {
  if (error?.code === "ETIMEDOUT") return "timeout";
  if (error?.status === 137) return "exit-137";
  if (error?.code === "ENOBUFS") return "output-limit";
  const stderr = error?.stderr;
  if (!(typeof stderr === "string" || Buffer.isBuffer(stderr)) || Buffer.byteLength(stderr) > 32_768) return "unclassified";
  const phases = [];
  for (const line of String(stderr).split("\n")) {
    try {
      const result = JSON.parse(line);
      if (result?.status === "OWNED_FRONTEND_MIGRATION_FAILED" && result.providerTouched === false &&
          ownedMigrationPhases.has(result.phase)) phases.push(result.phase);
    } catch { /* Only the owned fixture's fixed machine-readable stage is public in this job. */ }
  }
  return phases.length === 1 ? phases[0] : "unclassified";
}

export function runOwnedFrontendMigrationCommand(program, args, cwd, env, enter) {
  try {
    return execFileSync(program, args, {
      cwd, env, timeout: 180 * 60_000, maxBuffer: 512 * 1024, stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    enter("frontend PostgreSQL migration fixture: " + frontendMigrationFailure(error));
    throw new Error("Owned frontend migration fixture refused");
  }
}

async function privateHarness({ sourceRoot, evidence, emptyConfig, enter, ...binding }) {
  enter("isolated Docker daemon for rehearsal");
  const frontend = sourceDirectory(sourceRoot, "frontend"), env = cleanEnvironment(emptyConfig);
  requireContainerd(frontend, env);
  enter("cached image evidence for rehearsal");
  const images = await requireCachedImages({ ...binding, sourceRoot, evidence, frontend, env });
  for (const { key, local } of ARTIFACT_COMPONENTS) {
    run("docker", ["image", "tag", images[key], `lash-her-${local}:p1-local`], frontend, env);
  }
  enter("six-image application harness");
  const report = run(process.execPath, [join(frontend, "ops/platform/local-harness.mjs"), "--phase", "p2", "--docker-host", env.DOCKER_HOST], frontend, env);
  writeFileSync(fileFor(evidence, "container-harness.json"), report, { mode: 0o600, flag: "wx" });

  const origin = fileFor(evidence,retainedFixtureDir);
  const currentWriter = frontendWriterInventory(frontend);
  if (existsSync(origin)) {
    enter("retained PostgreSQL migration fixture");
    const dependencies = JSON.parse(readArtifactEvidence(fileFor(evidence,"frontend-migration-retained-dependencies.json")));
    const dependencyObservation = migrationFixtureDependenciesSha256(join(frontend,"node_modules"));
    assert.equal(dependencyObservation,dependencies.dependencyObservation);
    const artifactOrigin = fileFor(evidence,"frontend-migration-migration-origin.json");
    const signedSelection = existsSync(artifactOrigin) ? (await verifyMigrationSelectionFiles({evidence,sourceRoot,
      revision:binding.config.revisions.frontend,current:binding.config.frontendWorkflow,image:images.frontendMigration,trust:binding.trust})).binding : undefined;
    const verified = await verifyRetainedPrivateFixture({directory:origin,trust:binding.trust,sourceRoot,
      revisions:binding.config.revisions,signedSelection,migrationImageDigest:images.frontendMigration.split("@")[1],dependencyObservation});
    assert.equal(verified.fixtureProof.writerInventory.sourceManifestSha256,currentWriter.sourceManifestSha256);
    writeFileSync(fileFor(evidence,"frontend-migration-rehearsal.json"),JSON.stringify(verified.rehearsal)+"\n",{mode:0o600,flag:"wx"});
    process.stdout.write("Reused the signed isolated frontend migration rehearsal.\n");
  } else {
    enter("frontend PostgreSQL fixture build");
    const testImage = `lash-her-frontend-migration:private-postgres18-${process.env.GITHUB_RUN_ID}`;
    run("docker", ["build", "--builder", "default", "-f", "ops/platform/Dockerfile.frontend-migration-test",
      "--build-arg", "MIGRATION_IMAGE=lash-her-frontend-migration:p1-local", "-t", testImage, "ops/platform"], frontend, env);
    const fixtureImageDigest = () => run("docker", ["image", "inspect", "--format", "{{.Descriptor.digest}}", testImage],
      frontend, env).toString("utf8").trim();
    let observed;
    let fixtureSource = join(frontend, "src");
    try {
      fixtureSource = prepareMigrationFixtureSource(frontend, binding.config.revisions.frontend, env.RUNNER_TEMP);
      const fixtureDigest = fixtureImageDigest();
      assert.ok(isArtifactDigest(fixtureDigest));
      observed = { migrationImageDigest: images.frontendMigration.split("@")[1], fixtureImageDigest: fixtureDigest,
        installedDependenciesSha256: migrationFixtureDependenciesSha256(join(frontend, "node_modules")), sourceProjection: fixtureSourceProjection };
    } catch {
      enter("reusable frontend fixture input evidence unavailable");
    }
    const paths = ["ops/platform", "ops/staging/first-release.json", "drizzle", "node_modules", "src", "scripts", "tsconfig.json",
      "package.json", "contracts/api-integration/v1", "contracts/api-integration/p2-candidate", "contracts/api-integration/course-dispute-resolution.json",
      ...["routes.json", "assessment-attempt.mjs", "lesson-resume-position.mjs", "staging-owner-authoring.mjs",
        "staging-owner-authoring-fixture.json", "staging-review-community.mjs", "staging-review-notifications.mjs"].map(file => `ops/gateway/${file}`)];
    enter("frontend PostgreSQL migration fixture");
    const migration = runOwnedFrontendMigrationCommand("docker", ["run", "--rm", "--pull", "never", "--network", "none", "--read-only", "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges", "--memory", "1g", "--pids-limit", "256", "--shm-size", "256m",
      "--tmpfs", "/tmp:rw,nosuid,nodev,size=512m,mode=1777",
      "--env", `FRONTEND_MIGRATION_IMAGE_DIGEST=${images.frontendMigration.split("@")[1]}`,
      ...paths.flatMap(path => ["--mount", `type=bind,src=${path === "src" ? fixtureSource : join(frontend, path)},dst=/source/${path},readonly`]), testImage], frontend, env, enter);
    enter("frontend PostgreSQL migration fixture receipt");
    const result = JSON.parse(migration);
    assert.equal(result.status, "FRONTEND_MIGRATION_OWNED_POSTGRES_PASS");
    assert.equal(result.providerTouched, false);
    writeFileSync(fileFor(evidence, "frontend-migration-rehearsal.json"), migration, { mode: 0o600, flag: "wx" });
    if (observed) {
      assert.equal(fixtureImageDigest(), observed.fixtureImageDigest, "Fixture image changed during exercise");
      writeFileSync(fileFor(evidence, "frontend-migration-fixture-inputs.json"), JSON.stringify(observed) + "\n", { mode: 0o600, flag: "wx" });
    }
  }
  enter("mixed namespace rollback harness");
  const previous = verifyOfflineHistoricalManifest({ ...binding.config.predecessor, trust: binding.trust });
  const selected = fileFor(evidence, "recovery-selected.json"), predecessor = fileFor(evidence, "recovery-predecessor.json");
  writeFileSync(selected, JSON.stringify({ releaseId: `p1-${binding.qualificationWorkflow.runId}-1`, contractPhase: "p2",
    sources: binding.config.revisions, images }), { flag: "wx", mode: 0o600 });
  writeFileSync(predecessor, JSON.stringify({ releaseId: previous.releaseId, contractPhase: previous.contractPhase,
    images: Object.fromEntries(Object.entries(previous.artifacts).map(([key, entry]) => [key, entry.image])) }), { flag: "wx", mode: 0o600 });
  const recoveryReport = fileFor(evidence, "private-harness-compatibility.json");
  try {
    run(process.execPath, [join(frontend, "ops/platform/published-recovery-harness.mjs"), "--source-root", frontend,
      "--docker-host", env.DOCKER_HOST, "--candidate", selected, "--rollback-candidate", predecessor,
      "--output", recoveryReport, "--cached-only", "--private-images"], frontend, env);
  } catch (error) {
    // Only pass fixed checkpoint labels across the private fixture boundary.
    let checkpoint;
    try { checkpoint = recoveryHarnessFailureCheckpoint(JSON.parse(readArtifactEvidence(recoveryReport))); }
    catch { /* The harness may have exited before writing its receipt. */ }
    if (checkpoint) enter(`mixed namespace rollback harness: ${checkpoint}`);
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let stage = "operator inputs";
  const enter = next => { stage = next; };
  try {
    assert.equal(process.argv.length, 7);
    const [phase, input, sourceRoot, evidence, dockerConfig] = process.argv.slice(2);
    const qualificationWorkflow = privateSigningContext(process.env);
    const config = JSON.parse(readArtifactEvidence(input));
    const trust = Object.fromEntries(["public", "private"].map(kind => [kind,
      { bytes: readArtifactEvidence(config.roots[kind].path), sha256: config.roots[kind].sha256 }]));
    validateOfflineTrustRoots(trust);
    if (phase === "collect-and-pull") {
      await prepare({ config, sourceRoot, evidence, dockerConfig, qualificationWorkflow, trust, enter });
    } else {
      assert.equal(readdirSync(dockerConfig).length, 0, "An empty Docker configuration is required for qualification execution");
      const args = { sourceRoot, evidence, emptyConfig: dockerConfig, config, qualificationWorkflow, trust, enter };
      if (phase === "scan") await privateScans(args);
      else if (phase === "exercise") await privateHarness(args);
      else throw new Error("Unknown qualification step");
    }
    process.stdout.write(`Private qualification step passed (${phase})\n`);
  } catch {
    process.stderr.write(`Private qualification step refused (${stage})\n`);
    process.exitCode = 1;
  }
}
