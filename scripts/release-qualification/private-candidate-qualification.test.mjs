import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { inspectSourceRevisions } from "../../ops/platform/release-inputs.mjs";
import { sourceFixture } from "../../ops/platform/release-inputs.fixture.mjs";
import { privateSigningContext } from "./sign-private-candidate.mjs";
import { qualificationDockerHost } from "./run-private-qualification.mjs";
import { PRIVATE_QUALIFICATION_WORKFLOW, SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS } from "../../ops/platform/source-policy.mjs";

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
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  const job = workflow.jobs.build;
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
  assert.match(verify.run, /^bash ops\/platform\/qualify-isolated-runtime\.sh/u);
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
