import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { artifactHash, isArtifactDigest, isReviewedNativeRecipe } from "../../ops/platform/artifact-build-inputs.mjs";
import { isRevision, PRIVATE_FRONTEND_WORKFLOW, SOURCE_REPOSITORIES } from "../../ops/platform/source-policy.mjs";
import { frontendProducerWorkflow } from "./automatic-private-release.mjs";

const repo = SOURCE_REPOSITORIES.frontend;
const ref = "refs/heads/main";
const inputPaths = [
  "ops/gateway", "contracts/api-integration", ".github/workflows/ci.yml", PRIVATE_FRONTEND_WORKFLOW,
  "ops/platform/artifact-build-inputs.mjs", "ops/platform/artifact-candidate.mjs", "ops/platform/release.mjs",
  "ops/platform/source-policy.mjs", "ops/platform/prewarm-candidate-runtime.mjs", "ops/platform/qualify-isolated-runtime.sh",
  "ops/platform/frontend-migration-deps/package.json", "ops/platform/frontend-migration-deps/package-lock.json",
  "scripts/ci-image-inputs.mjs", "scripts/ci-application-scope.mjs", "scripts/release-qualification",
];
const documentationPolicy = ["scripts/ci-documentation-scope.mjs", "scripts/deployable-revision.mjs",
  "scripts/frontend-producer-discovery.mjs"];

export function originalGatewayWorkflow(commit, runId) {
  return frontendProducerWorkflow(commit, runId, "workflow_run");
}

// A signed bundle can locate a producer. No caller uses these claims as proof
// until verifying the bundle against the exact digest and workflow identity.
export function gatewayBundleOrigin(bundle) {
  const payload = JSON.parse(bundle).dsseEnvelope?.payload;
  assert.ok(typeof payload === "string" && payload.length <= 131_072);
  const statement = JSON.parse(Buffer.from(payload, "base64"));
  const { buildDefinition, runDetails } = statement.predicate;
  const sources = buildDefinition.resolvedDependencies;
  assert.ok(sources.length === 1);
  assert.equal(sources[0].uri, "git+https://github.com/" + repo + "@" + ref);
  const invocation = /^https:\/\/github\.com\/princessdardan\/lash-her-frontend\/actions\/runs\/([1-9][0-9]{0,19})\/attempts\/1$/u.exec(
    runDetails.metadata.invocationId);
  assert.ok(invocation);
  return originalGatewayWorkflow(sources[0].digest.gitCommit, invocation[1]);
}

export function gatewayReuseBinding(root, selected, origin) {
  assert.ok(isRevision(selected));
  assert.deepEqual(origin, originalGatewayWorkflow(origin?.commit, origin?.runId));
  assert.notEqual(selected, origin.commit);
  const options = { cwd: root, timeout: 10_000, maxBuffer: 1_000_000, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_OPTIONAL_LOCKS: "0" } };
  const git = (...args) => execFileSync("git", args, { ...options, encoding: "utf8" }).trim();
  assert.equal(git("rev-parse", "HEAD"), selected);
  assert.equal(git("status", "--porcelain", "--", ...inputPaths, ...documentationPolicy), "");
  const file = path => execFileSync("git", ["show", selected + ":" + path],
    { ...options, maxBuffer: 262_144 });
  const recipe = file("ops/gateway/Dockerfile");
  assert.ok(isReviewedNativeRecipe("gateway", recipe));
  assert.ok(git("rev-list", "--first-parent", "--max-count=32", selected).split("\n").includes(origin.commit));
  const tree = revision => git("ls-tree", "-z", revision, "--", ...inputPaths, ...documentationPolicy);
  const current = tree(selected);
  assert.equal(git("ls-tree", "-z", selected, "--", ...inputPaths).split("\0").filter(Boolean).length, inputPaths.length);
  assert.equal(tree(origin.commit), current, "Gateway build, contracts and verification policy must be unchanged");
  const contracts = ["contracts/api-integration/v1/manifest.json", "contracts/api-integration/p2-candidate/manifest.json"];
  return { version: 1, inputsSha256: artifactHash(JSON.stringify({ tree: current, recipe: artifactHash(recipe),
    contracts: contracts.map(path => artifactHash(file(path))) })) };
}

export function gatewaySelectionBytes(current, origin, digest, binding) {
  assert.deepEqual(current, frontendProducerWorkflow(current.commit, current.runId, "workflow_run", current.sourceCommit));
  assert.deepEqual(origin, originalGatewayWorkflow(origin?.commit, origin?.runId));
  assert.ok(origin.runId !== current.runId && origin.commit !== (current.sourceCommit ?? current.commit) && isArtifactDigest(digest));
  assert.ok(binding.version === 1 && isArtifactDigest(binding.inputsSha256));
  return Buffer.from(JSON.stringify({ version: 1, current: current.commit, publisherRun: current.runId,
    ...(current.sourceCommit ? { sourceCommit: current.sourceCommit } : {}),
    origin: origin.commit, originalPublisherRun: origin.runId, digest, inputsSha256: binding.inputsSha256 }) + "\n");
}
