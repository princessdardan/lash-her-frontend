import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream, lstatSync, mkdirSync, readFileSync, statfsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ARTIFACT_COMPONENTS, artifactHash, isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { readArtifactEvidence } from "../../ops/platform/artifact-reuse.mjs";
import { verifyCompletedPrivateQualification } from "./private-candidate-qualification.mjs";
import { preparePrivateEc2Delivery } from "./private-ec2-delivery.mjs";
import { verifyOfflinePrivateRollback, verifySealedCandidateSignature } from "./private-image-evidence.mjs";
import { privateQualificationSourceApi, privateSourceFailureCategory } from "./release-source-authority.mjs";
import { requireAnonymousDenial, requirePrivatePackage } from "./private-registry-evidence.mjs";
import { privateCustodyRepository, sealedQualificationTag, verifyPrivateOciLayout,
  verifyRegisteredStagingCompletion } from "./private-staging-delivery.mjs";

const privatePackage = "lash-her-private-course-migration";
const maxArchive = 256 * 1024 ** 2;
const unpacker = fileURLToPath(new URL("./private-qualification-custody.py", import.meta.url));

export function sealedStagingLayer(bytes, digest) {
  assert.ok(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= 32_768);
  assert.ok(isArtifactDigest(digest) && artifactHash(bytes) === digest);
  const manifest = JSON.parse(bytes);
  assert.ok(manifest.schemaVersion === 2 && manifest.mediaType === "application/vnd.oci.image.manifest.v1+json" &&
    manifest.artifactType === "application/vnd.lashher.private-qualification.v1" && manifest.subject === undefined &&
    Array.isArray(manifest.layers) && manifest.layers.length === 1);
  const [layer] = manifest.layers;
  assert.ok(layer.mediaType === "application/gzip" && layer.urls === undefined &&
    layer.annotations?.["org.opencontainers.image.title"] === "evidence.tar.gz" &&
    isArtifactDigest(layer.digest) && Number.isSafeInteger(layer.size) && layer.size > 0 && layer.size <= maxArchive);
  return layer;
}

async function verifyArchive(file, layer) {
  const stat = lstatSync(file);
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size === layer.size);
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(file, { flags: constants.O_RDONLY | constants.O_NOFOLLOW })) {
    size += chunk.length;
    assert.ok(size <= layer.size);
    hash.update(chunk);
  }
  assert.equal(size, layer.size);
  assert.equal("sha256:" + hash.digest("hex"), layer.digest);
}

function command(program, args, { home, registry } = {}, timeout = 60_000) {
  const env = { PATH: process.env.PATH, ...(home && { HOME: home }), ...(registry && { DOCKER_CONFIG: registry }) };
  return execFileSync(program, args, { env, timeout, maxBuffer: 65_536, stdio: ["ignore", "pipe", "ignore"] });
}

function orasReader(registry) {
  assert.ok(isAbsolute(registry));
  const config = join(registry, "config.json");
  const mode = lstatSync(config);
  assert.ok(mode.isFile() && mode.nlink === 1 && mode.size > 0 && mode.size <= 65_536);
  return (args, timeout) => command("oras", [...args, args[0] === "cp" ? "--from-registry-config" : "--registry-config", config],
    { home: registry, registry }, timeout);
}

