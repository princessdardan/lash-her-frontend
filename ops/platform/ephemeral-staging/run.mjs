import { execFileSync } from "node:child_process";
import { createPrivateKey, randomBytes, X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ARTIFACT_COMPONENTS } from "../artifact-build-inputs.mjs";
import { downloadCandidate, recheckCandidate, selectCandidate, stagingInputs } from "./candidate.mjs";
import { awsClient, cleanExpiredStacks, configureEphemeralHost, createEphemeralStack, templateHash } from "./cloud.mjs";
import { handoffContext, openHandoff, sealHandoff } from "./handoff.mjs";
import { creationPlan, hash, isLaunchNonce, readSettings, RELEASE_LIFETIME, repository } from "./policy.mjs";
import { SOURCE_REPOSITORY_IDS } from "../source-policy.mjs";
import { archiveFrontend } from "./frontend-build.mjs";
import { deployFrontend, VercelProfileError, verifyVercelProject } from "./vercel.mjs";
import { exchangeVercelToken } from "./vercel-oidc.mjs";
import { nativeOperatorObject, nativeRecipient } from "./native-operator-custody.mjs";

const sourceFiles = [
  "ops/gateway/routes.json", "ops/platform/compose.yaml", "ops/platform/configuration.mjs",
  "ops/platform/phase2-harness-profile.mjs", "ops/platform/harness/owned-image-migrate.mjs",
  "ops/platform/ephemeral-staging/host.mjs", "ops/platform/ephemeral-staging/frontend-fixture.mjs",
  "ops/platform/ephemeral-staging/private-oci-intake.mjs",
  "scripts/release-qualification/private-ec2-host-rollback.mjs",
  "ops/platform/ephemeral-staging/native-migration.mjs",
  "ops/platform/ephemeral-staging/native-operator-custody.mjs", "ops/platform/ephemeral-staging/native-operator-storage.mjs",
];
const operatorSourceFiles = ["ops/platform/source-policy.mjs", ...["native-operator-job", "native-operator-reference", "native-operator-runner"]
  .map(name => `ops/platform/ephemeral-staging/${name}.mjs`)];

