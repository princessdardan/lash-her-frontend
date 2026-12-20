import assert from "node:assert/strict";
import test from "node:test";
import { artifactHash } from "../../ops/platform/artifact-build-inputs.mjs";
import { assertFrontendBuildkitSource, assertPrivateBuildkitSource, readPrivateBuildkitEvidence } from "./private-buildkit-evidence.mjs";

import { verifyTestedFrontendArchive } from "./tested-frontend-image.mjs";

const repository = "princessdardan/lash-her-course-api";
const source = `https://github.com/${repository}.git`;
const commit = "a".repeat(40);
const authority = { repository, commit, kind: "runtime" };
const ociManifest = "application/vnd.oci.image.manifest.v1+json";
const slsa = "https://slsa.dev/provenance/v1", spdx = "https://spdx.dev/Document";
const bytes = value => Buffer.from(JSON.stringify(value));

function fixture() {
  const runnable = artifactHash("runnable");
  const subject = [{ name: "pkg:docker/lash-her-course-api", digest: { sha256: runnable.slice(7) } }];
  const root = { configSource: { path: "Dockerfile" }, request: { args: { target: "runtime", "vcs:source": source,
    "vcs:revision": commit, "vcs:localdir:context": "." } } };
  const vcs = { source, revision: commit, "localdir:context": "." };
  const provenance = { _type: "https://in-toto.io/Statement/v1", predicateType: slsa, subject,
    predicate: { buildDefinition: { buildType: "https://github.com/moby/buildkit/blob/master/docs/attestations/slsa-definitions.md",
      externalParameters: { configSource: { path: "Dockerfile" }, request: { root } } }, runDetails: { metadata: { buildkit_metadata: { vcs } } } } };
  const sbom = { _type: "https://in-toto.io/Statement/v0.1", predicateType: spdx, subject,
    predicate: { spdxVersion: "SPDX-2.3", packages: [{ name: "synthetic" }] } };
  const layer = value => ({ mediaType: "application/vnd.in-toto+json", digest: artifactHash(bytes(value)),
    size: bytes(value).length, annotations: { "in-toto.io/predicate-type": value.predicateType } });
  const resolve = (mutateManifest = () => {}, mutateIndex = () => {}) => {
    const manifest = { schemaVersion: 2, mediaType: ociManifest, layers: [layer(provenance), layer(sbom)] };
    mutateManifest(manifest);
    const index = { schemaVersion: 2, manifests: [{ digest: runnable, platform: { os: "linux", architecture: "amd64" } },
      { digest: artifactHash(bytes(manifest)), size: bytes(manifest).length, mediaType: ociManifest,
        platform: { os: "unknown", architecture: "unknown" }, annotations: { "vnd.docker.reference.digest": runnable,
          "vnd.docker.reference.type": "attestation-manifest" } }] };
    mutateIndex(index);
    const blobs = new Map([[artifactHash(bytes(provenance)), bytes(provenance)], [artifactHash(bytes(sbom)), bytes(sbom)]]);
    return { index, manifest, blobs, verify: (readManifest = () => bytes(manifest), readBlob = digest => blobs.get(digest)) =>
      readPrivateBuildkitEvidence(bytes(index), authority, readManifest, readBlob) };
  };
  return { provenance, sbom, resolve, root, vcs };
}

test("reads the original BuildKit path-checkout evidence and SPDX from the exact OCI index", () => {
  const f = fixture(), output = f.resolve().verify();
  assert.deepEqual(JSON.parse(output.provenance), f.provenance);
  assert.deepEqual(JSON.parse(output.sbom), f.sbom);
});

test("refuses a wrong source, target, inconsistent VCS claims, or a substituted signed OCI layer", () => {
  for (const change of [
    f => { f.vcs.source = "https://github.com/other/repo.git"; },
    f => { f.root.request.args["vcs:revision"] = "b".repeat(40); },
    f => { f.root.request.args.target = "migration"; },
    f => { f.root.request.args["vcs:localdir:context"] = "elsewhere"; },
    f => { f.provenance.predicate.buildDefinition.resolvedDependencies = [{ uri: source, digest: { sha1: "b".repeat(40) } }]; },
    f => { f.sbom.subject = [{ digest: { sha256: "c".repeat(64) } }]; },
    f => { f.sbom.predicate.packages = []; },
  ]) {
    const f = fixture(); change(f); assert.throws(() => f.resolve().verify());
  }
  assert.throws(() => fixture().resolve().verify(() => bytes({})));
  assert.throws(() => fixture().resolve().verify(undefined, () => bytes({})));
  assert.throws(() => fixture().resolve(value => { value.layers[1].urls = ["https://example.com"]; }).verify());
});

