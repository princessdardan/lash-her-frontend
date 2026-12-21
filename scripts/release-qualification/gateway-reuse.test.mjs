import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { artifactHash } from "../../ops/platform/artifact-build-inputs.mjs";
import { gatewayBundleOrigin, gatewayReuseBinding, gatewaySelectionBytes, originalGatewayWorkflow } from "./gateway-reuse-binding.mjs";
import { decodeAttestationSnappy, readPublicAttestationBundles } from "./public-attestation-bundle.mjs";
import { readSignedGatewaySelection, selectGatewayReuse } from "./select-gateway-reuse.mjs";

const commit = "a".repeat(40);
const producer = originalGatewayWorkflow(commit, "212");
const repository = "https://github.com/princessdardan/lash-her-frontend";
const digest = artifactHash("signed gateway OCI index");

test("the original invocation is an untrusted locator with exact repository and first-attempt syntax", () => {
  const statement = { predicate: { buildDefinition: { resolvedDependencies: [
    { uri: "git+" + repository + "@refs/heads/main", digest: { gitCommit: commit } },
  ] }, runDetails: { metadata: { invocationId: repository + "/actions/runs/212/attempts/1" } } } };
  const bundle = value => JSON.stringify({ dsseEnvelope: { payload: Buffer.from(JSON.stringify(value)).toString("base64") } });
  assert.deepEqual(gatewayBundleOrigin(bundle(statement)), producer);
  for (const invocationId of [repository + "/actions/runs/212/attempts/2", repository + "/fork/actions/runs/212/attempts/1"]) {
    const bad = structuredClone(statement);
    bad.predicate.runDetails.metadata.invocationId = invocationId;
    assert.throws(() => gatewayBundleOrigin(bundle(bad)));
  }
});

test("reuse selection has a durable signed subject with no retention-limited artifact lookup", async () => {
  const current = originalGatewayWorkflow("b".repeat(40), "221");
  const binding = { version: 1, inputsSha256: artifactHash("closed gateway inputs") };
  const subject = gatewaySelectionBytes(current, producer, digest, binding);
  assert.deepEqual(JSON.parse(subject), { version: 1, current: current.commit, publisherRun: "221",
    origin: producer.commit, originalPublisherRun: "212", digest, inputsSha256: binding.inputsSha256 });
  for (const mutated of [
    gatewaySelectionBytes(current, producer, artifactHash("different digest"), binding),
    gatewaySelectionBytes(current, originalGatewayWorkflow(producer.commit, "299"), digest, binding),
    gatewaySelectionBytes(originalGatewayWorkflow(current.commit, "222"), producer, digest, binding),
  ]) assert.notEqual(artifactHash(mutated), artifactHash(subject));
  const verify = (payload, headers = {}) => readSignedGatewaySelection({ current, origin: producer, digest, binding,
    trust: {}, fetchPublic: async (url, options) => {
      assert.equal(url, "https://api.github.com/repos/princessdardan/lash-her-frontend/attestations/" + artifactHash(subject) + "?per_page=5");
      assert.equal(options.redirect, "error");
      assert.equal(Object.hasOwn(options.headers, "authorization"), false);
      return Response.json(payload, { headers });
    } });
  await assert.rejects(verify({ attestations: [] }));
  await assert.rejects(verify({ attestations: [{ bundle: { unsigned: true } }] }));
  await assert.rejects(verify({ attestations: [] }, { link: "incomplete" }));
});

