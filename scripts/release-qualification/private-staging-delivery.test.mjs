import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { artifactHash } from "../../ops/platform/artifact-build-inputs.mjs";
import { verifyPrivateOciLayout } from "./private-staging-delivery.mjs";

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
