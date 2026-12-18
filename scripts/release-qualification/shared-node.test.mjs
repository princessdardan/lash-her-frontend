import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { nativeNodeInputs, prepareSharedNode, selectSharedNode, verifySharedNodeReference } from "../../ops/gateway/runtime/shared-node.mjs";
import { inspectSharedNodeLayout } from "./seal-shared-node.mjs";

const here = fileURLToPath(new URL("../../ops/gateway/runtime/", import.meta.url));
const recipe = fileURLToPath(new URL("../../ops/gateway/Dockerfile", import.meta.url));

test("the portable build includes only reviewed native inputs and rejects an extra Docker glob match", t => {
  const root = mkdtempSync(join(tmpdir(), "shared-node-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const selected = nativeNodeInputs(recipe, here);
  assert.equal(prepareSharedNode(recipe, here, join(root, "context")), selected.inputs);
  assert.match(readFileSync(join(root, "context/Dockerfile"), "utf8"), /FROM scratch AS portable-node/u);
  writeFileSync(join(root, "context/-cve-.patch"), "unlocked");
  assert.throws(() => nativeNodeInputs(recipe, join(root, "context")));
});

test("only the independently pinned signer and exact inputs can select amd64 reuse", t => {
  const root = mkdtempSync(join(tmpdir(), "shared-node-pins-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { inputs, files } = nativeNodeInputs(recipe, here);
  for (const name of files) copyFileSync(join(here, name), join(root, name));
  const authority = generateKeyPairSync("ed25519"), outsider = generateKeyPairSync("ed25519");
  const receipt = { version: 1, image: "ghcr.io/princessdardan/lash-her-patched-node-runtime@sha256:" + "a".repeat(64),
    platform: "linux/amd64", inputs, nodeSha256: "b".repeat(64) };
  const pin = (value, key, fields = {}) => {
    const bytes = Buffer.from(JSON.stringify(value));
    writeFileSync(join(root, "shared-node.pin.json"), JSON.stringify({ receipt: bytes.toString("base64"),
      signature: sign(null, bytes, key).toString("base64"), ...fields }));
  };
  assert.equal(selectSharedNode(recipe, root), null);
  writeFileSync(join(root, "shared-node-authority.pub"), authority.publicKey.export({ type: "spki", format: "pem" }));
  pin(receipt, outsider.privateKey);
  assert.throws(() => selectSharedNode(recipe, root));
  pin(receipt, outsider.privateKey, { publicKey: outsider.publicKey.export({ type: "spki", format: "pem" }) });
  assert.throws(() => selectSharedNode(recipe, root));
  pin(receipt, authority.privateKey);
  writeFileSync(join(root, "shared-node-authority.pub"), authority.privateKey.export({ type: "pkcs8", format: "pem" }));
  assert.throws(() => selectSharedNode(recipe, root));
  writeFileSync(join(root, "shared-node-authority.pub"), authority.publicKey.export({ type: "spki", format: "pem" }));
  const selected = selectSharedNode(recipe, root);
  assert.ok(selected?.context.endsWith(receipt.image));
  assert.equal(selectSharedNode(recipe, root, "linux/arm64"), null);
  assert.doesNotThrow(() => verifySharedNodeReference(selected, { nodeSha256: receipt.nodeSha256 }));
  assert.throws(() => verifySharedNodeReference(selected, { nodeSha256: "c".repeat(64) }));
  pin({ ...receipt, inputs: "f".repeat(64) }, authority.privateKey);
  assert.equal(selectSharedNode(recipe, root), null);
  pin({ ...receipt, image: receipt.image.split("@")[0] + ":latest" }, authority.privateKey);
  assert.throws(() => selectSharedNode(recipe, root));
});

test("producer checks the exact OCI descriptor chain, target and packaged Node receipt", t => {
  const root = mkdtempSync(join(tmpdir(), "shared-node-oci-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const type = suffix => "application/vnd.oci.image." + suffix;
  const nodeSha256 = hash("synthetic executable");
  const lock = nativeNodeInputs(recipe, here).lock;
  const fs = join(root, "filesystem");
  const payload = path => join(fs, "node-rootfs", path);
  const evidenceFile = payload("usr/share/lash-runtime/node.json");
  mkdirSync(payload("usr/share/lash-runtime"), { recursive: true });
  mkdirSync(payload("nodejs/bin"), { recursive: true });
  mkdirSync(join(root, "blobs/sha256"), { recursive: true });
  writeFileSync(payload("nodejs/bin/node"), "synthetic executable", { mode: 0o755 });
  const pack = (architecture, evidence) => {
    writeFileSync(evidenceFile, JSON.stringify(evidence));
    const add = (mediaType, bytes) => {
      const checksum = hash(bytes);
      writeFileSync(join(root, "blobs/sha256", checksum), bytes);
      return { mediaType: type(mediaType), digest: "sha256:" + checksum, size: bytes.length };
    };
    const json = (mediaType, value) => add(mediaType, Buffer.from(JSON.stringify(value)));
    const layer = add("layer.v1.tar+gzip", execFileSync("tar", ["-czf", "-", "-C", fs, "node-rootfs"]));
    const config = json("config.v1+json", { os: "linux", architecture });
    const manifest = json("manifest.v1+json", { schemaVersion: 2, config, layers: [layer] });
    const index = json("index.v1+json", { schemaVersion: 2, manifests: [manifest] });
    writeFileSync(join(root, "index.json"), JSON.stringify({ schemaVersion: 2, manifests: [index] }));
    return { index, config, layer };
  };
  const evidence = { version: 1, inputs: lock, nodeSha256 };
  const { index, config } = pack("amd64", evidence);
  assert.deepEqual(inspectSharedNodeLayout(root, lock), { digest: index.digest, nodeSha256 });
  const configPath = join(root, "blobs/sha256", config.digest.slice(7));
  writeFileSync(configPath, readFileSync(configPath).toString("utf8").replace("amd64", "arm64"));
  assert.throws(() => inspectSharedNodeLayout(root, lock));
  pack("arm64", evidence);
  assert.throws(() => inspectSharedNodeLayout(root, lock));
  const { layer } = pack("amd64", evidence);
  const layerPath = join(root, "blobs/sha256", layer.digest.slice(7));
  const corrupt = readFileSync(layerPath);
  corrupt[10] ^= 1;
  writeFileSync(layerPath, corrupt);
  assert.throws(() => inspectSharedNodeLayout(root, lock));
  pack("amd64", { ...evidence, nodeSha256: "a".repeat(64) });
  assert.throws(() => inspectSharedNodeLayout(root, lock));
});

test("draft verification exercises the CI selector anonymously and requires the actual binary", t => {
  const root = mkdtempSync(join(tmpdir(), "shared-node-context-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runtime = join(root, "ops/gateway/runtime");
  const scripts = join(root, "scripts/release-qualification");
  const bin = join(root, "bin");
  for (const directory of [runtime, scripts, bin]) mkdirSync(directory, { recursive: true });
  const localRecipe = join(root, "ops/gateway/Dockerfile");
  copyFileSync(recipe, localRecipe);
  const { files, lock, inputs } = nativeNodeInputs(recipe, here);
  for (const file of [...files, "shared-node.mjs"]) copyFileSync(join(here, file), join(runtime, file));
  const script = join(scripts, "check-shared-node-context.mjs");
  copyFileSync(new URL("./check-shared-node-context.mjs", import.meta.url), script);
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const manifest = Buffer.from('{"test":"immutable test object"}');
  const node = Buffer.from("synthetic Node");
  const nodeSha256 = hash(node);
  const image = "ghcr.io/princessdardan/lash-her-patched-node-runtime@sha256:" + hash(manifest);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const receipt = Buffer.from(JSON.stringify({ version: 1, platform: "linux/amd64", inputs, nodeSha256, image }));
  writeFileSync(join(runtime, "shared-node-authority.pub"), publicKey.export({ type: "spki", format: "pem" }));
  writeFileSync(join(runtime, "shared-node.pin.json"), JSON.stringify({ receipt: receipt.toString("base64"),
    signature: sign(null, receipt, privateKey).toString("base64") }));
  writeFileSync(join(bin, "manifest"), manifest);
  writeFileSync(join(bin, "node"), node);
  writeFileSync(join(bin, "node.json"), JSON.stringify({ version: 1, inputs: lock, nodeSha256 }));
  writeFileSync(join(bin, "docker"), `#!/bin/bash
set -euo pipefail
case "$*" in
  "context inspect") printf '%s' '[{"Endpoints":{"docker":{"Host":"unix:///var/run/docker.sock"}}}]';;
  "buildx imagetools inspect --raw ${image}") test ! -e "$DOCKER_CONFIG/config.json"; cat "$(/usr/bin/dirname "$0")/manifest";;
  "buildx build "*)
    test ! -e "$DOCKER_CONFIG/config.json"
    output=
    while (( $# )); do
      case "$1" in
        --build-context) test "$2" = "node-runtime=docker-image://${image}"; shift;;
        --output) output=${"$"}{2#type=local,dest=}; shift;;
      esac
      shift
    done
    test -n "$output"
    mkdir "$output"
    cp "$(/usr/bin/dirname "$0")/node" "$(/usr/bin/dirname "$0")/node.json" "$output/"
    ;;
  *) exit 11;;
esac
`, { mode: 0o755 });
  const run = () => execFileSync(process.execPath, [script, localRecipe],
    { env: { PATH: bin + ":/usr/bin:/bin" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.match(run(), /Using the signed shared Node image/u);
  writeFileSync(join(bin, "node"), "substituted Node");
  assert.throws(run);
  writeFileSync(join(bin, "manifest"), "substituted manifest");
  writeFileSync(join(bin, "node"), node);
  assert.throws(run);
});