export async function prepareAutomaticStagingIntake({ api, packageMetadata, run, upstream, pins, sourceRoot, directory,
  request = globalThis.fetch, now = Date.now }) {
  const { invocation, revisions, botId } = upstream;
  const trust = Object.fromEntries(["public", "private"].map(kind => [kind,
    { bytes: readArtifactEvidence(pins.roots[kind].path), sha256: pins.roots[kind].sha256 }]));
  const { runId, commit } = invocation;
  const tag = sealedQualificationTag(runId, commit);
  const resolveTag = async reference => {
    const digest = run(["resolve", reference]).toString("utf8").trim();
    assert.ok(isArtifactDigest(digest));
    return digest;
  };
  requirePrivatePackage(await packageMetadata(privatePackage), privatePackage, "course");
  const sealedDigest = await resolveTag(tag);
  await requireAnonymousDenial(privatePackage, sealedDigest, request);
  const automatic = { ...invocation, botId, sealedDigest, resolveTag };
  const layer = sealedStagingLayer(run(["manifest", "fetch", "--output", "-", `${privateCustodyRepository}@${sealedDigest}`]), sealedDigest);
  mkdirSync(directory, { mode: 0o700 });
  const capacity = statfsSync(directory);
  assert.ok(capacity.bavail * capacity.bsize >= 10 * 1024 ** 3, "Bounded staging intake space required");
  const archive = join(directory, "sealed.tar.gz");
  run(["blob", "fetch", "--output", archive, `${privateCustodyRepository}@${layer.digest}`], 5 * 60_000);
  await verifyArchive(archive, layer);
  const custody = join(directory, "custody");
  command("python3", ["-B", unpacker, archive, custody]);
  const sealed = join(custody, "sealed");
  const expectedHash = readArtifactEvidence(join(sealed, "candidate-sha256")).toString().trim();
  const current = { file: join(sealed, "release.candidate.json"), bundle: join(sealed, "manifest-bundle.json"),
    expectedHash, trust, sourceRoot, evidence: join(custody, "evidence") };
  const candidate = verifySealedCandidateSignature(current);
  await verifyRegisteredStagingCompletion(candidate, automatic);
  const completed = await verifyCompletedPrivateQualification(api, candidate.qualificationWorkflow, now(), { allowAutomatic: true });
  assert.ok(Date.parse(completed.completedAt) + 3 * 3600_000 > now() + 2 * 3600_000, "Full host lifetime required");
  assert.deepEqual(Object.fromEntries(Object.entries(candidate.sources).map(([service, source]) => [service, source.commit])), revisions);
  const compatibilityFile = join(sealed, "compatibility-proof.json");
  const rollbackInputs = { current, previous: pins.predecessor, trust, compatibilityFile,
    compatibilityBundle: join(sealed, "compatibility-bundle.json"),
    compatibilityHash: artifactHash(readArtifactEvidence(compatibilityFile)) };
  const rollback = verifyOfflinePrivateRollback(rollbackInputs);
  const layouts = join(directory, "layouts"), historical = join(directory, "historical");
  mkdirSync(layouts, { mode: 0o700 });
  mkdirSync(historical, { mode: 0o700 });
  const copy = (image, destination) => {
    run(["cp", "--to-oci-layout", image, `${destination}:owned`], 10 * 60_000);
    verifyPrivateOciLayout(destination, image.split("@")[1]);
    return destination;
  };
  const historicalLayouts = {};
  for (const { key, local } of ARTIFACT_COMPONENTS) {
    copy(candidate.artifacts[key].image, join(layouts, local));
    if (Object.hasOwn(rollback.rollbackImages, key)) historicalLayouts[key] = copy(rollback.rollbackImages[key], join(historical, local));
  }
  const evidence = { ...rollbackInputs, layouts, historicalLayouts };
  const preparedDirectory = join(directory, "prepared");
  const packet = await preparePrivateEc2Delivery({ ...evidence, api, automatic, output: preparedDirectory, now });
  assert.ok(Date.parse(packet.expiresAt) > now() + 2 * 3600_000, "Full host lifetime required after intake");
  requirePrivatePackage(await packageMetadata(privatePackage), privatePackage, "course");
  const preparedBytes = readArtifactEvidence(join(preparedDirectory, "prepared-ec2-oci.json"));
  return { api, evidence, automatic, preparedDirectory, preparedBytes, expectedUploadManifestSha256: artifactHash(preparedBytes) };
}

export function privateStagingReaders(env = process.env) {
  assert.equal(env.PRIVATE_EC2_STAGING_ENABLED, "true");
  assert.equal(env.GITHUB_WORKFLOW_REF,
    "princessdardan/lash-her-course-api/.github/workflows/private-ephemeral-staging.yml@refs/heads/main");
  assert.equal(env.GITHUB_EVENT_NAME, "workflow_run");
  assert.equal(env.GITHUB_RUN_ATTEMPT, "1");
  const registry = env.DOCKER_CONFIG;
  assert.ok(typeof registry === "string" && isAbsolute(registry));
  process.umask(0o077);
  const api = privateQualificationSourceApi(env.PRIVATE_QUALIFICATION_SOURCE_TOKEN);
  const packageToken = env.GH_TOKEN;
  assert.ok(packageToken);
  // Offline source checks invoke Git and Python. Neither inherits a token.
  delete process.env.PRIVATE_QUALIFICATION_SOURCE_TOKEN;
  delete process.env.GH_TOKEN;
  // GH is confined to the fixed package metadata request. ORAS and the
  // offline verifier never inherit source or package tokens.
  const packageMetadata = name => {
    assert.equal(name, privatePackage);
    return JSON.parse(execFileSync("gh", ["api", "--method", "GET", "-H", "X-GitHub-Api-Version: 2026-03-10",
      "users/princessdardan/packages/container/" + name], { timeout: 30_000, maxBuffer: 32_768, stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: env.PATH, HOME: registry, GH_TOKEN: packageToken } }));
  };
  const run = orasReader(registry);
  return { api, packageMetadata, run };
}

export async function prepareHostedAutomaticStagingIntake(env = process.env) {
  const { RUNNER_TEMP: temp, GITHUB_WORKSPACE: sourceRoot } = env;
  assert.ok([temp, sourceRoot].every(path => typeof path === "string" && isAbsolute(path)));
  const config = name => JSON.parse(readFileSync(join(temp, name)));
  return prepareAutomaticStagingIntake({ ...privateStagingReaders(env),
    upstream: config("private-staging-upstream.json"), pins: config("private-staging-trust.json"), sourceRoot,
    directory: join(temp, "private-staging-intake") });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await prepareHostedAutomaticStagingIntake();
    console.log("Completed automatic staging custody and exact launch inputs verified");
  } catch (error) {
    process.stderr.write(`Private staging intake refused (${privateSourceFailureCategory(error)})\n`);
    process.exitCode = 1;
  }
}
