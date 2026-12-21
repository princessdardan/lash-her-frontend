import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { ARTIFACT_COMPONENTS, artifactHash, isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { readPrivateBuildkitEvidence } from "./private-buildkit-evidence.mjs";
import { verifyPrivateImageIndexEvidence } from "./private-image-evidence.mjs";
import { readBoundedJson } from "../../ops/platform/release-inputs.mjs";
import { SOURCE_CI_WORKFLOW, SOURCE_REPOSITORIES, isGithubId, isRevision } from "../../ops/platform/source-policy.mjs";
import { requireReleaseRepository as requireRepository, requireReleaseOwner as requireOwner } from "./release-source-authority.mjs";
export { privateQualificationSourceApi, privateQualificationApiVersion, resolvePrivatePublisher, verifyCompletedPrivatePublisher } from "./release-source-authority.mjs";

const owner = "princessdardan";
const registry = `ghcr.io/${owner}`;
const imageManifest = "application/vnd.oci.image.manifest.v1+json";
const bundleArtifact = "application/vnd.lashher.private-provenance.v1+json";
const bundleMedia = "application/vnd.dev.sigstore.bundle.v0.3+json";
const manifestAccept = ["application/vnd.oci.image.index.v1+json", imageManifest,
  "application/vnd.docker.distribution.manifest.list.v2+json", "application/vnd.docker.distribution.manifest.v2+json"].join(", ");

function requireService(service) {
  assert.ok(service === "course" || service === "community", "Exact private API service required");
}

export function requirePrivatePackage(metadata, name, service) {
  assert.equal(metadata?.name, name);
  assert.equal(metadata.package_type, "container");
  assert.equal(metadata.visibility, "private");
  requireOwner(metadata.owner);
  if (metadata.repository != null) requireRepository(metadata.repository, service);
}

function boundedBytes(value, limit) {
  assert.ok(Buffer.isBuffer(value) && value.length > 0 && value.length <= limit, "Bounded OCI bytes required");
  return value;
}

export function privateBundleLayer(bytes, descriptorDigest, imageDigest, kind) {
  boundedBytes(bytes, 16_384);
  assert.ok(isArtifactDigest(descriptorDigest) && artifactHash(bytes) === descriptorDigest);
  const descriptor = JSON.parse(bytes);
  assert.equal(descriptor.schemaVersion, 2);
  assert.equal(descriptor.mediaType, imageManifest);
  assert.equal(descriptor.artifactType, bundleArtifact);
  assert.equal(descriptor.annotations?.["io.lash-her.provenance.subject"], imageDigest);
  const { data, ...config } = descriptor.config;
  assert.deepEqual(config, { mediaType: "application/vnd.oci.empty.v1+json",
    digest: artifactHash(Buffer.from("{}")), size: 2 });
  if (data !== undefined) assert.equal(data, "e30=");
  assert.ok(Array.isArray(descriptor.layers) && descriptor.layers.length === 1);
  const [layer] = descriptor.layers;
  assert.equal(layer.mediaType, bundleMedia);
  assert.equal(layer.annotations?.["org.opencontainers.image.title"], `${kind}.sigstore.json`);
  assert.equal(layer.urls, undefined);
  assert.ok(isArtifactDigest(layer.digest) && Number.isSafeInteger(layer.size) && layer.size > 0 && layer.size < 1_000_000);
  return layer;
}

export async function requireAnonymousDenial(name, digest, request) {
  const tokenUrl = new URL("https://ghcr.io/token");
  tokenUrl.search = new URLSearchParams({ service: "ghcr.io", scope: `repository:${owner}/${name}:pull` });
  const options = { redirect: "error", signal: AbortSignal.timeout(15_000) };
  const auth = await request(tokenUrl, options);
  if ([401, 403].includes(auth.status)) {
    await auth.body?.cancel().catch(() => {});
    return;
  }
  const { token } = await readBoundedJson(auth, 32_768);
  assert.match(token ?? "", /^[A-Za-z0-9_.+/=-]+$/u);
  const result = await request(`https://ghcr.io/v2/${owner}/${name}/manifests/${digest}`,
    { ...options, headers: { authorization: `Bearer ${token}`, accept: manifestAccept } });
  await result.body?.cancel().catch(() => {});
  assert.ok([401, 403, 404].includes(result.status), "Private OCI content must deny anonymous access");
}

export function privateRegistryReader(dockerConfig) {
  assert.ok(typeof dockerConfig === "string" && dockerConfig.startsWith("/"));
  return (program, args, limit) => execFileSync(program, args, { timeout: 60_000, maxBuffer: limit,
    env: { PATH: process.env.PATH, HOME: dockerConfig, DOCKER_CONFIG: dockerConfig }, stdio: ["ignore", "pipe", "ignore"] });
}

export async function readPublishedPrivateComponent({ component, authority, trust, packageMetadata, run,
  request = globalThis.fetch }) {
  assert.ok(ARTIFACT_COMPONENTS.includes(component));
  requireService(component.source);
  const { workflow } = authority;
  assert.equal(workflow.repository, SOURCE_REPOSITORIES[component.source]);
  assert.equal(workflow.path, SOURCE_CI_WORKFLOW);
  assert.equal(workflow.ref, "refs/heads/main");
  assert.ok(isRevision(workflow.commit) && isGithubId(workflow.runId) && workflow.attempt === "1");
  const kind = component.sourceBound ? "migration" : "runtime";
  const name = `lash-her-private-${component.local}`;
  const image = `${registry}/${name}`;
  const suffix = `ci-${workflow.runId}-1-${workflow.commit}`;
  const imageTag = `${image}:${suffix}`, bundleTag = `${image}:bundle-${suffix}`;
  const resolve = tag => {
    const digest = boundedBytes(run("oras", ["resolve", tag], 512), 512).toString("utf8").trim();
    assert.ok(isArtifactDigest(digest));
    return digest;
  };
  const read = (kind, digest, limit) => boundedBytes(run("oras", [kind, "fetch", "--output", "-", `${image}@${digest}`], limit), limit);
  requirePrivatePackage(await packageMetadata(name), name, component.source);
  const digest = resolve(imageTag), bundleDigest = resolve(bundleTag);
  const index = read("manifest", digest, 65_536);
  assert.equal(artifactHash(index), digest);
  const layer = privateBundleLayer(read("manifest", bundleDigest, 16_384), bundleDigest, digest, kind);
  const bundle = read("blob", layer.digest, layer.size);
  assert.equal(bundle.length, layer.size);
  assert.equal(artifactHash(bundle), layer.digest);
  await requireAnonymousDenial(name, digest, request);
  await requireAnonymousDenial(name, bundleDigest, request);
  const verification = verifyPrivateImageIndexEvidence({ component, workflow, index, bundle, digest, trust });
  const reference = `${image}@${digest}`;
  const buildkit = readPrivateBuildkitEvidence(index, { repository: workflow.repository, commit: workflow.commit, kind },
    (digest, size) => read("manifest", digest, size), (digest, size) => read("blob", digest, size));
  requirePrivatePackage(await packageMetadata(name), name, component.source);
  assert.equal(resolve(imageTag), digest);
  assert.equal(resolve(bundleTag), bundleDigest);
  return { reference, bundleDigest, index, bundle, verification, buildkit };
}
