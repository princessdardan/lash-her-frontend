import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { artifactHash, sourceDirectory } from "../../ops/platform/artifact-build-inputs.mjs";
import { readArtifactEvidence } from "../../ops/platform/artifact-reuse.mjs";
import { assemblePrivateQualification } from "./private-candidate-qualification.mjs";
import { checkMixedNamespaceRollback, validateOfflineTrustRoots, verifyOfflineHistoricalManifest,
  verifyOfflinePrivateManifest, verifyOfflinePrivateRollback } from "./private-image-evidence.mjs";
import { automaticQualificationContext } from "./automatic-private-release.mjs";
import { privateQualificationSourceApi } from "./private-registry-evidence.mjs";
import { isGithubId, isRevision, PRIVATE_QUALIFICATION_WORKFLOW, SOURCE_OPERATOR_ID, SOURCE_REPOSITORIES,
  SOURCE_REPOSITORY_IDS } from "../../ops/platform/source-policy.mjs";

export function privateSigningContext(env) {
  if (env.GITHUB_EVENT_NAME !== "workflow_dispatch" || env.GITHUB_ACTOR_ID !== SOURCE_OPERATOR_ID) {
    return automaticQualificationContext(env, JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")));
  }
  const repository = SOURCE_REPOSITORIES.course, path = PRIVATE_QUALIFICATION_WORKFLOW, ref = "refs/heads/main";
  assert.equal(env.PRIVATE_QUALIFICATION_ENABLED, "true");
  assert.equal(env.GITHUB_ACTIONS, "true");
  assert.equal(env.RUNNER_ENVIRONMENT, "github-hosted");
  assert.equal(env.GITHUB_REPOSITORY, repository);
  assert.equal(env.GITHUB_REPOSITORY_ID, SOURCE_REPOSITORY_IDS.course);
  assert.equal(env.GITHUB_REPOSITORY_OWNER_ID, SOURCE_OPERATOR_ID);
  assert.equal(env.GITHUB_WORKFLOW_REF, `${repository}/${path}@${ref}`);
  assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(env.GITHUB_REF, ref);
  assert.equal(env.GITHUB_ACTOR_ID, SOURCE_OPERATOR_ID);
  assert.equal(env.GITHUB_TRIGGERING_ACTOR, "princessdardan");
  assert.equal(env.GITHUB_RUN_ATTEMPT, "1");
  assert.equal(env.GITHUB_WORKFLOW_SHA, env.GITHUB_SHA);
  assert.ok(isGithubId(env.GITHUB_RUN_ID) && isRevision(env.GITHUB_SHA));
  return { repository, path, ref, commit: env.GITHUB_SHA, runId: env.GITHUB_RUN_ID, attempt: "1" };
}

function readTrust(config) {
  const trust = Object.fromEntries(["public", "private"].map(kind => {
    const { path, sha256 } = config.roots[kind];
    const stat = lstatSync(path);
    assert.ok(stat.isFile() && stat.size > 0 && stat.size <= 2_000_000);
    return [kind, { bytes: readFileSync(path), sha256 }];
  }));
  validateOfflineTrustRoots(trust);
  return trust;
}

export function privateSigningToolkitEntry(sourceRoot, runnerTemp, directory) {
  const source = join(sourceDirectory(sourceRoot, "course"), "scripts/private-image-provenance");
  const root = realpathSync(runnerTemp);
  assert.equal(realpathSync(directory), join(root, "private-qualification-signer"), "Isolated signing-toolkit directory required");
  for (const name of ["package.json", "package-lock.json"]) {
    assert.deepEqual(readArtifactEvidence(join(directory, name)), readArtifactEvidence(join(source, name)), "Exact reviewed signing lock required");
  }
  const installed = join(root, "private-qualification-signer/node_modules/@actions/attest");
  assert.equal(realpathSync(installed), installed);
  const manifest = JSON.parse(readArtifactEvidence(join(installed, "package.json")));
  const lock = JSON.parse(readArtifactEvidence(join(directory, "package-lock.json")));
  assert.equal(manifest.version, lock.packages["node_modules/@actions/attest"].version);
  assert.equal(manifest.exports?.["."]?.import, "./lib/index.js");
  const entry = join(installed, "lib/index.js");
  assert.equal(realpathSync(entry), entry);
  return entry;
}

async function run() {
  const qualificationWorkflow = privateSigningContext(process.env);
  const [input, sourceRoot, evidence, output] = process.argv.slice(2);
  assert.equal(process.argv.length, 6);
  const config = JSON.parse(readArtifactEvidence(input));
  const trust = readTrust(config);
  const sourceToken = process.env.PRIVATE_QUALIFICATION_SOURCE_TOKEN;
  const signingToken = process.env.PRIVATE_QUALIFICATION_SIGNING_TOKEN;
  assert.ok(sourceToken && signingToken && sourceToken !== signingToken);
  // Keep workflow OIDC and GitHub credentials out of source-facing processes.
  const secretEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY)/u.test(key)));
  for (const key of Object.keys(secretEnvironment)) delete process.env[key];
  const api = privateQualificationSourceApi(sourceToken);
  const candidate = await assemblePrivateQualification({ api, revisions: config.revisions,
    frontendWorkflow: config.frontendWorkflow, qualificationWorkflow, sourceRoot, evidence, trust });
  if (qualificationWorkflow.event) assert.equal(candidate.sourceApproval.sourceTupleSha256, config.tuple);
  const bytes = Buffer.from(JSON.stringify(candidate, null, 2) + "\n");
  const expectedHash = artifactHash(bytes);
  const previous = verifyOfflineHistoricalManifest({ ...config.predecessor, trust });
  const compatibility = { ...JSON.parse(readArtifactEvidence(join(evidence, "private-harness-compatibility.json"))),
    registryProfile: "private-api-v1", currentManifestSha256: expectedHash, previousManifestSha256: config.predecessor.expectedHash };
  checkMixedNamespaceRollback(candidate, previous, compatibility, { currentHash: expectedHash, previousHash: config.predecessor.expectedHash });
  const compatibilityBytes = Buffer.from(JSON.stringify(compatibility, null, 2) + "\n");
  const compatibilityHash = artifactHash(compatibilityBytes);
  const entry = privateSigningToolkitEntry(sourceRoot, process.env.RUNNER_TEMP, process.env.PRIVATE_QUALIFICATION_SIGNER_DEPS);
  const oidcNames = ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"];
  for (const name of oidcNames) {
    assert.ok(secretEnvironment[name]);
    process.env[name] = secretEnvironment[name];
  }
  let sealed, compatibilitySeal;
  try {
    const { attestProvenance } = await import(pathToFileURL(entry));
    sealed = await attestProvenance({ sigstore: "github", skipWrite: true, token: signingToken,
      subjects: [{ name: "release.candidate.json", digest: { sha256: expectedHash.slice(7) } }] });
    compatibilitySeal = await attestProvenance({ sigstore: "github", skipWrite: true, token: signingToken,
      subjects: [{ name: "compatibility-proof.json", digest: { sha256: compatibilityHash.slice(7) } }] });
  } finally { for (const name of oidcNames) delete process.env[name]; }

  mkdirSync(output, { mode: 0o700 });
  const file = join(output, "release.candidate.json"), bundle = join(output, "manifest-bundle.json");
  const compatibilityFile = join(output, "compatibility-proof.json"), compatibilityBundle = join(output, "compatibility-bundle.json");
  writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
  writeFileSync(bundle, JSON.stringify(sealed.bundle) + "\n", { mode: 0o600, flag: "wx" });
  writeFileSync(compatibilityFile, compatibilityBytes, { mode: 0o600, flag: "wx" });
  writeFileSync(compatibilityBundle, JSON.stringify(compatibilitySeal.bundle) + "\n", { mode: 0o600, flag: "wx" });
  const current = { file, bundle, expectedHash, sourceRoot, evidence };
  verifyOfflinePrivateManifest({ ...current, trust });
  verifyOfflinePrivateRollback({ current, previous: config.predecessor, compatibilityFile, compatibilityBundle, compatibilityHash, trust });
  // The private custody job must require this terminal marker and reverify
  // the completed canonical run before passing the sealed candidate on.
  writeFileSync(join(output, "candidate-sha256"), expectedHash + "\n", { mode: 0o600, flag: "wx" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await run();
    process.stdout.write("Private six-image candidate signed and verified\n");
  } catch {
    process.stderr.write("Private six-image qualification refused\n");
    process.exitCode = 1;
  }
}
