import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ARTIFACT_COMPONENTS, artifactHash, artifactRepository } from "../../ops/platform/artifact-build-inputs.mjs";
import { assertRegistryPlatform } from "../../ops/platform/artifact-candidate.mjs";
import { SOURCE_REPOSITORIES } from "../../ops/platform/source-policy.mjs";
import { readHistoricalSignedFrontendCi, verifyAutomaticFrontendPublisher } from "./automatic-frontend-publisher.mjs";
import { assertOneSuccessfulStep, frontendProducerWorkflow, verifyFrontendProducer } from "./automatic-private-release.mjs";
import { gatewayReuseBinding, gatewaySelectionBytes, originalGatewayWorkflow } from "./gateway-reuse-binding.mjs";
import { assertOfflineImageAttestation, offlineAttestationArguments, verifyGatewaySelectionAttestation } from "./private-image-evidence.mjs";
import { readPublicAttestationBundles } from "./public-attestation-bundle.mjs";
import { privateQualificationSourceApi } from "./release-source-authority.mjs";

const repo = SOURCE_REPOSITORIES.frontend;
const base = "/repos/" + repo;
const gateway = artifactRepository(ARTIFACT_COMPONENTS.find(entry => entry.key === "gateway"));
const command = (program, args, env, maxBuffer = 2_000_000) => execFileSync(program, args,
  { env, stdio: ["ignore", "pipe", "ignore"], timeout: 30_000, maxBuffer });

export async function verifyOriginalGatewayRun(api, workflow) {
  const { jobs, total_count } = await api(base + "/actions/runs/" + workflow.runId + "/attempts/1/jobs?per_page=10");
  assert.ok(total_count === 2 && jobs.length === 2);
  const original = jobs.find(job => job.name === "build (gateway)");
  assert.ok(original && String(original.run_id) === workflow.runId && original.run_attempt === 1 &&
    original.head_sha === workflow.commit && original.status === "completed" && original.conclusion === "success");
  assertOneSuccessfulStep(original, "Attest the exact frontend index");
  const ci = await readHistoricalSignedFrontendCi(api, workflow.commit);
  await verifyFrontendProducer(api, workflow, ci, { historicalGateway: true });
}

export async function readSignedGatewaySelection({ current, origin, digest, binding, trust, fetchPublic = fetch }) {
  const subject = gatewaySelectionBytes(current, origin, digest, binding);
  const candidates = await readPublicAttestationBundles(artifactHash(subject), fetchPublic);
  const signed = [];
  for (const bundle of candidates) {
    try {
      verifyGatewaySelectionAttestation({ current, origin, digest, binding, bundle, trust });
      signed.push(bundle);
    } catch { /* Only the current publisher's exact signed selection is authority. */ }
  }
  assert.equal(signed.length, 1);
  return signed[0];
}

function verifyPublicBundle(index, workflow, directory) {
  const subject = join(directory, "index.json");
  writeFileSync(subject, index, { mode: 0o600 });
  const options = { workflow, subjectName: gateway, digest: artifactHash(index), privateRepository: false };
  const all = offlineAttestationArguments({ subject, bundle: "", root: "" }, options);
  // GitHub CLI verifies the signed public bundle using its GitHub/Sigstore
  // trust service. Private qualification repeats this with pinned roots.
  const output = command("gh", [...all.slice(0, 3), "--hostname", "github.com", ...all.slice(7)], {
    PATH: process.env.PATH, HOME: directory, GH_CONFIG_DIR: directory, GH_TOKEN: process.env.GH_TOKEN,
    GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", TZ: "UTC",
  });
  assertOfflineImageAttestation(JSON.parse(output), options);
}

export async function selectGatewayReuse({ api, revision, root, readIndex, attest }) {
  const history = await api(base + "/actions/workflows/frontend-release-images.yml/runs?event=workflow_run&branch=main&status=success&per_page=8");
  assert.ok(Array.isArray(history.workflow_runs) && history.workflow_runs.length <= 8);
  for (const run of history.workflow_runs) {
    try {
      const origin = originalGatewayWorkflow(run.head_sha, String(run.id));
      const binding = gatewayReuseBinding(root, revision, origin);
      await verifyOriginalGatewayRun(api, origin);
      const tag = gateway + ":frontend-ci-" + origin.runId + "-1-" + origin.commit;
      const index = readIndex(tag);
      assertRegistryPlatform(index);
      const digest = artifactHash(index);
      assert.deepEqual(readIndex(gateway + "@" + digest), index);
      attest(index, origin);
      assert.deepEqual(readIndex(tag), index);
      return { origin, digest, binding };
    } catch { /* Ineligible or unavailable evidence requires the regular build. */ }
  }
  return null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const env = process.env;
    assert.equal(env.FRONTEND_GATEWAY_REUSE_ENABLED, "true");
    assert.equal(env.COMPONENT, "gateway");
    const api = privateQualificationSourceApi(env.GH_TOKEN);
    const payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
    const proof = await verifyAutomaticFrontendPublisher({ api, environment: env, payload });
    const directory = mkdtempSync(join(tmpdir(), "gateway-reuse-"));
    try {
      let selected;
      try {
        selected = await selectGatewayReuse({ api, revision: proof.commit, root: env.GITHUB_WORKSPACE,
          readIndex: ref => command("docker", ["buildx", "imagetools", "inspect", "--raw", ref],
            Object.fromEntries(["PATH", "HOME", "DOCKER_CONFIG", "DOCKER_HOST", "DOCKER_CONTEXT"].filter(name => env[name])
              .map(name => [name, env[name]])), 262_144),
          attest: (index, origin) => verifyPublicBundle(index, origin, directory) });
      } catch { /* An unavailable public registry/API cannot authorize reuse. */ }
      if (selected) {
        const { digest, origin, binding } = selected;
        await verifyAutomaticFrontendPublisher({ api, environment: env, payload });
        const current = frontendProducerWorkflow(env.GITHUB_SHA, env.GITHUB_RUN_ID, "workflow_run", proof.commit);
        const selection = gatewaySelectionBytes(current, origin, digest, binding);
        appendFileSync(env.GITHUB_OUTPUT, "digest=" + digest + "\nsource=" + origin.commit +
          "\nselection_sha256=" + artifactHash(selection) + "\n");
        console.log("Reusing the verified original gateway index.");
      } else console.log("No eligible signed gateway index. A new build is required.");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  } catch {
    console.error("GATEWAY_REUSE_AUTHORITY_REFUSED");
    process.exitCode = 1;
  }
}
