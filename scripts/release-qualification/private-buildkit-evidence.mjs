import assert from "node:assert/strict";
import { artifactHash, isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { assertRegistryPlatform, assertSbom } from "../../ops/platform/artifact-candidate.mjs";
import { SOURCE_REPOSITORIES } from "../../ops/platform/source-policy.mjs";

const slsa = "https://slsa.dev/provenance/v1";
const legacySlsa = "https://slsa.dev/provenance/v0.2";
const spdx = "https://spdx.dev/Document";
const ociManifest = "application/vnd.oci.image.manifest.v1+json";
const buildType = "https://github.com/moby/buildkit/blob/master/docs/attestations/slsa-definitions.md";

function readDescriptor(descriptor, maximum, read) {
  assert.ok(isArtifactDigest(descriptor?.digest) && Number.isSafeInteger(descriptor.size) &&
    descriptor.size > 0 && descriptor.size <= maximum && descriptor.urls === undefined);
  const bytes = read(descriptor.digest, descriptor.size);
  assert.ok(Buffer.isBuffer(bytes) && bytes.length === descriptor.size && artifactHash(bytes) === descriptor.digest,
    "Signed OCI descriptor digest and size required");
  return bytes;
}

export function assertPrivateBuildkitSource(statement, { repository, commit, kind }) {
  assert.ok([SOURCE_REPOSITORIES.course, SOURCE_REPOSITORIES.community].includes(repository) && ["runtime", "migration"].includes(kind));
  const evidence = statement?.predicate;
  let vcs, root, inputs;
  if (statement?.predicateType === slsa) {
    const { buildDefinition, runDetails } = evidence;
    assert.equal(buildDefinition.buildType, buildType);
    const { configSource, request } = buildDefinition.externalParameters;
    assert.equal(configSource?.path, "Dockerfile");
    vcs = runDetails.metadata?.buildkit_metadata?.vcs;
    root = request?.root;
    inputs = buildDefinition.resolvedDependencies;
  } else {
    assert.equal(statement?.predicateType, legacySlsa);
    assert.equal(evidence.buildType, "https://mobyproject.org/buildkit@v1");
    assert.equal(evidence.invocation?.configSource?.entryPoint, "Dockerfile");
    vcs = evidence.metadata?.["https://mobyproject.org/buildkit@v1#metadata"]?.vcs;
    root = evidence.invocation?.parameters?.root;
    inputs = evidence.materials;
  }
  assert.equal(root?.configSource?.path, "Dockerfile");
  const exactRepository = `https://github.com/${repository}.git`;
  const isExactRepo = value => value === exactRepository || value === exactRepository.slice(0, -4);
  assert.ok(isExactRepo(vcs?.source));
  assert.equal(vcs.revision, commit);
  assert.equal(vcs["localdir:context"], ".");
  const args = root.request?.args;
  assert.equal(args?.["vcs:source"], vcs.source);
  assert.equal(args["vcs:revision"], commit);
  assert.equal(args["vcs:localdir:context"], ".");
  // The Dockerfile filename and context are shared by both API targets.
  const target = repository === SOURCE_REPOSITORIES.community && kind === "runtime" ? "api" : kind;
  assert.equal(args.target, target, "Exact API BuildKit target required");
  for (const input of inputs ?? []) {
    if (input?.digest?.sha1 !== undefined) {
      assert.ok(isExactRepo(input.uri) && input.digest.sha1 === commit, "Conflicting BuildKit source input");
    }
  }
}

function statementFor(bytes, predicate, runnableDigest) {
  const statement = JSON.parse(bytes);
  assert.ok(["https://in-toto.io/Statement/v1", "https://in-toto.io/Statement/v0.1"].includes(statement._type));
  assert.equal(statement.predicateType, predicate);
  // Some local BuildKit exports omit the subject. The signed index still binds
  // the exact attestation manifest and its annotation to one runnable image.
  assert.ok(Array.isArray(statement.subject) && statement.subject.every(item => item.digest?.sha256 === runnableDigest.slice(7)));
  return statement;
}

export function assertFrontendBuildkitSource(statement, { repository, commit, kind }) {
  assert.equal(repository, SOURCE_REPOSITORIES.frontend);
  assert.ok(["gateway", "frontend-migration"].includes(kind));
  const git = `https://github.com/${repository}.git#${commit}`;
  const uri = kind === "gateway" ? `${git}:ops/gateway` : git;
  const recipe = kind === "gateway" ? "Dockerfile" : "ops/platform/Dockerfile.frontend-migration";
  const evidence = statement.predicate;
  let config, root, inputs;
  if (statement.predicateType === slsa) {
    assert.equal(evidence.buildDefinition?.buildType, buildType);
    const parameters = evidence.buildDefinition.externalParameters;
    config = parameters?.configSource;
    root = parameters?.request?.root?.configSource;
    inputs = evidence.buildDefinition.resolvedDependencies;
  } else {
    assert.equal(statement.predicateType, legacySlsa);
    assert.equal(evidence.buildType, "https://mobyproject.org/buildkit@v1");
    config = evidence.invocation?.configSource;
    root = evidence.invocation?.parameters?.root?.configSource;
    inputs = evidence.materials;
  }
  assert.equal(config?.uri, uri);
  assert.equal(config.digest?.sha1, commit);
  if (statement.predicateType === slsa) assert.equal(config.path, recipe);
  else assert.equal(config.entryPoint, recipe);
  assert.equal(root?.uri, uri);
  assert.equal(root.path, recipe);
  assert.equal(root.digest?.sha1, commit);
  const gitInputs = inputs.filter(input => input?.digest?.sha1 !== undefined || input?.uri?.startsWith(`https://github.com/${repository}`));
  assert.deepEqual(gitInputs.map(input => [input.uri, input.digest?.sha1]), [[git, commit]]);
}

export function readPrivateBuildkitEvidence(index, authority, readManifest, readBlob) {
  assertRegistryPlatform(index);
  const document = JSON.parse(index);
  assert.equal(document.schemaVersion, 2);
  assert.ok(document.manifests.length === 2);
  const attestation = document.manifests.find(row => row.annotations?.["vnd.docker.reference.type"] === "attestation-manifest");
  assert.equal(attestation?.mediaType, ociManifest);
  const manifest = readDescriptor(attestation, 65_536, readManifest);
  const value = JSON.parse(manifest);
  assert.equal(value.schemaVersion, 2);
  assert.equal(value.mediaType, ociManifest);
  assert.ok(Array.isArray(value.layers) && value.layers.length === 2);
  const runnableDigest = attestation.annotations["vnd.docker.reference.digest"];
  function read(predicate) {
    const rows = value.layers.filter(row => row.annotations?.["in-toto.io/predicate-type"] === predicate);
    assert.ok(rows.length === 1 && rows[0].mediaType === "application/vnd.in-toto+json");
    return readDescriptor(rows[0], 16_000_000, readBlob);
  }
  const predicates = [slsa, legacySlsa].filter(predicate => value.layers.some(row => row.annotations?.["in-toto.io/predicate-type"] === predicate));
  assert.equal(predicates.length, 1);
  const provenance = read(predicates[0]), sbom = read(spdx);
  const checkSource = authority.repository === SOURCE_REPOSITORIES.frontend ? assertFrontendBuildkitSource : assertPrivateBuildkitSource;
  checkSource(statementFor(provenance, predicates[0], runnableDigest), authority);
  assertSbom(statementFor(sbom, spdx, runnableDigest));
  return { manifest, provenance, sbom };
}
