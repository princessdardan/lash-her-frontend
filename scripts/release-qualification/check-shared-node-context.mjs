import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeNodeInputs, selectSharedNode, verifySharedNodeReference } from "../../ops/gateway/runtime/shared-node.mjs";

const runtime = fileURLToPath(new URL("../../ops/gateway/runtime/", import.meta.url));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

function verifyContext(recipe) {
  const { lock, stage } = nativeNodeInputs(recipe, runtime);
  const selected = selectSharedNode(recipe, runtime, "linux/amd64");
  assert.ok(selected, "A valid shared Node pin is required for draft verification");
  const work = mkdtempSync(join(tmpdir(), "lash-shared-node-ci-"));
  try {
    const env = Object.fromEntries(["PATH", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"]
      .filter(key => process.env[key]).map(key => [key, process.env[key]]));
    // Reject remote builders and use an empty Docker config for anonymous access.
    const [local] = JSON.parse(execFileSync("docker", ["context", "inspect"], { timeout: 15_000, maxBuffer: 65_536 }));
    const host = local?.Endpoints?.docker?.Host;
    assert.match(host, /^unix:\/\/\/[^\r\n]+$/u);
    const dockerEnv = { ...env, HOME: work, DOCKER_CONFIG: work, DOCKER_HOST: host };
    const selector = fileURLToPath(new URL("../../ops/gateway/runtime/shared-node.mjs", import.meta.url));
    const selection = join(work, "selection");
    writeFileSync(selection, "", { flag: "wx" });
    execFileSync(process.execPath, [selector, "ci", recipe, "linux/amd64"],
      { env: { ...dockerEnv, GITHUB_OUTPUT: selection }, timeout: 40_000, stdio: "inherit" });
    assert.equal(readFileSync(selection, "utf8"), `context=${selected.context}\n`);
    const context = join(work, "context");
    const output = join(work, "output");
    mkdirSync(context);
    // An absent or ignored named context necessarily fails to build.
    writeFileSync(join(context, "Dockerfile"), [
      `FROM scratch AS ${stage}`,
      "COPY required-signed-context /must-not-exist",
      "FROM scratch",
      `COPY --from=${stage} /node-rootfs/nodejs/bin/node /node`,
      `COPY --from=${stage} /node-rootfs/usr/share/lash-runtime/node.json /node.json`,
    ].join("\n") + "\n");
    execFileSync("docker", ["buildx", "build", "--platform", "linux/amd64", "--network", "none",
      "--no-cache", "--progress", "plain", "--provenance=false", "--sbom=false",
      "--build-context", selected.context, "--output", `type=local,dest=${output}`, context],
    { env: dockerEnv, timeout: 240_000, stdio: "inherit" });
    const observed = JSON.parse(readFileSync(join(output, "node.json")));
    assert.equal(observed.version, 1);
    assert.deepEqual(observed.inputs, lock);
    verifySharedNodeReference(selected, observed);
    assert.equal(hash(readFileSync(join(output, "node"))), selected.nodeSha256);
    console.log(`Verified anonymous ${selected.image} and installed Node SHA-256 ${selected.nodeSha256} with ${recipe}`);
  } finally {
    rmSync(work, { force: true, recursive: true });
  }
}

try {
  const recipes = process.argv.slice(2);
  assert.ok(recipes.length > 0);
  for (const recipe of recipes) verifyContext(recipe);
} catch {
  console.error("SHARED_NODE_DRAFT_VERIFICATION_REFUSED");
  process.exitCode = 1;
}