test("supports the previous BuildKit predicate only with the same exact path, source and target claims", () => {
  const f = fixture();
  const evidence = { predicateType: "https://slsa.dev/provenance/v0.2", predicate: { buildType: "https://mobyproject.org/buildkit@v1",
    invocation: { configSource: { entryPoint: "Dockerfile" }, parameters: { root: f.root } },
    metadata: { "https://mobyproject.org/buildkit@v1#metadata": { vcs: f.vcs } }, materials: [] } };
  assert.doesNotThrow(() => assertPrivateBuildkitSource(evidence, authority));
  evidence.predicate.invocation.parameters.root.request.args["vcs:source"] = "https://github.com/other/repo.git";
  assert.throws(() => assertPrivateBuildkitSource(evidence, authority));
});

test("only the Community public API target can supply the Community runtime index", () => {
  const f = fixture(), community = "princessdardan/lash-her-community-api";
  f.vcs.source = f.root.request.args["vcs:source"] = `https://github.com/${community}.git`;
  for (const target of ["runtime", "worker", "migration"]) {
    f.root.request.args.target = target;
    assert.throws(() => assertPrivateBuildkitSource(f.provenance, { repository: community, commit, kind: "runtime" }));
  }
  f.root.request.args.target = "api";
  assert.doesNotThrow(() => assertPrivateBuildkitSource(f.provenance, { repository: community, commit, kind: "runtime" }));
  assert.throws(() => assertPrivateBuildkitSource(f.provenance, { repository: community, commit, kind: "migration" }));
  f.root.request.args.target = "migration";
  assert.doesNotThrow(() => assertPrivateBuildkitSource(f.provenance, { repository: community, commit, kind: "migration" }));
});

test("frontend raw provenance pins both exact remote Git contexts and their Dockerfiles", () => {
  const repository = "princessdardan/lash-her-frontend";
  const git = `https://github.com/${repository}.git#${commit}`;
  for (const kind of ["gateway", "frontend-migration"]) {
    const f = fixture();
    const record = f.provenance.predicate.buildDefinition;
    const uri = kind === "gateway" ? `${git}:ops/gateway` : git;
    const recipe = kind === "gateway" ? "Dockerfile" : "ops/platform/Dockerfile.frontend-migration";
    const cfg = { uri, path: recipe, digest: { sha1: commit } };
    record.externalParameters = { configSource: cfg, request: { root: { configSource: structuredClone(cfg) } } };
    record.resolvedDependencies = [{ uri: git, digest: { sha1: commit } }];
    assert.doesNotThrow(() => assertFrontendBuildkitSource(f.provenance, { repository, kind, commit }));
    const checks = [v => { v.externalParameters.configSource.uri = `${git}:workspace`; },
      v => { v.externalParameters.request.root.configSource.path = "unreviewed/Dockerfile"; },
      v => { v.externalParameters.configSource.digest.sha1 = "b".repeat(40); },
      v => { v.resolvedDependencies = [{ uri: git, digest: { sha1: "b".repeat(40) } }]; }];
    const mediaType = "application/vnd.oci.image.index.v1+json";
    const { index, manifest, blobs } = f.resolve(undefined, index => { index.mediaType = mediaType; });
    const top = bytes({ schemaVersion: 2, mediaType, manifests: [{ mediaType, digest: artifactHash(bytes(index)),
      size: bytes(index).length, annotations: { "io.containerd.image.name": "docker.io/library/lash-her-" + kind + ":ci",
        "org.opencontainers.image.ref.name": "ci" } }] });
    for (const content of [bytes(index), bytes(manifest)]) blobs.set(artifactHash(content), content);
    const read = name => name === "index.json" ? top : blobs.get("sha256:" + name.split("/").at(-1));
    assert.equal(verifyTestedFrontendArchive({ component: kind, commit, read }), artifactHash(bytes(index)));
    assert.throws(() => verifyTestedFrontendArchive({ component: kind, commit: "b".repeat(40), read }));
    assert.throws(() => verifyTestedFrontendArchive({ component: kind, commit,
      read: name => name === "index.json" ? top : bytes({ modified: true }) }));
    for (const mutate of checks) {
      const unsafe = structuredClone(f.provenance);
      mutate(unsafe.predicate.buildDefinition);
      assert.throws(() => assertFrontendBuildkitSource(unsafe, { repository, kind, commit }));
    }
  }
});
