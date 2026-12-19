import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ARTIFACT_COMPONENTS, artifactHash, artifactRepository } from "./artifact-build-inputs.mjs";
import { bindStagingCandidateProfile } from "./artifact-candidate.mjs";
import { selectCandidate, stagingInputs } from "./ephemeral-staging/candidate.mjs";
import { configureEphemeralHost, createEphemeralStack, templateHash } from "./ephemeral-staging/cloud.mjs";
import { checkCompose, composeOverride, startHost } from "./ephemeral-staging/host.mjs";
import { handoffContext, openHandoff, sealHandoff } from "./ephemeral-staging/handoff.mjs";
import { candidateArtifact, candidateEvent, creationPlan, readSettings, repository, resourceTypes, stackTags } from "./ephemeral-staging/policy.mjs";
import { assertDeployment, deployFrontend, verifyVercelProject } from "./ephemeral-staging/vercel.mjs";
import { exchangeVercelToken } from "./ephemeral-staging/vercel-oidc.mjs";
import { run as runStaging } from "./ephemeral-staging/run.mjs";
import { SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS, SOURCE_WORKFLOW } from "./source-policy.mjs";
import { sourceCiJobListing } from "./release-inputs.fixture.mjs";
import { VERCEL_PROJECT_BINDINGS } from "../../src/lib/env/application-environment.mjs";

const digest = char => char.repeat(64);
const commit = char => char.repeat(40);
const revisions = { frontend: commit("a"), course: commit("b"), community: commit("c") };
const settings = { version: 1, mode: "synthetic-only", account: "123456789012", region: "ca-central-1", ami: "ami-0123456789abcdef0",
  ssmDocumentHash: digest("e"), bucket: "lash-her-ephemeral-stage-synthetic", vercelTeamSlug: "isolated-team", vercelTeamId: "team_isolated",
  vercelProjectSlug: "lash-her-ephemeral-synthetic", vercelProjectId: "prj_isolated", vercelFunctionRegion: "iad1",
  vercelTarget: "dedicated-synthetic" };
const sameTeamSettings = { ...settings, vercelTeamSlug: "dardan-demiris-projects", vercelTeamId: VERCEL_PROJECT_BINDINGS.teamId,
  vercelProjectId: "prj_g0158c5rJJcTIkzxLefwE4oXBp6z" };
const template = new URL("./ephemeral-staging/stack.cfn.json", import.meta.url);
const templateBody = JSON.parse(readFileSync(template, "utf8"));
const identity = (name = "frontend") => ({ full_name: SOURCE_REPOSITORIES[name], id: Number(SOURCE_REPOSITORY_IDS[name]) });
const workflow = { repository, commit: revisions.frontend, ref: "refs/heads/main", runId: "3100", attempt: "2" };
const canonical = () => ({ id: 3100, run_attempt: 2, path: SOURCE_WORKFLOW, head_sha: revisions.frontend, head_branch: "main", event: "workflow_run",
  repository: identity(), head_repository: identity(), status: "completed", conclusion: "success", actor: { id: 8996309 },
  triggering_actor: { id: 8996309 }, updated_at: new Date().toISOString() });
const event = () => ({ action: "completed", repository: identity(), workflow_run: canonical() });
const artifact = {
  name: "platform-candidate-3100-2", id: 7000, size_in_bytes: 4096, expired: false,
  workflow_run: { id: 3100, head_sha: revisions.frontend, head_branch: "main", repository_id: Number(SOURCE_REPOSITORY_IDS.frontend),
    head_repository_id: Number(SOURCE_REPOSITORY_IDS.frontend) },
};
const list = item => ({ artifacts: item ? [item] : [], total_count: item ? 1 : 0 });
const resources = Object.entries(resourceTypes).map(([LogicalResourceId, ResourceType]) => ({ LogicalResourceId, ResourceType,
  PhysicalResourceId: LogicalResourceId === "Host" ? "i-0123456789abcdef0" : `owned-${LogicalResourceId}` }));