test("an ordinary frontend change preserves gateway inputs, while CI, contracts, policies or build files invalidate them", async t => {
  const root = mkdtempSync(join(tmpdir(), "owned-gateway-reuse-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
  { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (name, bytes) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), bytes);
  };
  git("init", "-q");
  const files = [
    "contracts/api-integration/v1/manifest.json", "contracts/api-integration/p2-candidate/manifest.json",
    ".github/workflows/ci.yml", ".github/workflows/frontend-release-images.yml",
    "ops/platform/artifact-build-inputs.mjs", "ops/platform/artifact-candidate.mjs", "ops/platform/release.mjs",
    "ops/platform/source-policy.mjs", "ops/platform/prewarm-candidate-runtime.mjs", "ops/platform/qualify-isolated-runtime.sh",
    "ops/platform/frontend-migration-deps/package.json", "ops/platform/frontend-migration-deps/package-lock.json",
    "scripts/ci-image-inputs.mjs", "scripts/ci-application-scope.mjs", "scripts/release-qualification/source-policy.mjs",
  ];
  for (const path of files) write(path, "fixture\n");
  write("ops/gateway/Dockerfile", readFileSync(new URL("../../ops/gateway/Dockerfile", import.meta.url)));
  write("ops/gateway/routes.json", "{}\n");
  git("add", ".");
  git("commit", "-qm", "original gateway");
  const original = originalGatewayWorkflow(git("rev-parse", "HEAD"), "212");
  write("src/app/page.tsx", "ordinary content change\n");
  git("add", ".");
  git("commit", "-qm", "new frontend");
  const selected = git("rev-parse", "HEAD");
  assert.match(gatewayReuseBinding(root, selected, original).inputsSha256, /^sha256:[a-f0-9]{64}$/u);
  assert.throws(() => gatewayReuseBinding(root, selected, originalGatewayWorkflow(selected, "223")));
  for (const path of [...files, "scripts/ci-documentation-scope.mjs", "scripts/deployable-revision.mjs",
    "scripts/frontend-producer-discovery.mjs", "ops/gateway/routes.json", "ops/gateway/Dockerfile"]) {
    write(path, "changed\n");
    assert.throws(() => gatewayReuseBinding(root, selected, original));
    git("add", ".");
    git("commit", "-qm", "affects gateway closed inputs");
    assert.throws(() => gatewayReuseBinding(root, git("rev-parse", "HEAD"), original));
    git("checkout", "-q", "--detach", selected);
  }
  assert.equal(await selectGatewayReuse({ api: async () => ({ workflow_runs: [{ id: 212, head_sha: selected }] }),
    revision: selected, root, readIndex: () => assert.fail("must not fetch an ineligible image"),
    attest: () => assert.fail("must not attest an ineligible image") }), null);
});

test("anonymous bundle transport bounds raw Snappy and rejects unrelated blob endpoints", async () => {
  const runLength = Buffer.from([7, 8, 120, 97, 98, 1, 2]);
  assert.equal(decodeAttestationSnappy(runLength).toString(), "xababab");
  const twoByte = Buffer.from([5, 0, 97, 14, 1, 0]);
  const fourByte = Buffer.from([5, 0, 97, 15, 1, 0, 0, 0]);
  for (const data of [twoByte, fourByte]) assert.equal(decodeAttestationSnappy(data).toString(), "aaaaa");
  for (const data of [
    runLength.subarray(0, -1), Buffer.concat([runLength, Buffer.of(0)]), Buffer.from([5, 14, 0, 0]),
    Buffer.from([128, 128, 32]), Buffer.from([1, 0, 97, 0, 98]),
  ]) assert.throws(() => decodeAttestationSnappy(data));

  const content = Buffer.from('{"test":"owned unsigned data"}');
  const packed = Buffer.concat([Buffer.from([content.length, 4 * (content.length - 1)]), content]);
  const bundleUrl = "https://tmaproduction.blob.core.windows.net/attestations/1114139712/2026/01/01/1234.json.sn?fixture=one";
  function reader(bundle = bundleUrl, media = "application/x-snappy", repository_id = 1114139712) {
    return async (url, options) => {
      assert.equal(options.redirect, "error");
      assert.equal(Object.hasOwn(options.headers ?? {}, "authorization"), false);
      if (typeof url === "string") return Response.json({ attestations: [{ repository_id, bundle_url: bundle }] });
      assert.equal(url.href, bundleUrl);
      return new Response(packed, { headers: { "content-type": media } });
    };
  }
  const [decoded] = await readPublicAttestationBundles(digest, reader());
  assert.deepEqual(decoded, content);
  for (const invalid of [
    reader("https://example.invalid/attestations/1114139712/2026/01/01/1234.json.sn"),
    reader(bundleUrl.replace("/1114139712/", "/42/")),
    reader(bundleUrl, "text/html"), reader(bundleUrl, "application/x-snappy", 42),
  ]) await assert.rejects(readPublicAttestationBundles(digest, invalid));
});
