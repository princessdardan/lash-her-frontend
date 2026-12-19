import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { nativeNodeInputs, prepareSharedNode } from "../../ops/gateway/runtime/shared-node.mjs";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const marker = /^sha256:[a-f0-9]{64}$/u;
const oci = "application/vnd.oci.image.";

function blob(layout, descriptor, limit) {
  assert.ok(marker.test(descriptor?.digest) && Number.isSafeInteger(descriptor.size) && descriptor.size > 0 && descriptor.size <= limit);
  const file = join(layout, "blobs/sha256", descriptor.digest.slice(7));
  const stat = lstatSync(file);
  assert.ok(stat.isFile() && stat.size === descriptor.size);
  const bytes = readFileSync(file);
  assert.equal("sha256:" + sha256(bytes), descriptor.digest);
  return { file, bytes };
}

function onlyIndex(value) {
  assert.equal(value.schemaVersion, 2);
  assert.ok(Array.isArray(value.manifests) && value.manifests.length === 1);
  return value.manifests[0];
}

export function inspectSharedNodeLayout(layout, lock) {
  const top = JSON.parse(readFileSync(join(layout, "index.json")));
  const ref = onlyIndex(top);
  const descriptor = ref.mediaType === oci + "index.v1+json"
    ? onlyIndex(JSON.parse(blob(layout, ref, 1_000_000).bytes))
    : ref;
  assert.equal(descriptor.mediaType, oci + "manifest.v1+json");
  const manifest = JSON.parse(blob(layout, descriptor, 1_000_000).bytes);
  assert.equal(manifest.schemaVersion, 2);
  assert.ok(Array.isArray(manifest.layers) && manifest.layers.length === 1);
  assert.equal(manifest.layers[0].mediaType, oci + "layer.v1.tar+gzip");
  assert.equal(manifest.config?.mediaType, oci + "config.v1+json");
  const configuration = JSON.parse(blob(layout, manifest.config, 1_000_000).bytes);
  assert.equal(configuration.os, "linux");
  assert.equal(configuration.architecture, "amd64");
  const { file: layer } = blob(layout, manifest.layers[0], 160_000_000);
  const read = (args, limit) => execFileSync("tar", args, { timeout: 30_000, maxBuffer: limit, stdio: ["ignore", "pipe", "ignore"] });
  const names = read(["-tzf", layer], 1_000_000).toString("utf8").trim().split("\n");
  assert.ok(names.every(name => /^node-rootfs(?:\/|$)/u.test(name) && !name.split("/").includes("..")));
  const extract = (name, limit) => {
    assert.equal(names.filter(entry => entry === name).length, 1);
    assert.equal(read(["-tvzf", layer, name], 4096).toString("utf8")[0], "-");
    const bytes = read(["-xOzf", layer, name], limit);
    assert.ok(bytes.length > 0);
    return bytes;
  };
  const evidence = JSON.parse(extract("node-rootfs/usr/share/lash-runtime/node.json", 65_536));
  const nodeSha256 = sha256(extract("node-rootfs/nodejs/bin/node", 160_000_000));
  assert.equal(evidence.version, 1);
  assert.deepEqual(evidence.inputs, lock);
  assert.equal(evidence.nodeSha256, nodeSha256);
  return { nodeSha256, digest: ref.digest };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let work, builder;
  const commandEnv = { PATH: process.env.PATH, HOME: process.env.HOME };
  const docker = (args, options = {}) => execFileSync("docker", args, { env: commandEnv, timeout: 60_000, ...options });
  try {
    assert.equal(process.argv.length, 5);
    const [keyPath, output, delivery] = process.argv.slice(2);
    assert.ok(!existsSync(output) && !existsSync(delivery));
    const recipe = fileURLToPath(new URL("../../ops/gateway/Dockerfile", import.meta.url));
    const directory = fileURLToPath(new URL("../../ops/gateway/runtime/", import.meta.url));
    const { lock, inputs } = nativeNodeInputs(recipe, directory);
    const contexts = JSON.parse(docker(["context", "inspect"]));
    assert.ok(contexts.length === 1 && contexts[0].Endpoints?.docker?.Host?.startsWith("unix:///"));
    work = mkdtempSync(join(tmpdir(), "lash-portable-node-"));
    const context = join(work, "context");
    const layout = join(work, "oci");
    assert.equal(prepareSharedNode(recipe, directory, context), inputs);
    builder = docker(["buildx", "create", "--driver", "docker-container"], { encoding: "utf8" }).trim();
    assert.match(builder, /^[a-z0-9][a-z0-9_-]+$/u);
    docker(["buildx", "build", "--builder", builder, "--no-cache", "--platform", "linux/amd64", "--target", "portable-node",
      "--provenance=false", "--sbom=false", "--output", `type=oci,dest=${layout},tar=false`, context],
    { timeout: 4 * 60 * 60_000, stdio: "inherit" });
    const { nodeSha256, digest } = inspectSharedNodeLayout(layout, lock);
    const receipt = Buffer.from(JSON.stringify({ version: 1, platform: "linux/amd64", inputs, nodeSha256,
      image: "ghcr.io/princessdardan/lash-her-patched-node-runtime@" + digest }) + "\n");
    const key = createPrivateKey(readFileSync(keyPath));
    assert.equal(key.asymmetricKeyType, "ed25519");
    const signature = sign(null, receipt, key);
    cpSync(layout, delivery, { recursive: true, force: false, errorOnExist: true });
    writeFileSync(output, JSON.stringify({ receipt: receipt.toString("base64"), signature: signature.toString("base64") }) + "\n",
      { flag: "wx", mode: 0o600 });
  } catch {
    console.error("Shared Node OCI evidence or signing input refused");
    process.exitCode = 1;
  } finally {
    try {
      if (builder && /^[a-z0-9][a-z0-9_-]+$/u.test(builder)) docker(["buildx", "rm", builder], { stdio: "ignore" });
    } finally {
      if (work) rmSync(work, { force: true, recursive: true });
    }
  }
}