const dir = t => {
  const directory = mkdtempSync(join(tmpdir(), "ephemeral-staging-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};
const ids = Object.fromEntries(Object.keys(SOURCE_REPOSITORIES).map((name, index) => [name, 4101 + index]));
const ciBytes = Buffer.from("isolated CI fixture");

test("runner handoff ciphertext cannot be read or replayed outside the exact staging and candidate attempts", () => {
  const env = { GITHUB_RUN_ID: "5400", GITHUB_RUN_ATTEMPT: "1" }, selected = { workflow, candidateSha256: digest("d") };
  const context = handoffContext(env, selected), key = digest("c"), value = { receipt: "private host receipt" };
  const sealed = sealHandoff(value, key, context);
  assert.deepEqual(openHandoff(sealed, key, context), value);
  assert.ok(!sealed.includes(Buffer.from(value.receipt)));
  assert.throws(() => openHandoff(sealed, digest("b"), context));
  assert.throws(() => openHandoff(sealed, key, handoffContext({ ...env, GITHUB_RUN_ATTEMPT: "2" }, selected)));
  assert.throws(() => openHandoff(sealed, key, handoffContext(env, { ...selected, candidateSha256: digest("e") })));
  sealed[sealed.length - 1] ^= 1;
  assert.throws(() => openHandoff(sealed, key, context));
});

test("staging fails before provider work when its independent expiry is disabled", async t => {
  await assert.rejects(runStaging("provision", { GITHUB_REPOSITORY: repository, GITHUB_REPOSITORY_ID: SOURCE_REPOSITORY_IDS.frontend,
    GITHUB_REF: "refs/heads/main", RUNNER_TEMP: dir(t), EPHEMERAL_STAGING_ENABLED: "true" }), /expiry must be enabled/u);
});

function candidate() {
  const value = JSON.parse(readFileSync(new URL("./release.candidate.json", import.meta.url), "utf8"));
  Object.assign(value, { releaseId: "p1-3100-2", contractPhase: "p2", phase2ContractManifestSha256: artifactHash("contract"),
    contractManifestSha256: artifactHash("manifest"), phase2ContractRevisions: { course: commit("f"), community: commit("d"), enrollmentEvent: commit("d") },
    buildWorkflow: workflow, imageEvidenceVersion: 1,
    sources: Object.fromEntries(Object.entries(revisions).map(([name, sha]) => [name, {
      repository: `https://github.com/${SOURCE_REPOSITORIES[name]}.git`, repositoryId: SOURCE_REPOSITORY_IDS[name],
      commit: sha, ciRunId: String(ids[name]), ciAttempt: 1, ciEvent: "push", ciWorkflowSha256: artifactHash(ciBytes), requiredChecks: "passed",
    }])),
    sourceApproval: { mode: "trusted-main-ci", runId: "3100", runAttempt: 2, verifiedAt: new Date().toISOString(),
      trigger: { event: "workflow_run", source: "frontend", commit: revisions.frontend, ciRunId: "4101", ciAttempt: 1, actorGithubUserId: "8996309" } },
    integration: { state: "passed", reportSha256: artifactHash("harness"), frontendMigrationRehearsalSha256: artifactHash("rehearsal") },
    frontendMigration: { contractPhase: "p2", phase2ContractManifestSha256: artifactHash("contract") },
  });
  value.approval.releaseId = value.releaseId;
  for (const component of ARTIFACT_COMPONENTS) {
    const source = revisions[component.source];
    value.artifacts[component.key] = { image: `${artifactRepository(component)}@${artifactHash(component.key)}`, scan: "passed",
      sbomSha256: artifactHash("sbom"), provenanceSha256: artifactHash("provenance"), verificationSha256: artifactHash("verification"),
      builderProvenanceSha256: artifactHash("builder"), buildMode: "built", platform: "linux/amd64", buildInputsSha256: artifactHash("inputs"),
      selectedSourceCommit: source, producer: { sourceCommit: source, workflow } };
  }
  return bindStagingCandidateProfile(value, workflow.ref);
}

function verificationFixture(t, options = {}) {
  const calls = [];
  const url = `https://github.com/${repository}/actions/runs/3100/attempts/2`;
  const api = async path => {
    calls.push(path);
    if (path.endsWith("/actions/runs/3100")) return { ...canonical(), ...options.run };
    if (path.includes("/artifacts?")) return list(options.empty ? null : artifact);
    const name = Object.keys(revisions).find(key => path.startsWith(`/repos/${SOURCE_REPOSITORIES[key]}`));
    const repo = identity(name), sha = revisions[name];
    if (path.endsWith(SOURCE_REPOSITORIES[name])) return { ...repo, owner: { id: 8996309 }, private: name !== "frontend" };
    if (path.endsWith("branches/main")) return { name: "main", protected: true, commit: { sha: options.stale === name ? commit("f") : sha } };
    if (path.includes("workflows/ci.yml/runs?")) return { total_count: 1, workflow_runs: [{ ...canonical(), name: "CI", id: ids[name], head_sha: sha,
      event: "push", path: ".github/workflows/ci.yml", repository: repo, head_repository: repo,
      run_number: 1, run_attempt: options.newAttempt === name ? 2 : 1 }] };
    if (path.includes("/jobs?")) {
      const { jobs } = sourceCiJobListing(name, ids[name], sha);
      if (options.missingJob === name) jobs.pop();
      return { total_count: jobs.length, jobs };
    }
    if (path.includes("/contents/")) return { type: "file", encoding: "base64", size: ciBytes.length, content: ciBytes.toString("base64") };
    throw new Error(path);
  };
  const download = async (id, directory) => {
    assert.equal(id, 7000);
    writeFileSync(join(directory, "release.candidate.json"), JSON.stringify(options.mutate ? options.mutate(candidate()) : candidate()));
    writeFileSync(join(directory, "manifest-bundle.json"), "{}");
  };
  const execute = async (command, args) => {
    assert.equal(command, "gh");
    assert.ok(args.includes("--deny-self-hosted-runners"));
    assert.ok(args.includes(workflow.commit));
    assert.ok(args.includes(`${repository}/${SOURCE_WORKFLOW}`));
    return JSON.stringify([{ verificationResult: { signature: { certificate: {
      runInvocationURI: options.wrongSignature ? url.replace(/2$/u, "1") : url,
    } }, statement: { predicate: { runDetails: { metadata: { invocationId: url } } } } } }]);
  };
  return { calls, options: { api, directory: dir(t), commit: revisions.frontend, event: options.event ?? event(), download, execute } };
}

test("exact automatic run and attested candidate reverify all current source heads and CI", async t => {
  const fixture = verificationFixture(t);
  const selected = await selectCandidate(fixture.options);
  assert.equal(selected.candidate.releaseId, "p1-3100-2");
  assert.equal(selected.candidate.sources.course.commit, revisions.course);
  for (const repo of Object.values(SOURCE_REPOSITORIES)) {
    assert.equal(fixture.calls.filter(path => path === `/repos/${repo}/branches/main`).length, 3);
    assert.equal(fixture.calls.filter(path => path.startsWith(`/repos/${repo}/actions/runs/`) && path.includes("/jobs?")).length, 1);
  }
});

test("Course and Community dispatch candidates bind their new source revisions to the unchanged frontend head", async t => {
  for (const source of ["course", "community"]) {
    const run = { event: "repository_dispatch", actor: { id: 20000 } };
    const fixture = verificationFixture(t, { run, event: { ...event(), workflow_run: { ...canonical(), ...run } },
      mutate: value => {
        value.sourceApproval.trigger = { event: run.event, source, commit: revisions[source],
          ciRunId: String(ids[source]), ciAttempt: 1, actorGithubUserId: "20000" };
        return value;
      },
    });
    const { candidate: selected } = await selectCandidate(fixture.options);
    assert.equal(selected.sources.frontend.commit, revisions.frontend);
    assert.equal(selected.sources[source].commit, revisions[source]);
    assert.notEqual(selected.phase2ContractRevisions[source], revisions[source]);
  }
});

test("duplicate or skip runs stop before download and source resolution", async t => {
  const fixture = verificationFixture(t, { empty: true });
  assert.equal(await selectCandidate(fixture.options), null);
  assert.equal(fixture.calls.length, 2);
});

test("Dardan's manual fallback stages only with its exact legacy source receipt", async t => {
  const fixture = verificationFixture(t, { run: { event: "workflow_dispatch" },
    event: { ...event(), workflow_run: { ...canonical(), event: "workflow_dispatch" } },
    mutate: value => {
      value.sourceApproval = { ...value.sourceApproval, mode: "single-operator-dispatch", operatorGithubUserId: "8996309" };
      delete value.sourceApproval.trigger;
      for (const source of Object.values(value.sources)) delete source.ciEvent;
      return value;
    },
  });
  assert.equal((await selectCandidate(fixture.options)).candidate.sourceApproval.mode, "single-operator-dispatch");
});

test("reject untrusted event, stale or missing required CI, expired evidence and unbound signature", async t => {
  for (const [options, message] of [
    [{ run: { run_attempt: 3 } }, /trusted candidate run/],
    [{ run: { actor: { id: 11111 } } }, /actor differs/],
    [{ run: { updated_at: new Date(Date.now() - 4 * 3600_000).toISOString() } }, /Recent candidate run/],
    [{ stale: "course" }, /source head mismatch/],
    [{ newAttempt: "community" }, /community current CI run must pass/],
    [{ newAttempt: "frontend" }, /identity is no longer current/],
    [{ missingJob: "course" }, /required jobs/],
    [{ wrongSignature: true }, /Exact artifact workflow run and attempt/],
    [{ mutate: value => ({ ...value, releaseId: "p1-3100-1" }) }, /qualified staging candidate/],
  ]) await assert.rejects(selectCandidate(verificationFixture(t, options).options), message);
  assert.throws(() => candidateEvent({ ...event(), action: "requested" }, revisions.frontend), /notification/);
  assert.throws(() => candidateEvent({ ...event(), workflow_run: { ...canonical(), event: "workflow_dispatch",
    triggering_actor: { id: 11111 } } }, revisions.frontend), /trusted/);
  assert.throws(() => candidateEvent({ ...event(), workflow_run: { ...canonical(), head_repository: identity("course") } }, revisions.frontend), /trusted/);
  assert.throws(() => candidateArtifact(list({ ...artifact, expired: true }), workflow), /artifact/);
  assert.throws(() => candidateArtifact(list({ ...artifact, workflow_run: { ...artifact.workflow_run, id: 3200 } }), workflow), /artifact/);
  assert.throws(() => stagingInputs({}), /disabled/);
  assert.throws(() => readSettings(JSON.stringify({ ...settings, vercelTeamId: VERCEL_PROJECT_BINDINGS.teamId })), /approved Vercel staging identity/u);
  assert.deepEqual(readSettings(JSON.stringify(settings)), settings);
  assert.deepEqual(readSettings(JSON.stringify(sameTeamSettings)), sameTeamSettings);
  for (const change of [{ vercelProjectId: "prj_other" }, { vercelProjectId: VERCEL_PROJECT_BINDINGS.productionProjectId },
    { vercelProjectId: VERCEL_PROJECT_BINDINGS.stagingProjectId }, { vercelProjectSlug: "lash-her-ephemeral-other" },
    { vercelTeamSlug: "other-team" }, { vercelTeamId: "team_other" }, { vercelTarget: "reviewed-staging" }]) {
    assert.throws(() => readSettings(JSON.stringify({ ...sameTeamSettings, ...change })), /approved Vercel staging identity/u);
  }
  const reviewedSettings = { ...settings, vercelTarget: "reviewed-staging",
    vercelTeamId: VERCEL_PROJECT_BINDINGS.teamId, vercelProjectId: VERCEL_PROJECT_BINDINGS.stagingProjectId };
  assert.deepEqual(readSettings(JSON.stringify(reviewedSettings)), reviewedSettings);
  assert.throws(() => readSettings(JSON.stringify({ ...reviewedSettings, vercelProjectId: VERCEL_PROJECT_BINDINGS.productionProjectId })),
    /approved Vercel staging identity/u);
});

function cloudFixture(now = new Date()) {
  const plan = creationPlan(workflow, digest("d"), templateHash(templateBody), now);
  const name = `lash-her-ephemeral-${plan.releaseId}-${plan.launchNonce}`;
  const stack = { StackName: name, StackId: `arn:aws:cloudformation:${settings.region}:${settings.account}:stack/${name}/00000000-aaaa-bbbb-cccc-000000000000`,
    StackStatus: "CREATE_COMPLETE", RoleARN: `arn:aws:iam::${settings.account}:role/lash-her-ephemeral-stack`,
    CreationTime: now.toISOString(), EnableTerminationProtection: false,
    Tags: Object.entries(stackTags(plan)).map(([Key, Value]) => ({ Key, Value })),
    Outputs: [{ OutputKey: "GatewayIp", OutputValue: "192.0.2.1" }, { OutputKey: "InstanceId", OutputValue: "i-0123456789abcdef0" }],
  };
  return { plan, stack };
}

test("provisioning writes immutable launch evidence before stack creation and checks the owned host", async t => {
  const fixture = cloudFixture(), calls = [];
  const aws = async (service, operation, args) => {
    calls.push(operation);
    switch (operation) {
      case "get-caller-identity": return { Account: settings.account, Arn: `arn:aws:sts::${settings.account}:assumed-role/lash-her-ephemeral-provision/test` };
      case "list-stacks": return { StackSummaries: [] };
      case "describe-stacks": return args.includes(fixture.stack.StackId) ? { Stacks: [fixture.stack] } : null;
      case "put-object": assert.deepEqual(args.slice(6, 8), ["--if-none-match", "*"]); return {};
      case "create-stack": {
        const request = JSON.parse(readFileSync(args[1].slice(7), "utf8"));
        assert.deepEqual(request.ResourceTypes, [...new Set(Object.values(resourceTypes))]);
        assert.equal(request.OnFailure, "ROLLBACK");
        assert.ok(request.Parameters.some(row => row.ParameterKey === "ExpiresEpoch"));
        assert.equal(request.ClientRequestToken, `launch-${fixture.plan.launchNonce}`);
        return { StackId: fixture.stack.StackId };
      }
      case "list-stack-resources": return { StackResourceSummaries: resources };
      default: throw new Error(`${service}/${operation}`);
    }
  };
  const host = await createEphemeralStack({ aws, settings, ...fixture, template, directory: dir(t), fresh: async () => calls.push("fresh") });
  assert.equal(host.stackId, fixture.stack.StackId);
  assert.deepEqual(calls, ["get-caller-identity", "list-stacks", "fresh", "put-object", "fresh", "create-stack", "put-object",
    "describe-stacks", "list-stack-resources"]);
});

test("bootstrap pins packet and SSM document and requires the matching host receipt", async t => {
  const { plan } = cloudFixture(), packet = join(dir(t), "packet.tar");
  writeFileSync(packet, "archive fixture");
  const host = { instanceId: "i-0123456789abcdef0", gatewayIp: "192.0.2.1" };
  const commandId = "00000000-aaaa-bbbb-cccc-000000000000";
  const receipt = { releaseId: plan.releaseId, candidateSha256: plan.candidateSha256, gatewayIp: host.gatewayIp };
  let wrong = false;
  const aws = async (_service, operation, args) => {
    switch (operation) {
      case "put-object": assert.match(args[3], /^bootstrap\/p1-3100-2\/[a-f0-9]{64}\.tar$/u); return {};
      case "describe-instance-information": return { InstanceInformationList: [{ InstanceId: host.instanceId, PingStatus: "Online" }] };
      case "send-command": assert.ok(args.includes(settings.ssmDocumentHash)); return { Command: { CommandId: commandId } };
      case "get-command-invocation": return { InstanceId: host.instanceId, CommandId: commandId, Status: "Success",
        DocumentName: "lash-her-ephemeral-bootstrap-v1", DocumentVersion: "1", ResponseCode: 0,
        StandardOutputContent: JSON.stringify({ ...receipt, ...(wrong ? { gatewayIp: "192.0.2.4" } : {}) }) };
      default: throw new Error(operation);
    }
  };
  assert.deepEqual(await configureEphemeralHost({ aws, settings, plan, host, packet }), receipt);
  wrong = true;
  await assert.rejects(configureEphemeralHost({ aws, settings, plan, host, packet }), /another release/);
});

test("provider template creates the small dedicated host with only mTLS ingress and a persistent local deadline", () => {
  const { Resources, Metadata } = templateBody;
  assert.equal(Metadata.AWSToolsMetrics.AWSAgentToolkit, "aws-cloudformation@3");
  assert.deepEqual(Object.fromEntries(Object.entries(Resources).map(([name, resource]) => [name, resource.Type])), resourceTypes);
  assert.deepEqual(Resources.Firewall.Properties.SecurityGroupIngress.map(ingress => [ingress.FromPort, ingress.ToPort, ingress.CidrIp]),
    [[443, 443, "0.0.0.0/0"]]);
  const host = Resources.Host.Properties;
  assert.equal(host.MetadataOptions.HttpTokens, "required");
  assert.equal(host.MetadataOptions.HttpPutResponseHopLimit, 1);
  assert.equal(host.BlockDeviceMappings[0].Ebs.Encrypted, true);
  assert.equal(host.BlockDeviceMappings[0].Ebs.DeleteOnTermination, true);
  assert.equal(host.BlockDeviceMappings[0].Ebs.VolumeSize, 30);
  assert.equal(host.InstanceType, "t3.large");
  assert.match(host.UserData["Fn::Base64"]["Fn::Sub"], /Persistent=true/u);
});

function renderedCompose(directory, images) {
  const override = composeOverride();
  for (const service of Object.keys(override.services)) writeFileSync(join(directory, `${service}.env`), "OWNED_SYNTHETIC=1\n");
  const compose = join(directory, "compose.yaml"), overlay = join(directory, "override.json");
  writeFileSync(compose, readFileSync(new URL("./compose.yaml", import.meta.url)));
  writeFileSync(overlay, JSON.stringify(override));
  return JSON.parse(execFileSync("docker", ["compose", "--profile", "migration-inspection", "-f", compose, "-f", overlay,
    "config", "--format", "json"], { env: {
    PATH: process.env.PATH, HOME: process.env.HOME, APP_ENV: "staging", RELEASE_DIR: directory, GATEWAY_IMAGE: images.gateway,
    COURSE_RUNTIME_IMAGE: images.courseRuntime, COURSE_MIGRATION_IMAGE: images.courseMigration,
    COMMUNITY_RUNTIME_IMAGE: images.communityRuntime, COMMUNITY_MIGRATION_IMAGE: images.communityMigration,
  } }));
}

test("real Compose config exposes only the gateway and refuses cross-database or changed image wiring", t => {
  if (spawnSync("docker", ["compose", "version"], { stdio: "ignore" }).status !== 0) return t.skip("Compose CLI unavailable");
  const value = candidate(), images = Object.fromEntries(Object.entries(value.artifacts).map(([key, item]) => [key, item.image]));
  const config = renderedCompose(dir(t), images);
  checkCompose(config, images);
  for (const name of ["course", "community", "frontend"]) {
    assert.deepEqual(config.services[`${name}-db`].healthcheck.test.slice(0, 4), ["CMD", "pg_isready", "-h", "127.0.0.1"]);
  }
  const wrongImage = structuredClone(config);
  wrongImage.services["course-api"].image = images.communityRuntime;
  assert.throws(() => checkCompose(wrongImage, images), /image plan/);
  config.services["course-api"].networks.community_database = {};
  assert.throws(() => checkCompose(config, images), /network/);
});

for (const [acceptance, nativeMigrations, nativeOperators = false] of [[false, false], [true, false], [true, true], [true, true, true]]) test(
  `host prepares all six verified images and three isolated migrations (acceptance=${acceptance}, native=${nativeMigrations}, operators=${nativeOperators})`, t => {
  if (spawnSync("docker", ["compose", "version"], { stdio: "ignore" }).status !== 0) return t.skip("Compose CLI unavailable");
  const value = candidate(), artifacts = Object.fromEntries(ARTIFACT_COMPONENTS.map(({ key, source }) => [key, {
    image: value.artifacts[key].image, source: revisions[source], sourceRepository: `https://github.com/${SOURCE_REPOSITORIES[source]}.git`,
  }]));
  const input = { ...cloudFixture().plan, frontendCommit: revisions.frontend, artifacts, gatewayIp: "192.0.2.1", settings, acceptance, nativeMigrations,
    nativeOperators, ...(nativeOperators ? { operatorContext: { releaseId: cloudFixture().plan.releaseId, sources: value.sources } } : {}),
    ...(acceptance ? { acceptanceSigning: { learner: "1".repeat(64), member: "2".repeat(64) } } : {}),
    clientRequest: "-----BEGIN CERTIFICATE REQUEST-----\nYQ==\n-----END CERTIFICATE REQUEST-----\n" };
  const base = dir(t), calls = [], owners = [];
  mkdirSync(join(base, "source/ops/platform/harness"), { recursive: true });
  mkdirSync(join(base, "source/ops/platform/ephemeral-staging"), { recursive: true });
  writeFileSync(join(base, "source/ops/platform/compose.yaml"), readFileSync(new URL("./compose.yaml", import.meta.url)));
  const migrationScripts = ["source/ops/platform/harness/owned-image-migrate.mjs", "source/ops/platform/ephemeral-staging/frontend-fixture.mjs",
    "source/ops/platform/ephemeral-staging/native-migration.mjs", ...(nativeOperators ? ["source/ops/platform/source-policy.mjs",
      ...["job", "reference", "runner"].map(part => `source/ops/platform/ephemeral-staging/native-operator-${part}.mjs`)] : [])];
  for (const name of migrationScripts) writeFileSync(join(base, name), "// owned fixture\n", { mode: 0o600 });
  const document = JSON.parse(readFileSync(new URL("./ephemeral-staging/bootstrap.ssm.json", import.meta.url)));
  const prepare = document.mainSteps[0].inputs.runCommand.filter(line => line.startsWith("chmod 0644 ") || line.startsWith("if test -f source/")).join("\n");
  execFileSync("bash", ["-c", `umask 077\n${prepare}`], { cwd: base });
  const execute = (program, args, options) => {
    if (program === "openssl") {
      for (const flag of ["-out", "-keyout"]) {
        const index = args.indexOf(flag);
        if (index >= 0) writeFileSync(join(options.cwd, args[index + 1]), "mocked certificate output", { mode: 0o600 });
      }
      return "";
    }
    if (args[0] === "image") {
      const image = args.at(-1), artifact = Object.values(artifacts).find(value => value.image === image);
      calls.push(["inspect", image]);
      return JSON.stringify([{ Os: "linux", Architecture: "amd64", RepoDigests: [image],
        Config: { Labels: { "com.lashher.source.repository": artifact.sourceRepository, "com.lashher.source.revision": artifact.source } } }]);
    }
    if (args[0] === "run") {
      const network = args[args.indexOf("--network") + 1], name = network.split("_").at(-2);
      const envFile = args[args.indexOf("--env-file") + 1];
      assert.equal(statSync(envFile).mode & 0o777, 0o600);
      calls.push(["migrate", name]);
      if (nativeOperators) {
        const env = readFileSync(envFile, "utf8");
        assert.match(env, new RegExp(`@postgres\\.fixture\\.internal:5432/lash_her_${name}_p1_test\\?sslmode=verify-full`, "u"));
        assert.match(env, new RegExp(`@postgres\\.fixture\\.internal:5432/lash_her_${name}_p1_native_ref\\?sslmode=verify-full`, "u"));
        assert.equal(args.at(-1), "/app/operator-src/ephemeral-staging/native-operator-runner.mjs");
        assert.ok(args.includes("65532:65532"));
        const scope = join(base, "state/native-operators", name);
        assert.equal(statSync(join(scope, "input/operator.json")).mode & 0o777, 0o400);
        assert.match(readFileSync(join(scope, "input/operator.json"), "utf8"), /"marker":"[a-f0-9]{32}"/u);
        assert.equal(statSync(join(scope, "output")).mode & 0o777, 0o700);
        assert.equal(statSync(join(base, "source/ops/platform/ephemeral-staging/native-operator-runner.mjs")).mode & 0o777, 0o644);
        return JSON.stringify({ status: "OWNED_PUBLISHED_SQL_APPLIED_ONCE", database: `lash_her_${name}_p1_test`, applied: 1,
          native: { status: "native-disposable-verified", schemaBaselineSha256: "a".repeat(64) },
          operatorReceipts: { version: 1, databaseSha256: "b".repeat(64), terminalSha256: "c".repeat(64), schemaBaselineSha256: "a".repeat(64) } });
      }
      assert.match(readFileSync(envFile, "utf8"), new RegExp(`@postgres:5432/lash_her_${name}_p1_test\\?sslmode=disable`, "u"));
      assert.match(readFileSync(envFile, "utf8"), new RegExp(`postgresql://${nativeMigrations ? "fixture_migration" : "postgres"}:`, "u"));
      const mount = args[args.indexOf("--mount") + 1];
      const script = /^type=bind,source=(.*),target=\/app\/fixture\.mjs,readonly$/u.exec(mount)?.[1];
      assert.equal(statSync(script).mode & 0o777, 0o644);
      if (nativeMigrations) assert.ok(script.endsWith("/native-migration.mjs"));
      return JSON.stringify({ status: "OWNED_PUBLISHED_SQL_APPLIED_ONCE", database: `lash_her_${name}_p1_test`, applied: 1,
        ...(nativeMigrations ? { native: { status: "native-disposable-verified" } } : {}) });
    }
    if (args.includes("config")) {
      assert.ok(args.includes(join(base, "source/ops/platform/compose.yaml")));
      assert.ok(args.includes(join(base, "state/compose.override.json")));
      const result = execFileSync("docker", args, { ...options, env: { ...options.env, HOME: process.env.HOME }, encoding: "utf8" });
      if (nativeOperators) for (const name of ["frontend", "course", "community"]) {
        const db = JSON.parse(result).services[`${name}-db`];
        assert.deepEqual(db.networks[`${name}_database`].aliases, ["postgres", "postgres.fixture.internal"]);
        assert.ok(db.command.includes("ssl=on"));
        assert.deepEqual(db.volumes.map(({ source, target, read_only }) => [source, target, read_only]),
          [[join(base, `state/tls/${name}-db`), "/owned/tls", true]]);
      }
      return result;
    }
    if (args.includes("up")) calls.push(["up", args.includes("gateway") ? "gateway" :
      args.includes("--force-recreate") ? "workers" : "databases"]);
    if (args.includes("psql")) {
      if (args.at(-1).includes("NOT rolcanlogin")) return "1";
      if (args.at(-1).startsWith("INSERT INTO users")) calls.push(["seed", "learner"]);
      if (args.at(-1).startsWith("INSERT INTO community_spaces")) calls.push(["seed", "space"]);
    }
    if (args.at(-2) === "-e" && args.at(-1).includes("/ready")) calls.push(["ready", args.at(-4)]);
    return "";
  };
  const options = { execute, setOwner: (...args) => owners.push(args) };
  const umask = process.umask(0o077);
  let receipt;
  try { receipt = startHost(base, input, options); }
  finally { process.umask(umask); }
  assert.equal(receipt.gatewayIp, input.gatewayIp);
  assert.equal(owners.length, nativeOperators ? 16 : acceptance ? 4 : 3);
  assert.ok(owners.slice(0, 3).every(([, uid, gid]) => uid === 65532 && gid === 65532));
  const config = join(base, "state", "gateway.json");
  assert.equal(statSync(config).mode & 0o777, acceptance ? 0o640 : 0o644);
  assert.equal(statSync(join(base, "state", "tls", "gateway", "cert.pem")).mode & 0o777, 0o644);
  assert.equal(statSync(join(base, "state", "admission")).mode & 0o777, 0o755);
  assert.equal(statSync(join(base, "state", "course-api.env")).mode & 0o777, 0o600);
  const expectedWorkers = ["course-publisher", "course-snapshot", "course-media", "course-export-cleanup", "community-worker"];
  const beforeReady = [...Object.values(artifacts).map(artifact => ["inspect", artifact.image]),
    ["up", "databases"], ["migrate", "course"], ["migrate", "community"], ["migrate", "frontend"]];
  if (acceptance) {
    assert.deepEqual(owners[nativeOperators ? 6 : 3], [config, 0, 65532]);
    assert.deepEqual(receipt.acceptance.workers, expectedWorkers);
    assert.equal(receipt.acceptance.migrations.community.image, artifacts.communityMigration.image);
    if (nativeMigrations) assert.equal(receipt.acceptance.migrations.community.native.migrationLoginClosed, true);
    if (nativeOperators) assert.equal(receipt.acceptance.migrations.community.operatorReceipts.terminalSha256, "c".repeat(64));
    const scope = JSON.parse(readFileSync(config, "utf8")).ephemeralAcceptance;
    assert.equal(scope.courseId, receipt.acceptance.courseId);
    assert.match(readFileSync(join(base, "state", "community-api.env"), "utf8"), new RegExp(scope.memberKey, "u"));
    assert.ok(!JSON.stringify(receipt).includes(scope.memberKey));
    beforeReady.push(["seed", "learner"], ["seed", "space"]);
  } else {
    assert.equal(receipt.acceptance, undefined);
    assert.equal(JSON.parse(readFileSync(config, "utf8")).ephemeralAcceptance, undefined);
  }
  assert.deepEqual(calls, [...beforeReady, ["up", "gateway"], ...(nativeMigrations ? [["up", "workers"]] : []),
    ...(acceptance ? expectedWorkers.map(worker => ["ready", worker]) : [])]);
  assert.throws(() => startHost(base, input, options), /EEXIST/);
});

test("Vercel requires a protected, isolated STAGED Next.js deployment and application read", async () => {
  const settings = sameTeamSettings;
  const identity = { releaseId: "p1-3100-2", launchNonce: "b".repeat(32), frontendCommit: revisions.frontend,
    candidateSha256: digest("d"), slug: "fixture-00000000-aaaa-bbbb-cccc-000000000000",
    expiresAt: new Date(Date.now() + 600_000).toISOString() };
  const metadata = { ephemeralRelease: identity.releaseId, ephemeralLaunch: identity.launchNonce,
    frontendCommit: identity.frontendCommit, candidateSha256: identity.candidateSha256 };
  const deployment = { id: "dpl_isolated", url: "isolated-release.vercel.app", name: settings.vercelProjectSlug,
    projectId: settings.vercelProjectId, ownerId: settings.vercelTeamId, source: "cli", public: false,
    readyState: "READY", readySubstate: "STAGED", target: "production", meta: metadata, createdAt: Date.now(),
    alias: [], aliasAssigned: false, regions: ["iad1"], env: ["EPHEMERAL_TLS_CLIENT_KEY", "VERCEL", "NEXT_PUBLIC_VERCEL", "VERCEL_ENV"] };
  const project = { id: settings.vercelProjectId, accountId: settings.vercelTeamId, name: settings.vercelProjectSlug,
    autoAssignCustomDomains: false, autoExposeSystemEnvs: true, oidcTokenConfig: { issuerMode: "team", enabled: true },
    ssoProtection: { deploymentType: "all_except_custom_domains" } };
  let fault;
  let projectInventory = [], sharedInventory = { data: [], pagination: { count: 0, next: null, prev: null } };
  let exchanges = 0;
  const operations = [];
  const opts = { directory: "/tmp/fixture", settings, identity, token: "mock-token", bypass: "mock-bypass",
    accessToken: async () => { operations.push("exchange"); return `mock-token-${++exchanges}`; },
    clientKey: "mock-client-key", cli: "/tmp/mock-vercel", fresh: async () => {}, checkBuild: () => {},
    execute: async (_cli, args, options) => {
      assert.equal(options.env.VERCEL_ORG_ID, settings.vercelTeamId);
      assert.equal(options.env.VERCEL_PROJECT_ID, settings.vercelProjectId);

      operations.push(args[0]);
      if (args[0] === "build") {
        for (const key of ["EPHEMERAL_TLS_CLIENT_KEY", "VERCEL_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"]) {
          assert.equal(options.env[key], undefined);
        }
        return {};
      }
      assert.equal(options.env.VERCEL_TOKEN, `mock-token-${exchanges}`);
      assert.ok(args.includes("--prebuilt") && args.includes("--prod") && args.includes("--skip-domain"));
      assert.equal(args[args.indexOf("--scope") + 1], "dardan-demiris-projects");
      assert.equal(options.env.EPHEMERAL_TLS_CLIENT_KEY, "mock-client-key");
      return { stdout: `https://${deployment.url}\n` };
    },
    fetch: async (input, init) => {
      const url = new URL(input);
      if (url.hostname === "api.vercel.com") {
        assert.equal(url.searchParams.get("teamId"), settings.vercelTeamId);
        if (url.pathname === "/v1/env") {
          assert.equal(url.searchParams.get("projectId"), settings.vercelProjectId);
          return Response.json(fault === "shared" ? { data: [{ key: "UNSAFE" }], pagination: { count: 1, next: null } } : sharedInventory);
        }
        if (url.pathname.endsWith("/env")) {
          assert.equal(url.pathname, `/v10/projects/${settings.vercelProjectId}/env`);
          assert.equal(url.searchParams.get("decrypt"), "false");
          return Response.json(fault === "inherit" ? [{ key: "UNSAFE" }] : projectInventory);
        }
        if (url.pathname.includes("/projects/")) return Response.json({
          ...project,
          ...(fault === "no-protection" ? { ssoProtection: null } : {}),
          ...(fault === "wrong-oidc" ? { oidcTokenConfig: { issuerMode: "global", enabled: true } } : {}),
          ...(fault === "disabled-oidc" ? { oidcTokenConfig: { issuerMode: "team", enabled: false } } : {}),
          ...(fault === "git-linked" ? { link: { type: "github" } } : {}),
          ...(fault === "other-project" ? { id: VERCEL_PROJECT_BINDINGS.stagingProjectId } : {}),
        });
        return Response.json(deployment);
      }
      if (!init.headers) return new Response(null, { status: fault === "anonymous" ? 200 : 401 });
      assert.equal(init.headers["x-vercel-protection-bypass"], "mock-bypass");
      if (url.pathname === "/") return new Response(fault === "probe-only" ? "fixture probe" : "<main>Skip to main content</main>");
      if (url.pathname.startsWith("/courses/")) return new Response(`<h1>Ephemeral course ${identity.releaseId}</h1>`);
      if (url.pathname.endsWith("/probe")) return Response.json({ ...identity, status: "gateway-probe-passed" });
      return Response.json({ ...identity, status: "app-read-passed", deploymentId: fault === "wrong-app" ? "dpl_other" : deployment.id });
    },
  };
  assert.equal((await deployFrontend(opts)).url, `https://${deployment.url}`);
  assert.deepEqual(operations, ["exchange", "build", "exchange", "deploy", "exchange"]);
  for (fault of ["anonymous", "probe-only", "wrong-app"]) await assert.rejects(deployFrontend(opts), /Anonymous|storefront|another release/u);
  for (fault of ["inherit", "shared", "no-protection", "wrong-oidc", "disabled-oidc", "git-linked", "other-project"]) {
    await assert.rejects(verifyVercelProject(opts), /inherited|protection/u);
  }
  await assert.rejects(verifyVercelProject({ ...opts,
    settings: { ...settings, vercelProjectId: VERCEL_PROJECT_BINDINGS.productionProjectId },
    fetch: () => assert.fail("An unapproved target must stop before provider access") }), /approved Vercel staging identity/u);
  fault = undefined;
  for (projectInventory of [[], { envs: [] }, { envs: [], hiddenProductionEnvCount: 0 },
    { envs: [], hiddenProductionEnvCount: 0, pagination: { count: 0, next: null, prev: null } }]) {
    assert.equal(typeof await verifyVercelProject(opts), "function");
  }
  for (projectInventory of [null, {}, { envs: [{ key: "UNSAFE" }] }, { envs: [], data: [{ key: "UNSAFE" }] },
    { envs: [], hiddenProductionEnvCount: 1 }, { envs: [], hiddenProductionEnvCount: "0" },
    { envs: [], hiddenProductionEnvCount: false }, { envs: [], hiddenProductionEnvCount: null },
    { envs: [{ key: "UNSAFE" }], hiddenProductionEnvCount: 0 },
    { envs: [], truncated: true }, { envs: [], pagination: { count: 0 } },
    { envs: [], pagination: { count: 0, next: 12 } }, { envs: [], pagination: { count: 0, next: null, prev: 3 } }]) {
    await assert.rejects(verifyVercelProject(opts), /inherited/u);
  }
  projectInventory = [];
  for (sharedInventory of [{ data: [] }, { data: [], envs: [{ key: "UNSAFE" }], pagination: { count: 0, next: null } },
    { data: [], hiddenProductionEnvCount: 0, pagination: { count: 0, next: null, prev: null } },
    { data: [], pagination: { count: 0, next: "12" } }, { data: [], pagination: { count: 1, next: null } }]) {
    await assert.rejects(verifyVercelProject(opts), /inherited/u);
  }
  for (const altered of [{ ownerId: "team_foreign" }, { aliasAssigned: true }, { alias: ["stage.example.org"] },
    { readySubstate: "ROLLING" }, { readySubstate: undefined }, { readySubstate: "PROMOTED" },
    { env: ["EPHEMERAL_TLS_CLIENT_KEY", "DATABASE_URL"] }]) {
    assert.throws(() => assertDeployment({ ...deployment, ...altered }, settings, identity, deployment.url, Date.now()), /unaliased/u);
  }
});


test("Vercel workload identity exchanges only the exact workflow, environment and synthetic project", async () => {
  const repo = "princessdardan/lash-her-frontend", sha = "1".repeat(40), ref = "refs/heads/main";
  const workflow = `${repo}/.github/workflows/ephemeral-staging.yml@${ref}`;
  const settings = { vercelTarget: "dedicated-synthetic", vercelTeamId: VERCEL_PROJECT_BINDINGS.teamId,
    vercelTeamSlug: "dardan-demiris-projects", vercelProjectId: "prj_g0158c5rJJcTIkzxLefwE4oXBp6z", vercelProjectSlug: "lash-her-ephemeral-synthetic" };
  const env = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_ID: "1114139712",
    GITHUB_REPOSITORY_OWNER_ID: "8996309", GITHUB_EVENT_NAME: "workflow_run", GITHUB_REF: ref, GITHUB_WORKFLOW_REF: workflow,
    GITHUB_SHA: sha, GITHUB_RUN_ID: "41", GITHUB_RUN_ATTEMPT: "1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-request-token",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://pipeline.actions.githubusercontent.com/oidctoken?api-version=2.0" };
  const now = 1_800_000_000_000;
  const token = "fixture-vercel-token";
  for (const [purpose, environment] of [["deploy", "ephemeral-staging-vercel"], ["acceptance", "ephemeral-staging-acceptance"]]) {
    const claims = { iss: "https://token.actions.githubusercontent.com", aud: "https://github.com/princessdardan",
      repository: repo, repository_id: "1114139712", repository_owner_id: "8996309", ref, workflow_ref: workflow,
      environment, sub: `repo:${repo}:environment:${environment}`, sha, run_id: "41", run_attempt: "1", exp: now / 1000 + 180 };
    const masked = [], calls = [];
    const jwt = claims => "e30." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".fixture";
    const fetcher = (localClaims, result = {}) => async (input, request) => {
      const url = new URL(input);
      calls.push(url.hostname);
      assert.equal(request.redirect, "error");
      if (url.hostname === "pipeline.actions.githubusercontent.com") {
        assert.equal(url.searchParams.get("audience"), claims.aud);
        assert.equal(url.searchParams.get("api-version"), "2.0");
        assert.equal(request.headers.authorization, "Bearer fixture-request-token");
        return Response.json({ value: jwt(localClaims) });
      }
      assert.equal(url.href, "https://api.vercel.com/login/oauth/token");
      assert.equal(request.method, "POST");
      assert.equal(request.body.get("client_id"), "cl_HYyOPBNtFMfHhaUn9L4QPfTZz6TP47bp");
      assert.equal(request.body.get("team_id_or_slug"), settings.vercelTeamId);
      assert.equal(request.body.get("subject_token"), jwt(localClaims));
      return Response.json({ access_token: token, token_type: "Bearer", expires_in: 600, ...result });
    };
    const options = { env, settings, purpose, now: () => now, mask: value => masked.push(value), fetch: fetcher(claims) };
    assert.equal(await exchangeVercelToken(options), token);
    assert.deepEqual(calls.splice(0), ["pipeline.actions.githubusercontent.com", "api.vercel.com"]);
    assert.deepEqual(masked.splice(0), [jwt(claims), token]);
    for (const change of [{ aud: "wrong" }, { environment: "release-production" }, { sub: "repo:fork" }, { sha: "0".repeat(40) },
      { workflow_ref: workflow.replace("main", "feature") }, { run_attempt: "2" }, { exp: now / 1000 }]) {
      await assert.rejects(exchangeVercelToken({ ...options, fetch: fetcher({ ...claims, ...change }) }), /identity exchange refused/u);
      assert.deepEqual(calls.splice(0), ["pipeline.actions.githubusercontent.com"]);
      assert.deepEqual(masked, []);
    }
    for (const change of [{ expires_in: 1 }, { expires_in: 3600 }, { access_token: "fixture-token\n::error::bad" }, { token_type: "wrong" }]) {
      await assert.rejects(exchangeVercelToken({ ...options, fetch: fetcher(claims, change) }), /identity exchange refused/u);
      assert.deepEqual(calls.splice(0), ["pipeline.actions.githubusercontent.com", "api.vercel.com"]);
      assert.deepEqual(masked.splice(0), [jwt(claims)]);
    }
    for (const invalid of [{ ...options, settings: { ...settings, vercelProjectId: VERCEL_PROJECT_BINDINGS.productionProjectId } },
      { ...options, env: { ...env, GITHUB_EVENT_NAME: "pull_request" } },
      { ...options, env: { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: "https://malicious.example/oidctoken" } }]) {
      await assert.rejects(exchangeVercelToken(invalid), /identity exchange refused/u);
      assert.deepEqual(calls, []);
    }
  }
});
