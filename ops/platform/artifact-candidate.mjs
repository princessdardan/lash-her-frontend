import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { SOURCE_REPOSITORIES, githubSourceApi, readBoundedJson, sourceContextFromEnvironment } from "./release-inputs.mjs";
import { SOURCE_APPROVAL_MODE, AUTOMATIC_SOURCE_APPROVAL_MODE, SOURCE_OPERATOR_ID, SOURCE_REPOSITORY_IDS, assertSourceContext,
  hasCandidateSourceApproval, isAutomaticSourceEvent, isGithubId, isRevision, sourceBranchFor } from "./source-policy.mjs";
import { verifySourceCheckouts } from "./source-checkout.mjs";
import { localImageId } from "./local-images.mjs";
import { bindCommunityMediaRecovery, communityMediaSourceHashes } from "./community-media-recovery.mjs";
import { privateTlsPolicies } from "./configuration.mjs";
import { frontendMigrationArtifact } from "./frontend-migration.mjs";
import { resolveQualificationTargetProfile, STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE } from "./qualification-target-profile.mjs";
import { verifyRecordedRuntime } from "../gateway/runtime/verify.mjs";
import { ARTIFACT_COMPONENTS, ARTIFACT_PLATFORM, artifactBuildInputs, artifactRepository, isArtifactDigest } from "./artifact-build-inputs.mjs";
import { artifactCommand, assertAttestationRun, attestationArguments, catalogName, imagePlanOutputs, planReleaseArtifacts,
  readArtifactEvidence, readReuseCatalog, reusableArtifactRecord, writeImageReuseCatalog } from "./artifact-reuse.mjs";

export { ARTIFACT_COMPONENTS };
const hash = (value) => `sha256:${createHash("sha256").update(value).digest("hex")}`;

export async function verifyPrivateApiPackages(token, fetch = globalThis.fetch) {
  if (!token) throw new Error("Coordinator package read access required");
  const owner = SOURCE_REPOSITORIES.frontend.split("/")[0];
  const expected = new Set(ARTIFACT_COMPONENTS.filter(component => component.source !== "frontend").map(component => component.image));
  const verified = new Set();
  for (let page = 1; page <= 5; page++) {
    const url = `https://api.github.com/users/${owner}/packages?package_type=container&visibility=private&per_page=100&page=${page}`;
    const rows = await readBoundedJson(await fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2026-03-10" },
      redirect: "error", signal: AbortSignal.timeout(10_000),
    }));
    if (!Array.isArray(rows) || rows.length > 100) throw new Error("Package visibility inventory unavailable");
    for (const row of rows) {
      if (!expected.has(row?.name)) continue;
      if (verified.has(row.name) || row.visibility !== "private" || row.package_type !== "container" ||
        row.owner?.login !== owner || String(row.owner.id) !== SOURCE_OPERATOR_ID) {
        throw new Error("Exact private API package required before publication");
      }
      verified.add(row.name);
    }
    if (verified.size === expected.size) return;
    if (rows.length < 100) break;
  }
  throw new Error("All four existing API packages must be visible as private before publication");
}

export function verifyFrontendSchemaSummary(summary, artifact, sourceCommit) {
  const required = ["fresh-apply", "already-current", "data-bearing-upgrade", "lock-contention", "pending-chain-refusal",
    "lineage-refusal", "schema-refusal", "runtime-privilege-refusal", "tls-certificate-refusal", "exact-artifact-production-promotion"];
  if (summary?.status !== "FRONTEND_MIGRATION_OWNED_POSTGRES_PASS" || summary.postgresMajor !== 18 || summary.providerTouched !== false ||
      !/^[a-f0-9]{40}$/u.test(sourceCommit ?? "") || summary.sourceCommit !== sourceCommit || summary.packagedCliVerified !== true ||
      summary.sqlArtifactSha256 !== artifact.sqlArtifactSha256 || summary.contractManifestSha256 !== artifact.contractManifestSha256 ||
      !/^[a-f0-9]{64}$/u.test(summary.schemaBaselineSha256 ?? "") || /^0+$/u.test(summary.schemaBaselineSha256) ||
      !Array.isArray(summary.checks) || !required.every((name) => summary.checks.includes(name))) throw new Error("Exact frontend CI schema summary required");
  if (artifact.contractPhase === "p2" && (summary.contractPhase !== "p2" ||
    summary.phase2ContractManifestSha256 !== artifact.phase2ContractManifestSha256)) throw new Error("Exact phase 2 frontend CI schema summary required");
  return summary.schemaBaselineSha256;
}