function exactSource(commit, file) {
  return execFileSync("git", ["show", `${commit}:${file}`], { stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
}

function makePacket(directory, input) {
  const source = join(directory, "source");
  for (const file of [...sourceFiles, ...(input.nativeOperators ? operatorSourceFiles : [])]) {
    mkdirSync(dirname(join(source, file)), { recursive: true });
    writeFileSync(join(source, file), exactSource(input.frontendCommit, file), { mode: 0o644, flag: "wx" });
  }
  writeFileSync(join(directory, "host-input.json"), JSON.stringify(input), { mode: 0o600, flag: "wx" });
  const packet = join(directory, "bootstrap.tar");
  execFileSync("tar", ["-cf", packet, "-C", directory, "source", "host-input.json"], { timeout: 20_000, stdio: "ignore" });
  return packet;
}

export async function run(mode, env) {
  if (env.GITHUB_REPOSITORY !== repository || env.GITHUB_REPOSITORY_ID !== SOURCE_REPOSITORY_IDS.frontend ||
    env.GITHUB_REF !== "refs/heads/main" || !env.RUNNER_TEMP) throw new Error("Canonical ephemeral workflow context required");
  const directory = mkdtempSync(join(env.RUNNER_TEMP, "ephemeral-stage-"));
  if (mode === "cleanup") {
    if (env.EPHEMERAL_STAGING_CLEANUP_ENABLED !== "true" || env.GITHUB_EVENT_NAME !== "schedule") throw new Error("Owned expiry worker is disabled");
    const settings = readSettings(env.EPHEMERAL_STAGING_SETTINGS);
    const results = await cleanExpiredStacks({ aws: awsClient(settings), settings, directory });
    if (results.some(result => result.state === "refused")) throw new Error("One or more expired launch records require review");
    process.stdout.write(`Confirmed ${results.filter(result => result.state === "deleted").length} expired stacks deleted. ${results.filter(result => result.state !== "deleted").length} still pending.\n`);
    return;
  }
  if (!["preflight", "check-vercel", "provision", "deploy"].includes(mode)) throw new Error("Ephemeral operation refused");
  if (env.EPHEMERAL_STAGING_CLEANUP_ENABLED !== "true") throw new Error("Independent ephemeral expiry must be enabled");
  if (mode === "check-vercel") {
    stagingInputs(env);
    const settings = readSettings(env.EPHEMERAL_STAGING_SETTINGS);
    await verifyVercelProject({ settings, token: await exchangeVercelToken({ settings, purpose: "deploy", env }) });
    return;
  }
  const inputs = stagingInputs(env);
  const selected = await selectCandidate({ ...inputs, directory, download: downloadCandidate });
  if (mode === "preflight") {
    appendFileSync(env.GITHUB_OUTPUT, `candidate=${selected ? "true" : "false"}\n`);
    process.stdout.write(selected ? "Qualified candidate verified\n" : "Run has no candidate artifact\n");
    return;
  }
  if (!selected) throw new Error("Candidate evidence no longer available");
  const { candidate, candidateSha256, workflow } = selected;
  const acceptance = env.EPHEMERAL_STAGING_ACCEPTANCE_ENABLED === "true";
  const nativeMigrations = env.EPHEMERAL_STAGING_NATIVE_MIGRATIONS_ENABLED === "true";
  const nativeOperators = env.EPHEMERAL_STAGING_NATIVE_OPERATORS_ENABLED === "true";
  if (nativeMigrations && !acceptance || nativeOperators && !nativeMigrations) throw new Error("Native disposable operators require migration verification and staging acceptance");
  if (candidate.runtime?.composeSha256 !== `sha256:${hash(exactSource(workflow.commit, "ops/platform/compose.yaml"))}`) {
    throw new Error("Compose source differs from the signed candidate");
  }
  const settings = readSettings(env.EPHEMERAL_STAGING_SETTINGS);
  const fresh = () => recheckCandidate(inputs.api, inputs.event, inputs.commit, candidate);
  const template = join(directory, "stack.cfn.json");
  const templateBytes = exactSource(workflow.commit, "ops/platform/ephemeral-staging/stack.cfn.json");
  const expected = creationPlan(workflow, candidateSha256, templateHash(JSON.parse(templateBytes)));
  const publicVercelSettings = Object.fromEntries(["vercelTeamSlug", "vercelTeamId", "vercelProjectSlug", "vercelProjectId"]
    .map(key => [key, settings[key]]));
  const handoff = join(env.RUNNER_TEMP, "ephemeral-host", "host.enc");
  const context = handoffContext(env, selected), key = env.EPHEMERAL_HANDOFF_KEY;
  if (!/^[a-f0-9]{64}$/u.test(key ?? "")) throw new Error("Dedicated ephemeral handoff key required");
  if (mode === "provision") {
    const operatorDelivery = nativeOperators ? { bucket: settings.bucket, account: settings.account, region: settings.region,
      recipient: env.EPHEMERAL_NATIVE_OPERATOR_RECIPIENT, recipientSha256: settings.operatorRecipientSha256 } : undefined;
    if (operatorDelivery) {
      if (!/^[a-f0-9]{64}$/u.test(operatorDelivery.recipientSha256 ?? "")) throw new Error("Native operator recipient fingerprint required");
      nativeRecipient(operatorDelivery.recipient, operatorDelivery.recipientSha256);
    }
    const operatorContext = nativeOperators ? {
      ...Object.fromEntries(["releaseId", "sources", "sourceApproval", "integration", "buildWorkflow", "phase2ContractRevisions",
        "contractManifestSha256", "phase2ContractManifestSha256"].map(name => [name, candidate[name]])),
      frontendSchemaSha256: candidate.frontendMigration?.schemaBaselines?.[18],
    } : undefined;
    const aws = awsClient(settings);
    const keyFile = join(directory, "client-key.pem"), requestFile = join(directory, "client.csr");
    execFileSync("openssl", ["req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${expected.launchNonce}`,
      "-keyout", keyFile, "-out", requestFile], { stdio: "ignore", timeout: 15_000 });
    const clientKey = readFileSync(keyFile).toString("base64"), clientRequest = readFileSync(requestFile, "utf8");
    writeFileSync(template, templateBytes, { mode: 0o600, flag: "wx" });
    const host = await createEphemeralStack({ aws, settings, plan: expected, template, directory, fresh });
    process.stdout.write("Owned release stack created\n");
    const acceptanceSigning = acceptance ? { learner: randomBytes(32).toString("hex"), member: randomBytes(32).toString("hex") } : undefined;
    const packet = makePacket(directory, { ...expected, frontendCommit: workflow.commit, gatewayIp: host.gatewayIp, clientRequest, acceptance,
      acceptanceSigning, nativeMigrations, nativeOperators, operatorContext, operatorDelivery,
      settings: publicVercelSettings, artifacts: Object.fromEntries(ARTIFACT_COMPONENTS.map(({ key, source }) => [key, {
        image: candidate.artifacts[key].image, source: candidate.artifacts[key].producer.sourceCommit,
        sourceRepository: candidate.sources[source].repository,
      }])) });
    const receipt = await configureEphemeralHost({ aws, settings, plan: expected, host, packet });
    const certificate = new X509Certificate(receipt.clientCert);
    if (!certificate.verify(new X509Certificate(receipt.ca).publicKey) ||
      !certificate.checkPrivateKey(createPrivateKey(Buffer.from(clientKey, "base64")))) throw new Error("Release client certificate refused");
    process.stdout.write("Pinned workloads bootstrapped with synthetic data\n");
    await fresh();
    mkdirSync(join(env.RUNNER_TEMP, "ephemeral-host"), { mode: 0o700 });
    if (acceptance && !receipt.acceptance) throw new Error("Owned migration and worker evidence missing");
    const acceptanceKey = acceptance ? randomBytes(32).toString("hex") : undefined;
    writeFileSync(handoff, sealHandoff({ plan: expected, receipt, clientKey, acceptanceKey, acceptanceSigning }, key, context), { mode: 0o600, flag: "wx" });
    return;
  }
  const { plan, receipt, clientKey, acceptanceKey, acceptanceSigning } = openHandoff(readFileSync(handoff), key, context);
  const timeRemaining = Date.parse(plan?.expiresAt) - Date.now();
  if (!(timeRemaining > 5 * 60_000 && timeRemaining < RELEASE_LIFETIME) || !isLaunchNonce(plan?.launchNonce) ||
    ["releaseId", "candidateSha256", "templateSha256"].some(key => plan[key] !== expected[key]) ||
    receipt?.releaseId !== expected.releaseId || receipt?.candidateSha256 !== candidateSha256) {
    throw new Error("Exact current ephemeral host handoff required");
  }
  if (acceptance !== Boolean(receipt.acceptance) ||
    acceptance !== /^[a-f0-9]{64}$/u.test(acceptanceKey ?? "")) throw new Error("Ephemeral acceptance launch scope differs");
  if (nativeMigrations !== Object.values(receipt.acceptance?.migrations ?? {}).some(row => row.native)) {
    throw new Error("Native migration launch scope differs");
  }
  const operatorReports = Object.values(receipt.acceptance?.migrations ?? {});
  if (nativeOperators ? operatorReports.length !== 3 || operatorReports.some(row => !row.operatorReceipts) :
    operatorReports.some(row => row.operatorReceipts !== undefined)) throw new Error("Native operator launch scope differs");
  if (nativeOperators) nativeOperatorObject(plan, receipt.acceptance.operatorEvidence);
  else if (receipt.acceptance?.operatorEvidence !== undefined) throw new Error("Native operator storage evidence differs from launch scope");
  await fresh();
  const vercelDirectory = join(directory, "vercel");
  const identity = { ...receipt, ...publicVercelSettings, frontendCommit: workflow.commit, expiresAt: plan.expiresAt,
    launchNonce: plan.launchNonce, acceptance, acceptanceFixture: receipt.acceptance };
  archiveFrontend(vercelDirectory, join(directory, "frontend.tar"), identity, settings);
  const deployment = await deployFrontend({ directory: vercelDirectory, settings, identity, fresh, clientKey, acceptanceKey, acceptanceSigning,
    accessToken: () => exchangeVercelToken({ settings, purpose: "deploy", env }), bypass: env.EPHEMERAL_VERCEL_PROBE_BYPASS, cli: env.EPHEMERAL_VERCEL_CLI });
  process.stdout.write("Isolated Next.js deployment, course page and application-backed read verified\n");
  await fresh();
  writeFileSync(join(env.RUNNER_TEMP, "ephemeral-staging-receipt.json"), JSON.stringify({
    version: acceptance ? 3 : 2, profile: "ephemeral-staging-synthetic", state: "passed", releaseId: plan.releaseId, launchNonce: plan.launchNonce,
    candidateSha256: plan.candidateSha256, templateSha256: plan.templateSha256, expiresAt: plan.expiresAt,
    candidateRun: workflow, deployment,
    ...(acceptance ? { verifiedAt: new Date().toISOString(), stagingRun: { repository, commit: env.GITHUB_SHA,
      ref: env.GITHUB_REF, runId: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT }, hostChecks: receipt.acceptance } : {}),
  }) + "\n", { mode: 0o600, flag: "wx" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { await run(process.argv[2], process.env); }
  catch (error) {
    // Provider errors may contain scoped URLs or private source details. Emit the exit status only.
    process.stderr.write(`Ephemeral staging ${["preflight", "check-vercel", "provision", "deploy", "cleanup"].includes(process.argv[2]) ? process.argv[2] : "operation"} failed\n`);
    if (error instanceof VercelProfileError) process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
