import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ARTIFACT_COMPONENTS, artifactHash, isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { privateQualificationSourceApi, privateRegistryReader, readPublishedPrivateComponent, resolvePrivatePublisher } from "./private-registry-evidence.mjs";
import { readBoundedJson } from "../../ops/platform/release-inputs.mjs";

function readPinnedRoot(file, sha256) {
  const metadata = lstatSync(file);
  assert.ok(metadata.isFile() && metadata.size > 0 && metadata.size <= 2_000_000 && isArtifactDigest(sha256));
  const bytes = readFileSync(file);
  assert.equal(artifactHash(bytes), sha256);
  return { bytes, sha256 };
}

function readPackageMetadata(token) {
  assert.ok(token, "Private package metadata reader required");
  return async name => readBoundedJson(await fetch(`https://api.github.com/users/princessdardan/packages/container/${name}`, {
    redirect: "error", signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json", "x-github-api-version": "2026-03-10" },
  }), 128_000);
}

export async function collectPrivateApiEvidence({ service, commit, output, trust, api, packageMetadata, run, request }) {
  const authority = await resolvePrivatePublisher({ service, commit, api });
  const checked = [];
  for (const component of ARTIFACT_COMPONENTS.filter(item => item.source === service)) {
    checked.push([component, await readPublishedPrivateComponent({ component, authority, trust, packageMetadata, run, request })]);
  }
  assert.deepEqual(await resolvePrivatePublisher({ service, commit, api }), authority, "Private publishing authority changed during collection");
  // Create a new private carrier only after both components have verified.
  // The consumer must require its final index and independently verify all bytes.
  mkdirSync(output, { mode: 0o700 });
  const artifacts = {};
  const write = (name, bytes) => writeFileSync(join(output, name), bytes, { mode: 0o600, flag: "wx" });
  for (const [{ key, local }, evidence] of checked) {
    const files = { "index": evidence.index, "bundle": evidence.bundle, "verification": evidence.verification,
      "buildkit-manifest": evidence.buildkit.manifest, "buildkit-provenance": evidence.buildkit.provenance, sbom: evidence.buildkit.sbom };
    for (const [kind, bytes] of Object.entries(files)) write(`${local}-${kind}.json`, bytes);
    artifacts[key] = { image: evidence.reference, bundleDigest: evidence.bundleDigest,
      files: Object.fromEntries(Object.entries(files).map(([kind, bytes]) => [kind, artifactHash(bytes)])) };
  }
  const carrier = { version: 1, service, authority, artifacts };
  write("private-api-publication.json", JSON.stringify(carrier, null, 2) + "\n");
  return carrier;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [service, commit, output, root, sha256, dockerConfig] = process.argv.slice(2);
    assert.equal(process.argv.length, 8);
    const trust = { private: readPinnedRoot(root, sha256) };
    const result = await collectPrivateApiEvidence({ service, commit, output: resolve(output), trust,
      api: privateQualificationSourceApi(process.env.PRIVATE_QUALIFICATION_SOURCE_TOKEN),
      packageMetadata: readPackageMetadata(process.env.PRIVATE_QUALIFICATION_PACKAGES_READ_TOKEN),
      run: privateRegistryReader(realpathSync(dockerConfig)) });
    if (Object.keys(result.artifacts).length !== 2) throw new Error("Exact API pair required");
    process.stdout.write("Private API publication verified\n");
  } catch {
    process.stderr.write("Private API publication verification refused\n");
    process.exitCode = 1;
  }
}