const frontendSchemaArtifactName = "frontend-operator-schema-summary";

export async function hasFrontendCiSchemaSummary(source, api) {
  if (!isGithubId(source.ciRunId) || !isRevision(source.commit)) throw new Error("Exact frontend CI source required");
  const list = await api(`/repos/${SOURCE_REPOSITORIES.frontend}/actions/runs/${source.ciRunId}/artifacts?name=${frontendSchemaArtifactName}&per_page=100`);
  if (!Array.isArray(list.artifacts) || list.artifacts.length !== list.total_count) throw new Error("Frontend CI artifact history unavailable");
  for (const artifact of list.artifacts) {
    const run = artifact.workflow_run;
    if (artifact.name !== frontendSchemaArtifactName || typeof artifact.expired !== "boolean" ||
        String(run?.id) !== source.ciRunId || run.head_sha !== source.commit || run.head_branch !== "main" ||
        String(run.repository_id) !== SOURCE_REPOSITORY_IDS.frontend || String(run.head_repository_id) !== SOURCE_REPOSITORY_IDS.frontend ||
        !Number.isSafeInteger(artifact.size_in_bytes) || artifact.size_in_bytes < 1 || artifact.size_in_bytes > 8_000_000) {
      throw new Error("Exact frontend CI artifact required");
    }
  }
  const available = list.artifacts.filter(artifact => !artifact.expired);
  if (available.length > 1) throw new Error("Ambiguous frontend CI schema artifacts");
  return available.length === 1;
}

function boundedSchemaBytes(file) {
  const metadata = lstatSync(file);
  if (!metadata.isFile() || metadata.size < 1 || metadata.size > 2_000_000) throw new Error("Frontend schema summary size refused");
  return readFileSync(file);
}

export function bindFrontendSchemaEvidence(ciBytes, rehearsal, artifact, sourceCommit, migrationDigest) {
  const schema = verifyFrontendSchemaSummary(rehearsal, artifact, sourceCommit);
  if (!/^sha256:[0-9a-f]{64}$/u.test(migrationDigest ?? "") || /^sha256:0+$/u.test(migrationDigest) ||
      rehearsal.migrationImageDigest !== migrationDigest) throw new Error("Exact candidate frontend migration rehearsal required");
  if (ciBytes !== undefined && verifyFrontendSchemaSummary(JSON.parse(ciBytes), artifact, sourceCommit) !== schema) {
    throw new Error("Frontend CI and candidate schema baseline mismatch");
  }
  return { schemaBaselines: { 18: schema }, ...(ciBytes === undefined
    ? { candidateRehearsalSha256: hash(JSON.stringify(rehearsal)) }
    : { ciSummarySha256: hash(ciBytes) }) };
}

function frontendSchemaReceipt(directory, proof, frontend, digest) {
  const selected = JSON.parse(boundedSchemaBytes(join(directory, "frontend-schema-selection.json")));
  const source = proof.sources.frontend;
  if (selected.ciRunId !== source.ciRunId || selected.ciAttempt !== source.ciAttempt || selected.sourceCommit !== source.commit ||
      !["ci", "candidate-rehearsal"].includes(selected.origin)) throw new Error("Frontend schema evidence selection refused");
  const ciBytes = selected.origin === "ci" ? boundedSchemaBytes(join(directory, "frontend-schema-evidence/frontend-schema-summary.json")) : undefined;
  const rehearsal = JSON.parse(boundedSchemaBytes(join(directory, "frontend-migration-rehearsal.json")));
  return bindFrontendSchemaEvidence(ciBytes, rehearsal, frontend, source.commit, digest);
}

async function prepareFrontendSchemaEvidence(directory, frontendRoot, proof) {
  const source = proof.sources.frontend;
  const available = await hasFrontendCiSchemaSummary(source, githubSourceApi(process.env.GH_TOKEN));
  if (available) {
    const destination = join(directory, "frontend-schema-evidence");
    mkdirSync(destination, { mode: 0o700 });
    command("gh", ["run", "download", source.ciRunId, "--repo", SOURCE_REPOSITORIES.frontend,
      "--name", frontendSchemaArtifactName, "--dir", destination]);
    const ciBytes = boundedSchemaBytes(join(destination, "frontend-schema-summary.json"));
    verifyFrontendSchemaSummary(JSON.parse(ciBytes), frontendMigrationArtifact(frontendRoot), source.commit);
  }
  const selection = { ciRunId: source.ciRunId, ciAttempt: source.ciAttempt, sourceCommit: source.commit,
    origin: available ? "ci" : "candidate-rehearsal" };
  writeFileSync(join(directory, "frontend-schema-selection.json"), JSON.stringify(selection) + "\n", { mode: 0o600, flag: "wx" });
}

