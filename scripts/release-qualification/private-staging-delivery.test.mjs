import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { artifactHash } from "../../ops/platform/artifact-build-inputs.mjs";
import { sealedStagingLayer } from "./private-staging-intake.mjs";
import { privateCustodyRepository, verifyPrivateOciLayout, verifyRegisteredStagingCompletion } from "./private-staging-delivery.mjs";

const media = "application/vnd.oci.image";
const index = `${media}.index.v1+json`, manifest = `${media}.manifest.v1+json`;

function fixture(t, mutate = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "private-oci-layout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const blobs = join(root, "blobs", "sha256");
  mkdirSync(blobs, { recursive: true });
  const add = (mediaType, value) => {
    const bytes = Buffer.from(JSON.stringify(value));
    const digest = artifactHash(bytes);
    writeFileSync(join(blobs, digest.slice(7)), bytes);
    return { digest, mediaType, size: bytes.length };
  };
  const config = add(`${media}.config.v1+json`, {});
  const layer = add(`${media}.layer.v1.tar+gzip`, "owned synthetic test data");
  const runnable = add(manifest, { schemaVersion: 2, mediaType: manifest, config, layers: [layer] });
  const attestation = add(manifest, { schemaVersion: 2, mediaType: manifest, config, layers: [] });
  const entry = add(index, { schemaVersion: 2, mediaType: index, manifests: [runnable, attestation] });
  const outer = { schemaVersion: 2, manifests: [entry] };
  const layerFile = join(blobs, layer.digest.slice(7));
  mutate({ root, blobs, outer, layerFile });
  writeFileSync(join(root, "oci-layout"), JSON.stringify({ imageLayoutVersion: "1.0.0" }));
  writeFileSync(join(root, "index.json"), JSON.stringify(outer));
  return { root, digest: entry.digest };
}

test("an owned staging transfer layout must retain every blob of the exact selected index", t => {
  const f = fixture(t, ({ root }) => mkdirSync(join(root, "ingest")));
  const checked = verifyPrivateOciLayout(f.root, f.digest);
  assert.equal(checked.digest, f.digest);
  assert.ok(checked.bytes > 0);
  assert.throws(() => verifyPrivateOciLayout(f.root, artifactHash("other index")));
});

test("rejects tampered, substituted, extra and missing content before any host action", t => {
  for (const change of [
    ({ layerFile }) => writeFileSync(layerFile, JSON.stringify("owned synthetic test date")),
    ({ layerFile }) => rmSync(layerFile),
    ({ layerFile }) => { rmSync(layerFile); symlinkSync("/dev/null", layerFile); },
    ({ blobs }) => writeFileSync(join(blobs, "unexpected"), "credential-shaped fixture"),
    ({ root }) => { mkdirSync(join(root, "ingest")); writeFileSync(join(root, "ingest", "partial"), "pending"); },
    ({ outer }) => { outer.manifests.push(outer.manifests[0]); },
    ({ outer }) => { outer.manifests[0].urls = ["https://example.com"]; },
  ]) {
    const f = fixture(t, change);
    assert.throws(() => verifyPrivateOciLayout(f.root, f.digest));
  }
});

const hash = (digit, length) => digit.repeat(length);
const sealedDigest = "sha256:" + hash("a", 64);
const tuple = "sha256:" + hash("b", 64);
const runCommit = hash("c", 40);

function registeredFixture(version, service) {
  const native = service === "course";
  const workflow = { runId: "501", attempt: "1", commit: runCommit,
    event: native ? "workflow_run" : "workflow_dispatch", actorGithubUserId: native ? "8996309" : "902",
    trigger: { service, ...(!native && { delivery: "automatic" }) } };
  const tags = [];
  const automatic = { ...workflow, botId: "902", sealedDigest, resolveTag: async reference => {
    tags.push(reference);
    return sealedDigest;
  } };
  const candidate = { version: 4, imageEvidenceVersion: version, qualificationWorkflow: workflow,
    sourceApproval: { sourceTupleSha256: tuple } };
  return { candidate, automatic, tags };
}

test("versions 2, 3 and 4 accept only the matching completed run and tuple custody", async () => {
  for (const version of [2, 3, 4]) {
    for (const service of ["course", "frontend", "community"]) {
      const { candidate, automatic, tags } = registeredFixture(version, service);
      assert.deepEqual(await verifyRegisteredStagingCompletion(candidate, automatic), { sealedDigest, tuple });
      assert.deepEqual(tags, [
        `${privateCustodyRepository}:qualification-sealed-501-1-${runCommit}`,
        `${privateCustodyRepository}:qualification-auto-${tuple.slice(7)}`,
      ]);
    }
  }
});

test("rejects another signer invocation, redelivery, unbound version, bot or either mutable tag", async () => {
  for (const mutate of [
    ({ candidate }) => { candidate.qualificationWorkflow.attempt = "2"; },
    ({ candidate }) => { candidate.qualificationWorkflow.trigger.delivery = "owner-redelivery"; },
    ({ candidate }) => { candidate.qualificationWorkflow.event = undefined; },
    ({ candidate }) => { candidate.sourceApproval.sourceTupleSha256 = "latest"; },
    ({ candidate }) => { candidate.imageEvidenceVersion = 5; },
    ({ automatic }) => { automatic.botId = "903"; },
    ({ automatic }) => { automatic.commit = hash("d", 40); },
    ({ automatic }) => { automatic.runId = "502"; },
    ({ automatic }) => { automatic.resolveTag = async tag => tag.includes("sealed-") ? sealedDigest : undefined; },
    ({ automatic }) => { automatic.resolveTag = async tag => tag.includes("sealed-") ? tuple : sealedDigest; },
  ]) {
    const input = registeredFixture(4, "frontend");
    mutate(input);
    await assert.rejects(verifyRegisteredStagingCompletion(input.candidate, input.automatic));
  }
});

test("reads only an exact immutable OCI custody layer before archive extraction", () => {
  const valid = { schemaVersion: 2, mediaType: manifest, artifactType: "application/vnd.lashher.private-qualification.v1",
    layers: [{ mediaType: "application/gzip", digest: sealedDigest, size: 100,
      annotations: { "org.opencontainers.image.title": "evidence.tar.gz" } }] };
  const encode = value => Buffer.from(JSON.stringify(value));
  const bytes = encode(valid);
  assert.deepEqual(sealedStagingLayer(bytes, artifactHash(bytes)), valid.layers[0]);
  assert.throws(() => sealedStagingLayer(bytes, sealedDigest));
  for (const mutate of [
    value => { value.layers[0].urls = ["https://example.invalid"]; },
    value => { value.layers[0].size = 1_000_000_000; },
    value => { value.layers[0].mediaType = "application/zip"; },
    value => { value.layers.push(value.layers[0]); },
    value => { value.subject = {}; },
  ]) {
    const fake = structuredClone(valid);
    mutate(fake);
    const body = encode(fake);
    assert.throws(() => sealedStagingLayer(body, artifactHash(body)));
  }
});
