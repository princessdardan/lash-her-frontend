import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const sha = /^(?!0+$)[a-f0-9]{64}$/u;
const platform = "linux/amd64";
const imageRef = /^ghcr\.io\/princessdardan\/lash-her-patched-node-runtime@sha256:(?!0+$)[a-f0-9]{64}$/u;
const here = dirname(fileURLToPath(import.meta.url));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const exportStage = "FROM scratch AS portable-node\nCOPY --from=node-build /node-rootfs/ /node-rootfs/\n";

function safeRead(path, limit = 2_000_000) {
  const file = lstatSync(path);
  assert.ok(file.isFile() && file.size > 0 && file.size <= limit);
  return readFileSync(path);
}

export function nativeNodeInputs(recipe, runtime) {
  const text = safeRead(recipe).toString("utf8");
  // Only the two shared native stages may enter the public build context.
  assert.ok(!/^\s*(?:#\s*syntax=|ARG\s)/imu.test(text.split(/^FROM /mu)[0]));
  const stages = text.split(/^FROM /mu).slice(1).map(body => "FROM " + body);
  const distroless = stages.filter(body => / AS distroless-node$/mu.test(body.split("\n")[0]));
  const local = stages.filter(body => / AS node-(?:build|runtime)$/mu.test(body.split("\n")[0]));
  assert.ok(distroless.length === 1 && local.length === 1);
  const base = distroless[0].trim();
  assert.match(base, /^FROM gcr\.io\/distroless\/nodejs24-debian13:nonroot@sha256:[a-f0-9]{64} AS distroless-node$/u);
  const [builder, copy, run, ...rest] = local[0].trim().split("\n");
  assert.ok(rest.length === 0);
  assert.match(builder, /^FROM buildpack-deps:trixie@sha256:[a-f0-9]{64} AS node-(?:build|runtime)$/u);
  const stage = builder.endsWith(" AS node-build") ? "node-build" : "node-runtime";
  assert.match(copy, /^COPY (runtime|ops\/runtime|ops\/gateway\/runtime)\/build-node\.sh \1\/node-inputs\.lock\.json \1\/\*-cve-\*\.patch \/node-runtime\/$/u);
  assert.equal(run, "RUN --mount=from=distroless-node,target=/distroless,ro sh /node-runtime/build-node.sh");
  const dockerfile = [base, builder.replace(/ AS node-runtime$/u, " AS node-build"),
    "COPY build-node.sh node-inputs.lock.json *-cve-*.patch /node-runtime/", run, "", exportStage].join("\n");
  const patches = readdirSync(runtime).filter(name => name.includes("-cve-") && name.endsWith(".patch")).sort();
  const lockBytes = safeRead(join(runtime, "node-inputs.lock.json"));
  const lock = JSON.parse(lockBytes);
  assert.deepEqual(patches, Object.keys(lock.patches).sort());
  const files = ["build-node.sh", "node-inputs.lock.json", ...patches];
  const contents = Object.fromEntries(files.map(name => [name,
    name === "node-inputs.lock.json" ? lockBytes : safeRead(join(runtime, name)),
  ]));
  const records = Object.fromEntries(files.map(name => [name, hash(contents[name])]));
  for (const name of patches) assert.equal(records[name], lock.patches[name].sha256);
  const inputs = hash(JSON.stringify({ version: 1, platform, dockerfile, files: records }));
  return { stage, dockerfile, lock, files, contents, inputs };
}

export function selectSharedNode(recipe, runtime, targetPlatform = platform) {
  const pinnedFile = join(runtime, "shared-node.pin.json");
  const trustFile = join(runtime, "shared-node-authority.pub");
  if (targetPlatform !== platform || !existsSync(pinnedFile)) return null;
  const expected = nativeNodeInputs(recipe, runtime);
  const pin = JSON.parse(safeRead(pinnedFile, 65_536));
  assert.deepEqual(Object.keys(pin).sort(), ["receipt", "signature"]);
  const payload = Buffer.from(pin.receipt, "base64");
  const signature = Buffer.from(pin.signature, "base64");
  assert.ok(payload.toString("base64") === pin.receipt && signature.toString("base64") === pin.signature && signature.length === 64);
  const trustBytes = safeRead(trustFile, 8192);
  const trust = trustBytes.toString("utf8");
  assert.match(trust, /^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=]+\n-----END PUBLIC KEY-----\n$/u);
  const key = createPublicKey(trustBytes);
  assert.equal(key.export({ type: "spki", format: "pem" }), trust);
  assert.equal(key.asymmetricKeyType, "ed25519");
  assert.ok(verify(null, payload, key, signature), "Reviewed shared Node signature required");
  const receipt = JSON.parse(payload);
  assert.deepEqual(Object.keys(receipt).sort(), ["image", "inputs", "nodeSha256", "platform", "version"]);
  assert.equal(receipt.version, 1);
  assert.ok(imageRef.test(receipt.image) && sha.test(receipt.inputs) && sha.test(receipt.nodeSha256));
  if (receipt.platform !== platform || receipt.inputs !== expected.inputs) return null;
  return { image: receipt.image, nodeSha256: receipt.nodeSha256, inputs: expected.inputs, receiptSha256: hash(payload),
    context: expected.stage + "=docker-image://" + receipt.image };
}

export function verifySharedNodeReference(selected, nodeBuild) {
  if (selected) assert.equal(nodeBuild.nodeSha256, selected.nodeSha256, "Shared Node binary differs from the signed output");
}

export function prepareSharedNode(recipe, runtime, output) {
  const { contents, dockerfile, inputs } = nativeNodeInputs(recipe, runtime);
  mkdirSync(output, { mode: 0o700 });
  for (const [name, bytes] of Object.entries(contents)) writeFileSync(join(output, name), bytes, { flag: "wx" });
  writeFileSync(join(output, "Dockerfile"), dockerfile, { flag: "wx" });
  return inputs;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [mode, recipe, output] = process.argv.slice(2);
    if (mode === "prepare" && output) console.log(prepareSharedNode(recipe, here, output));
    else if (mode === "ci") {
      const selected = selectSharedNode(recipe, here, output ?? "");
      let available = selected;
      if (selected) {
        try {
          const manifest = execFileSync("docker", ["buildx", "imagetools", "inspect", "--raw", selected.image],
            { timeout: 25_000, maxBuffer: 262_144, stdio: ["ignore", "pipe", "ignore"] });
          assert.equal(hash(manifest), selected.image.split("@sha256:")[1]);
        } catch { available = null; }
      }
      writeFileSync(process.env.GITHUB_OUTPUT, `context=${available?.context ?? ""}\n`, { flag: "a" });
      console.log(available ? "Using the signed shared Node image" : "Using the local reviewed Node source stage");
    } else throw new Error("Unknown mode");
  } catch {
    console.error("Shared Node input refused");
    process.exitCode = 1;
  }
}