export function assertBuilderSource(provenance, repository, commit) {
  const entries = [];
  function visit(value) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value.materials)) entries.push(...value.materials);
    if (value.configSource) entries.push(value.configSource);
    for (const child of Object.values(value)) visit(child);
  }
  visit(provenance);
  if (!entries.some((entry) => {
    if (entry?.digest?.sha1 !== commit || typeof entry.uri !== "string") return false;
    try {
      const url = new URL(entry.uri.replace(/^git\+/u, ""));
      return url.protocol === "https:" && url.host === "github.com" && !url.username && !url.password &&
        [new URL(repository).pathname, new URL(repository).pathname.replace(/\.git$/u, "")].includes(url.pathname);
    } catch { return false; }
  })) throw new Error("Builder provenance source mismatch");
}

export function assertSbom(value) {
  let found = false;
  function visit(value) {
    if (!value || typeof value !== "object") return;
    if (typeof value.spdxVersion === "string" && value.spdxVersion.startsWith("SPDX-") && Array.isArray(value.packages) && value.packages.length) found = true;
    for (const child of Object.values(value)) visit(child);
  }
  visit(value);
  if (!found) throw new Error("Nonempty SPDX SBOM required");
}

function command(program, args) {
  return execFileSync(program, args, { encoding: "utf8", timeout: 120_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

function imageProvenanceCommands(image, workflow, bundle) {
  const args = attestationArguments(`oci://${image}`, workflow);
  return [
    ["gh", [...args, "--bundle-from-oci"]],
    ["gh", [...args, "--bundle", bundle]],
    ["docker", ["buildx", "imagetools", "inspect", image, "--format", "{{json .Provenance}}"]],
    ["docker", ["buildx", "imagetools", "inspect", image, "--format", "{{json .SBOM}}"]],
  ];
}

function validateImageProvenance(outputs, bundleBytes, source, producer, previous) {
  const [verification, localVerification, provenance, sbom] = outputs;
  assertAttestationRun(verification, producer.workflow);
  assertAttestationRun(localVerification, producer.workflow);
  assertBuilderSource(JSON.parse(provenance), source.repository, producer.sourceCommit);
  assertSbom(JSON.parse(sbom));
  if (previous && (hash(bundleBytes) !== previous.provenanceSha256 || hash(provenance) !== previous.builderProvenanceSha256 ||
      hash(sbom) !== previous.sbomSha256)) throw new Error("Historical immutable image evidence mismatch");
}

export function assertRegistryPlatform(bytes) {
  const index = JSON.parse(bytes);
  if (!Array.isArray(index?.manifests)) throw new Error("Immutable registry platform required");
  const isAttestation = manifest => manifest.annotations?.["vnd.docker.reference.type"] === "attestation-manifest";
  const images = index.manifests.filter(manifest => !isAttestation(manifest));
  if (images?.length !== 1 || images[0].platform?.architecture !== "amd64" || images[0].platform?.os !== "linux" ||
      !isArtifactDigest(images[0].digest) || index.manifests.filter(isAttestation).some(manifest =>
        manifest.platform?.architecture !== "unknown" || manifest.platform?.os !== "unknown" ||
        manifest.annotations?.["vnd.docker.reference.digest"] !== images[0].digest)) {
    throw new Error("Immutable registry platform required");
  }
}

async function verifyPriorImage(_component, source, record, bundle) {
  const outputs = [];
  for (const [program, args] of imageProvenanceCommands(record.image, record.producer.workflow, bundle)) {
    outputs.push(await artifactCommand(program, args));
  }
  assertRegistryPlatform(await artifactCommand("docker", ["buildx", "imagetools", "inspect", "--raw", record.image]));
  validateImageProvenance(outputs, readArtifactEvidence(bundle), source, record.producer, record);
}

// Source checkouts must be verified before running their repository-owned CLI.
export function verifyArtifactRuntime(directory, sourceRoot, component, image) {
  const scan = JSON.parse(readFileSync(join(directory, `${component.local}-scan.json`), "utf8"));
  if (scan.ArtifactName !== image || scan.Metadata?.ImageConfig?.architecture !== "amd64" || !Array.isArray(scan.Results) || scan.Results.length === 0 ||
      scan.Results.some((item) => item.Vulnerabilities?.some((v) => ["HIGH", "CRITICAL"].includes(v.Severity)))) throw new Error("Artifact scan required");
  const sourceDirectory = join(sourceRoot, SOURCE_REPOSITORIES[component.source].split("/")[1]);
  if (component.source === "frontend") {
    verifyRecordedRuntime(directory, component.local, image, sourceDirectory);
  } else {
    const apiSourceDirectory = realpathSync(sourceDirectory);
    const receipt = command(process.execPath, [join(apiSourceDirectory, "ops/runtime/verify.mjs"), "--recorded",
      directory, component.local, image, apiSourceDirectory]);
    if (receipt.trim() !== "PATCHED_RUNTIME_RECORD_VERIFIED") throw new Error("Repository-owned runtime verification required");
    const record = JSON.parse(readFileSync(join(directory, `${component.local}-runtime/verification.json`), "utf8"));
    if (!record.image?.RepoDigests?.includes(image)) throw new Error("Exact candidate runtime image proof required");
  }
}

export function assertCandidateSourceApproval(proof, context, { requirePhase2 = false } = {}) {
  const phase2 = [4, 5].includes(proof?.version), reviewedBytes = proof?.version === 5;
  const automatic = isAutomaticSourceEvent(context.event);
  assertSourceContext(context, { requirePhase2: requirePhase2 || phase2 });
  const approval = proof?.sourceApproval;
  if ((!phase2 && (requirePhase2 || proof?.version !== 3 || context.contractPhase !== undefined || proof.contractPhase !== undefined || proof.phase2ContractManifestSha256 !== undefined)) ||
      (phase2 && (proof.contractPhase !== "p2" || proof.phase2ContractManifestSha256 !== context.phase2ContractManifestSha256)) ||
      proof.workflowSha !== context.workflowSha || proof.workflowRef !== context.workflowRef ||
      proof.contractManifestSha256 !== context.contractManifestSha256 ||
      (reviewedBytes ? context.contractRevisionPolicy !== "reviewed-bytes" ||
        !isDeepStrictEqual(proof.phase2ContractRevisions, context.phase2ContractRevisions) :
        Object.hasOwn(proof, "phase2ContractRevisions") || (phase2 &&
          (context.phase2ContractRevisions.course !== context.revisions.course ||
           context.phase2ContractRevisions.community !== context.revisions.community))) ||
      approval?.mode !== (automatic ? AUTOMATIC_SOURCE_APPROVAL_MODE : SOURCE_APPROVAL_MODE) ||
      !hasCandidateSourceApproval(proof, { sourceProof: true }) ||
      (automatic && (!reviewedBytes || approval.trigger.event !== context.event || approval.trigger.source !== context.hint.source ||
        approval.trigger.commit !== context.hint.sha || approval.trigger.actorGithubUserId !== context.actorId ||
        (context.event === "workflow_run" && (approval.trigger.ciRunId !== context.hint.runId ||
          approval.trigger.ciAttempt !== context.hint.runAttempt)))) ||
      approval.runId !== context.runId || String(approval.runAttempt) !== context.runAttempt ||
      approval.verifiedAt !== proof.checkedAt || !Number.isFinite(Date.parse(proof.checkedAt))) {
    throw new Error("Operator-dispatched candidate source receipt required");
  }
  for (const [name, repository] of Object.entries(SOURCE_REPOSITORIES)) {
    const source = proof.sources?.[name];
    if (source?.repository !== `https://github.com/${repository}.git` || source.repositoryId !== SOURCE_REPOSITORY_IDS[name] ||
        source.commit !== context.revisions[name] || source.branch !== sourceBranchFor(name, context.branch) || source.requiredChecks !== "passed" ||
        !/^[1-9][0-9]{0,19}$/u.test(source.ciRunId ?? "") || !Number.isSafeInteger(source.ciAttempt) || source.ciAttempt < 1 ||
        !/^sha256:[0-9a-f]{64}$/u.test(source.ciWorkflowSha256 ?? "") || /^sha256:0+$/u.test(source.ciWorkflowSha256) ||
        typeof source.branchProtected !== "boolean") throw new Error("Candidate source or CI pin mismatch");
  }
  return approval;
}

function candidateSourceContext(proof, environment, sourceRoot) {
  return sourceContextFromEnvironment({ ...environment, SOURCE_BRANCH: proof.workflowRef?.replace(/^refs\/heads\//u, ""),
    FRONTEND_REVISION: proof.sources?.frontend?.commit, COURSE_REVISION: proof.sources?.course?.commit,
    COMMUNITY_REVISION: proof.sources?.community?.commit }, join(sourceRoot, "lash-her-frontend"), { historicalPhase1: proof.version === 3 });
}

function confirmSelectedReuse(reused, component, proof, runnerTemp, verifiedCatalogs) {
  const { workflow, manifestSha256, releaseId } = reused.catalog;
  const name = catalogName(workflow);
  const directory = join(runnerTemp, "platform-reuse-inputs", name);
  let signed = verifiedCatalogs.get(name);
  if (!signed) {
    signed = readReuseCatalog(directory, workflow, proof);
    const args = attestationArguments(signed.file, workflow);
    assertAttestationRun(command("gh", [...args, "--bundle", signed.bundle]), workflow);
    if (hash(readArtifactEvidence(signed.file)) !== signed.sha256) throw new Error("Reuse catalog changed during verification");
    verifiedCatalogs.set(name, signed);
  }
  const bundle = join(directory, `${component.local}-bundle.json`);
  if (signed.sha256 !== manifestSha256 || signed.candidate.releaseId !== releaseId ||
      !isDeepStrictEqual(signed.candidate.artifacts[component.key], reused.record) || reused.bundle !== bundle) {
    throw new Error("Reused image must match its signed catalog");
  }
  return bundle;
}

// This produces a signed-build candidate, never an approved runtime release.
export function collectArtifactCandidate(directory, sourceRoot, environment = process.env) {
  const proof = JSON.parse(readFileSync(join(directory, "source-checks.json"), "utf8"));
  if (environment.GITHUB_REPOSITORY !== SOURCE_REPOSITORIES.frontend || environment.GITHUB_SHA !== proof.workflowSha ||
      environment.GITHUB_REF !== proof.workflowRef || proof.workflowRef !== "refs/heads/main" ||
      !/^\d+$/u.test(environment.GITHUB_RUN_ID ?? "") || !/^\d+$/u.test(environment.GITHUB_RUN_ATTEMPT ?? "")) throw new Error("Verified coordinator context required");
  const sourceApproval = assertCandidateSourceApproval(proof, candidateSourceContext(proof, environment, sourceRoot), { requirePhase2: true });
  const phase2 = verifySourceCheckouts(sourceRoot, proof.sources, { requirePhase2: true, reviewedRevisions: proof.phase2ContractRevisions });
  const candidate = JSON.parse(readFileSync(new URL("./release.candidate.json", import.meta.url), "utf8"));
  candidate.releaseId = `p1-${environment.GITHUB_RUN_ID}-${environment.GITHUB_RUN_ATTEMPT}`;
  candidate.approval.releaseId = candidate.releaseId;
  candidate.sources = proof.sources;
  candidate.sourceApproval = sourceApproval;
  candidate.contractManifestSha256 = hash(readFileSync(join(sourceRoot, "lash-her-frontend/contracts/api-integration/v1/manifest.json")));
  candidate.contractPhase = "p2";
  candidate.phase2ContractManifestSha256 = phase2.phase2ContractManifestSha256;
  if (proof.version === 5) candidate.phase2ContractRevisions = phase2.phase2ContractRevisions;
  candidate.runtime = { composeSha256: hash(readFileSync(join(sourceRoot, "lash-her-frontend/ops/platform/compose.yaml"))),
    productionPostgresComposeSha256: hash(readFileSync(join(sourceRoot, "lash-her-frontend/ops/platform/compose.production-postgres.yaml"))),
    privateTlsPolicies: privateTlsPolicies(), ...communityMediaSourceHashes(join(sourceRoot, "lash-her-frontend")) };
  const frontend = frontendMigrationArtifact(join(sourceRoot, "lash-her-frontend"));
  candidate.frontendMigration = { sourceCommit: proof.sources.frontend.commit, sqlArtifactSha256: frontend.sqlArtifactSha256,
    contractPhase: "p2", phase2ContractManifestSha256: frontend.phase2ContractManifestSha256,
    contractManifestSha256: frontend.contractManifestSha256,
    ...frontendSchemaReceipt(directory, proof, frontend, environment.FRONTEND_MIGRATION_DIGEST) };
  candidate.buildWorkflow = { repository: SOURCE_REPOSITORIES.frontend, commit: proof.workflowSha, ref: proof.workflowRef,
    runId: environment.GITHUB_RUN_ID, attempt: environment.GITHUB_RUN_ATTEMPT };
  candidate.imageEvidenceVersion = 1;
  const plan = JSON.parse(readArtifactEvidence(join(environment.RUNNER_TEMP, "platform-image-plan.json")));
  const inputs = artifactBuildInputs(sourceRoot, proof);
  if (plan.version !== 1 || plan.workflowSha !== proof.workflowSha || plan.runId !== proof.sourceApproval.runId ||
      plan.runAttempt !== proof.sourceApproval.runAttempt || !isDeepStrictEqual(plan.inputs, inputs) ||
      !isDeepStrictEqual(Object.keys(plan.reuse ?? {}).sort(), ARTIFACT_COMPONENTS.map(({ key }) => key).sort())) {
    throw new Error("Image plan does not bind the current source proof");
  }
  const verifiedCatalogs = new Map();
  for (const component of ARTIFACT_COMPONENTS) {
    const digest = environment[`${component.env}_DIGEST`];
    if (!isArtifactDigest(digest)) throw new Error("Immutable artifact digest required");
    const image = `${artifactRepository(component)}@${digest}`;
    const source = proof.sources[component.source], reused = plan.reuse[component.key], previous = reused?.record;
    if (reused && (!reusableArtifactRecord(component, previous, inputs[component.key], source) || previous.image !== image ||
        environment[`${component.env}_BUNDLE`])) throw new Error("Wrong reused artifact");
    const producer = previous?.producer ?? { sourceCommit: source.commit, workflow: candidate.buildWorkflow };
    verifyArtifactRuntime(directory, sourceRoot, component, image);
    const bundlePath = reused ? confirmSelectedReuse(reused, component, proof, environment.RUNNER_TEMP, verifiedCatalogs) :
      environment[`${component.env}_BUNDLE`];
    if (!bundlePath || !environment.RUNNER_TEMP || !resolve(bundlePath).startsWith(`${resolve(environment.RUNNER_TEMP)}/`)) throw new Error("Runner-owned attestation bundle required");
    const outputs = imageProvenanceCommands(image, producer.workflow, bundlePath).map(([program, args]) => command(program, args));
    assertRegistryPlatform(command("docker", ["buildx", "imagetools", "inspect", "--raw", image]));
    const [verification, localVerification, provenance, sbom] = outputs;
    const bundle = readArtifactEvidence(bundlePath);
    validateImageProvenance(outputs, bundle, source, producer, previous);
    for (const [suffix, value] of [["verification.json", verification], ["bundle-verification.json", localVerification], ["buildkit-provenance.json", provenance], ["sbom.json", sbom], ["bundle.json", bundle]]) {
      writeFileSync(join(directory, `${component.local}-${suffix}`), value, { mode: 0o600, flag: "wx" });
    }
    candidate.artifacts[component.key] = { image, scan: "passed", sbomSha256: hash(sbom), provenanceSha256: hash(bundle),
      builderProvenanceSha256: hash(provenance), verificationSha256: hash(verification), platform: ARTIFACT_PLATFORM,
      buildInputsSha256: inputs[component.key], selectedSourceCommit: source.commit, producer,
      buildMode: reused ? "reused" : "built", ...(reused ? { reusedFrom: reused.catalog } : {}) };
    // The test harness consumes these exact pulled bytes under local aliases.
    command("docker", ["pull", "--platform", ARTIFACT_PLATFORM, image]);
    const [loaded] = JSON.parse(command("docker", ["image", "inspect", image]));
    if (loaded?.Os !== "linux" || loaded?.Architecture !== "amd64" || !loaded.RepoDigests?.includes(image) ||
        loaded.Config?.Labels?.["com.lashher.source.repository"] !== source.repository ||
        loaded.Config?.Labels?.["com.lashher.source.revision"] !== producer.sourceCommit) throw new Error("Immutable image producer labels required");
    command("docker", ["tag", image, `lash-her-${component.local}:p1-local`]);
    candidate.artifacts[component.key].localImageId = localImageId(command, image);
  }
  copyFileSync(join(directory, "source-checks.json"), join(directory, "verified-source-checks.json"));
  writeFileSync(join(directory, "release.candidate.json"), JSON.stringify(candidate, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  return candidate;
}

export function qualifyHarness(candidate, report, reportBytes = JSON.stringify(report), frontendReport = undefined) {
  const required = ["frontend-sdk-oidc-catalog-tls", "signed-project-and-public-route-boundaries", "authenticated-idempotent-enrollment",
    "private-peer-spoofing-and-direct-backend-denial", "signed-mux-only-exception", "publisher-projection-and-worker-loop",
    "actual-community-authority-client", "worker-restart-requested", "worker-recovered-after-restart",
    "public-tls-missing-workload-denied", "public-metrics-hidden", "private-course-tls-catalog",
    "private-application-credential-required", "private-community-peer-denied", "maintenance-holds-application-writes"];
  if (!Array.isArray(report?.records) || !required.every((name) => report.records.some((item) => item.name === name && item.passed === true)) ||
      !report.records.every((item) => item.passed === true) || !ARTIFACT_COMPONENTS.filter((component) => component.key !== "frontendMigration").every((component) =>
        /^sha256:[0-9a-f]{64}$/u.test(candidate?.artifacts?.[component.key]?.localImageId ?? "") &&
        candidate.artifacts[component.key].localImageId === report.images?.[component.local])) throw new Error("Exact candidate harness evidence required");
  const schema = verifyFrontendSchemaSummary(frontendReport, candidate.frontendMigration, candidate.sources?.frontend?.commit);
  const rehearsalSha256 = hash(JSON.stringify(frontendReport));
  if (frontendReport.migrationImageDigest !== candidate.artifacts?.frontendMigration?.image?.split("@")[1] ||
      (candidate.frontendMigration?.candidateRehearsalSha256 !== undefined &&
        candidate.frontendMigration.candidateRehearsalSha256 !== rehearsalSha256) ||
      schema !== candidate.frontendMigration?.schemaBaselines?.[18]) throw new Error("Exact candidate frontend migration rehearsal required");
  return { ...candidate, integration: { state: "passed", reportSha256: hash(reportBytes),
    frontendMigrationRehearsalSha256: rehearsalSha256,
    workloadProof: "signed-fixture", realVercelOidcVerified: false } };
}

export function bindStagingCandidateProfile(candidate, workflowRef) {
  if (workflowRef !== "refs/heads/main" || candidate.contractPhase !== "p2") return candidate;
  const profile = STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE;
  const selected = resolveQualificationTargetProfile(profile);
  const fields = ["sourceApproval", "integration", "workload", "approval", "frontendMigration"];
  const sourceNames = Object.keys(SOURCE_REPOSITORIES);
  const carriers = [candidate, ...fields.map((field) => candidate[field]), ...sourceNames.map((name) => candidate.sources?.[name])];
  if (candidate.version !== 2 || candidate.environment !== selected.environment ||
      candidate.buildWorkflow?.ref !== workflowRef || !isRevision(candidate.buildWorkflow.commit) ||
      candidate.buildWorkflow.commit !== candidate.sources?.frontend?.commit ||
      candidate.workload?.projectId !== selected.frontend.projectId ||
      candidate.workload?.environment !== selected.frontend.workloadEnvironment ||
      candidate.integration?.state !== "passed" || candidate.approval?.state !== "pending" ||
      candidate.approval?.approvedAt !== null || candidate.approval?.environment !== candidate.environment ||
      candidate.approval?.releaseId !== candidate.releaseId ||
      Object.keys(candidate.sources ?? {}).length !== sourceNames.length ||
      carriers.some((record) => !record || Object.getPrototypeOf(record) !== Object.prototype ||
        Object.hasOwn(record, "qualificationTargetProfile"))) throw new Error("Unapproved staging candidate and fixed profile required");
  const bind = (record) => ({ ...record, qualificationTargetProfile: profile });
  return { ...bind(candidate), version: 3,
    ...Object.fromEntries(fields.map((field) => [field, bind(candidate[field])])),
    sources: Object.fromEntries(sourceNames.map((name) => [name, bind(candidate.sources[name])])) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === "--verify-private-packages") {
      if (process.argv.length !== 3) throw new Error("Usage");
      await verifyPrivateApiPackages(process.env.GH_TOKEN);
      console.log("Verified private visibility for all four API packages");
      process.exit(0);
    } else if (process.argv[2] === "--plan-images") {
      if (process.argv.length !== 5) throw new Error("Usage");
      const directory = resolve(process.argv[3]), sourceRoot = resolve(process.argv[4]);
      const proof = JSON.parse(readArtifactEvidence(join(directory, "source-checks.json")));
      assertCandidateSourceApproval(proof, candidateSourceContext(proof, process.env, sourceRoot), { requirePhase2: true });
      verifySourceCheckouts(sourceRoot, proof.sources, { requirePhase2: true, reviewedRevisions: proof.phase2ContractRevisions });
      const scratch = join(process.env.RUNNER_TEMP, "platform-reuse-inputs");
      mkdirSync(scratch, { mode: 0o700 });
      const plan = await planReleaseArtifacts({ proof, sourceRoot, directory: scratch, force: process.env.FORCE_IMAGE_REBUILD === "true",
        api: githubSourceApi(process.env.GH_TOKEN), verifyImage: verifyPriorImage });
      writeFileSync(join(process.env.RUNNER_TEMP, "platform-image-plan.json"), JSON.stringify(plan, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      appendFileSync(process.env.GITHUB_OUTPUT, imagePlanOutputs(plan));
      console.log(`Selected ${Object.values(plan.reuse).filter(Boolean).length} verified immutable images for reuse`);
      process.exit(0);
    } else if (process.argv[2] === "--reuse-catalog") {
      if (process.argv.length !== 4) throw new Error("Usage");
      const directory = resolve(process.argv[3]);
      writeImageReuseCatalog(directory, join(directory, "manifest-bundle.json"));
      process.exit(0);
    } else if (["--prepare-frontend-schema", "--verify-frontend-rehearsal"].includes(process.argv[2])) {
      if (process.argv.length !== 5) throw new Error("Usage");
      const directory = resolve(process.argv[3]), sourceRoot = resolve(process.argv[4]);
      const proof = JSON.parse(readFileSync(join(directory, "source-checks.json"), "utf8"));
      const frontendRoot = join(sourceRoot, "lash-her-frontend");
      assertCandidateSourceApproval(proof, candidateSourceContext(proof, process.env, sourceRoot), { requirePhase2: true });
      if (process.argv[2] === "--prepare-frontend-schema") await prepareFrontendSchemaEvidence(directory, frontendRoot, proof);
      else frontendSchemaReceipt(directory, proof, frontendMigrationArtifact(frontendRoot), process.env.FRONTEND_MIGRATION_DIGEST);
      console.log("Frontend schema evidence checkpoint passed");
      process.exit(0);
    } else if (process.argv[2] === "--harness") {
      if (process.argv.length !== 5) throw new Error("Usage");
      const directory = resolve(process.argv[3]);
      const candidate = JSON.parse(readFileSync(join(directory, "release.candidate.json"), "utf8"));
      const sourceRoot = resolve(process.argv[4]);
      // Historical P1 recovery keeps its own source/proof semantics. A checkout
      // containing P2 can never select that path by omitting candidate fields.
      const requirePhase2 = existsSync(join(sourceRoot, "lash-her-frontend/contracts/api-integration/p2-candidate/manifest.json")) ||
        candidate.contractPhase !== undefined || candidate.phase2ContractManifestSha256 !== undefined;
      const phase2 = verifySourceCheckouts(sourceRoot, candidate.sources, {
        requirePhase2, reviewedRevisions: candidate.phase2ContractRevisions,
      });
      const finalProof = JSON.parse(readFileSync(join(directory, "source-checks.final.json"), "utf8"));
      const approval = assertCandidateSourceApproval(finalProof, candidateSourceContext(finalProof, process.env, sourceRoot), { requirePhase2 });
      if (candidate.sourceApproval?.runId !== approval.runId || candidate.sourceApproval?.runAttempt !== approval.runAttempt ||
          candidate.sourceApproval?.mode !== approval.mode || !isDeepStrictEqual(candidate.sourceApproval?.trigger, approval.trigger) ||
          !isDeepStrictEqual(candidate.phase2ContractRevisions, finalProof.phase2ContractRevisions) ||
          !isDeepStrictEqual(candidate.sources, finalProof.sources) || requirePhase2 && (candidate.contractPhase !== "p2" ||
          candidate.phase2ContractManifestSha256 !== phase2.phase2ContractManifestSha256 ||
          candidate.frontendMigration?.phase2ContractManifestSha256 !== phase2.phase2ContractManifestSha256 || candidate.frontendMigration?.contractPhase !== "p2"))
        throw new Error("Candidate source changed after harness");
      const reportBytes = readFileSync(join(directory, "container-harness.json"));
      const report = JSON.parse(reportBytes.toString("utf8"));
      const frontendReport = JSON.parse(readFileSync(join(directory, "frontend-migration-rehearsal.json"), "utf8"));
      const qualified = qualifyHarness({ ...candidate, sourceApproval: approval }, report, reportBytes, frontendReport);
      const platformRoot = join(sourceRoot, "lash-her-frontend");
      const withRecovery = bindCommunityMediaRecovery(qualified, platformRoot, directory);
      const publication = bindStagingCandidateProfile(withRecovery, finalProof.workflowRef);
      writeFileSync(join(directory, "release.candidate.json"), JSON.stringify(publication, null, 2) + "\n", { mode: 0o600 });
    } else {
      if (process.argv.length !== 4) throw new Error("Usage");
      collectArtifactCandidate(resolve(process.argv[2]), resolve(process.argv[3]));
    }
    process.stdout.write("Scanned, source-bound artifact candidate collected; deployment approval remains pending\n");
  } catch { process.stderr.write("Artifact candidate verification refused\n"); process.exitCode = 1; }
}
