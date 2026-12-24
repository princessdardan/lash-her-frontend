import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertOwnedResources, assertOwnedStack, hash, readSettings } from "../../ops/platform/ephemeral-staging/policy.mjs";
import { checkAcademyArchivePin, checkAcademyHostReceipt, selectAcademySources } from "./private-ec2-academy-browser.mjs";
import { describeStack } from "../../ops/platform/ephemeral-staging/cloud.mjs";
import { privateEc2ResourceTypes } from "../../ops/platform/ephemeral-staging/ec2-toolchain.mjs";
import { checkTarget } from "../../ops/platform/ephemeral-staging/vercel-package.mjs";
import { assertAutomaticCompletionBinding } from "./automatic-private-release.mjs";
import { verifyCompletedPrivateQualification, verifyPrivateQualificationInputs } from "./private-candidate-qualification.mjs";
import { launchPrivateEc2Staging } from "./private-ec2-launch.mjs";
import { prepareToolchainPacket } from "./private-ec2-toolchain-packet.mjs";
import { stageIdentity } from "./private-ec2-vercel.mjs";
import { requirePrivatePackage } from "./private-registry-evidence.mjs";
import { verifyRegisteredStagingCompletion } from "./private-staging-delivery.mjs";
import { prepareHostedAutomaticStagingIntake, privateStagingReaders } from "./private-staging-intake.mjs";
import { readStagingHandoff, stagingRead, stagingRunContext, stagingSha, writeStagingHandoff } from "./private-staging-handoff.mjs";
import { isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";

const frontend = fileURLToPath(new URL("../..", import.meta.url));
const packageName = "lash-her-private-course-migration";
const minutes = 60_000;
const providerEnv = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "GH_TOKEN",
  "PRIVATE_QUALIFICATION_SOURCE_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL",
  "PRIVATE_EC2_STAGING_HANDOFF_KEY", "PRIVATE_EC2_STAGING_VERCEL_BYPASS"];

function stagedSettings(raw) {
  const parsed = JSON.parse(raw);
  assert.match(parsed?.privateSsmDocumentHash ?? "", /^(?!0{64}$)[a-f0-9]{64}$/u);
  const settings = readSettings(JSON.stringify({ ...parsed, ssmDocumentHash: parsed.privateSsmDocumentHash }));
  checkTarget(settings);
  assert.equal(settings.region, "us-east-1");
  assert.equal(settings.fixedControlParameters?.HostAmi, settings.ami);
  return settings;
}

function output(env, values) {
  assert.ok(Object.values(values).every(isArtifactDigest), "Only immutable digest outputs allowed");
  appendFileSync(env.GITHUB_OUTPUT, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(""));
}

async function localToolchain(temp, env) {
  const downloads = join(temp, "private-staging-tools");
  return prepareToolchainPacket({ pins: JSON.parse(env.PRIVATE_EC2_STAGING_TOOLCHAIN_PINS),
    artifacts: { docker: join(downloads, "docker-29.4.0.tgz"),
      node: join(downloads, "node-v24.18.0-linux-x64.tar.xz"), compose: join(downloads, "docker-compose-linux-x86_64") },
    directory: join(temp, "private-staging-toolchain-packet") });
}

async function provision(env, context, settings, settingsBytes, checkpoint) {
  checkpoint("verify-custody");
  const intake = await prepareHostedAutomaticStagingIntake(env);
  const { runId, commit } = intake.automatic;
  assert.equal(runId, context.qualificationRunId);
  assert.equal(commit, context.qualificationRevision);
  const candidateBytes = stagingRead(intake.evidence.current.file, 262_144);
  const candidate = JSON.parse(candidateBytes);
  assert.equal(candidate.sources.frontend.commit, env.STAGING_FRONTEND_REVISION);
  const temp = env.RUNNER_TEMP;
  checkpoint("verify-toolchain");
  const toolchain = await localToolchain(temp, env);
  let academy;
  if (selectAcademySources(env.PRIVATE_EC2_ACADEMY_PROFILE_SOURCES, candidate)) {
    checkpoint("prepare-pinned-academy-browser");
    const { preparePrivateAcademyBrowser } = await import("./private-ec2-academy.mjs");
    academy = await preparePrivateAcademyBrowser({
      config: env.PRIVATE_EC2_ACADEMY_PROFILE_SOURCES, candidate, candidateSha256: hash(candidateBytes),
      sourceRoot: resolve(frontend, ".."), directory: join(temp, "private-staging-academy"),
      nodeArchive: join(temp, "private-staging-tools/node-v24.18.0-linux-x64.tar.xz"),
      nodeSha256: JSON.parse(env.PRIVATE_EC2_STAGING_TOOLCHAIN_PINS).node, checkpoint,
    });
  }
  checkpoint("prepare-controller");
  const providerDirectory = join(temp, "private-staging-control");
  mkdirSync(providerDirectory, { mode: 0o700 });
  const { privateEc2Provider } = await import("./private-ec2-provider.mjs");
  checkpoint("verify-controller-identity");
  const provider = await privateEc2Provider({ settings, directory: providerDirectory, releaseId: candidate.releaseId, env });
  checkpoint("verify-launch-evidence");
  const hostResult = await launchPrivateEc2Staging({ ...intake, ...provider, settings,
    baseTemplate: JSON.parse(stagingRead(join(frontend, "ops/platform/ephemeral-staging/stack.cfn.json"), 262_144)),
    installer: stagingRead(join(frontend, "infra/ephemeral-staging/private-ec2-toolchain.sh"), 12_000).toString("utf8"),
    localToolchain: toolchain, approvedOperatorRoot: frontend, approvedOperatorRevision: env.STAGING_FRONTEND_REVISION,
    directory: join(temp, "private-staging-launch"), academy, checkpoint });
  checkpoint("seal-staging-handoff");
  const identity = stageIdentity(hostResult, candidateBytes);
  const custody = await verifyRegisteredStagingCompletion(candidate, intake.automatic);
  const directory = join(temp, "private-staging-handoff");
  mkdirSync(directory, { mode: 0o700 });
  output(env, writeStagingHandoff({ directory, context, identity, hostResult, candidateBytes, custody,
    key: env.PRIVATE_EC2_STAGING_HANDOFF_KEY, settingsBytes }));
}

export async function verifyStagingHost({ aws, settings, hostResult }) {
  const { host, plan } = hostResult;
  assert.ok(Date.parse(plan.expiresAt) > Date.now() + 5 * minutes);
  const stack = await describeStack(aws, host.stackId);
  assert.equal(stack?.StackStatus, "CREATE_COMPLETE");
  assert.equal(assertOwnedStack(stack, settings, plan), host.stackId);
  const fields = stack.Outputs;
  assert.ok(Array.isArray(fields));
  for (const [key, value] of [["InstanceId", host.instanceId], ["GatewayIp", host.gatewayIp]]) {
    const item = fields.filter(row => row.OutputKey === key);
    assert.ok(item.length === 1 && item[0].OutputValue === value);
  }
  const inventory = await aws("cloudformation", "list-stack-resources", ["--stack-name", host.stackId, "--no-paginate"]);
  assert.equal(inventory.NextToken, undefined);
  const resources = inventory.StackResourceSummaries;
  assertOwnedResources(resources, privateEc2ResourceTypes);
  assert.equal(resources.length, Object.keys(privateEc2ResourceTypes).length);
  const instance = resources.find(item => item.LogicalResourceId === "Host");
  assert.ok(instance.PhysicalResourceId === host.instanceId && instance.ResourceStatus === "CREATE_COMPLETE");
  return { candidateSha256: "sha256:" + plan.candidateSha256, stackId: host.stackId,
    instanceId: host.instanceId, launchNonce: plan.launchNonce };
}

async function publish(env, context, settings, settingsBytes, checkpoint) {
  checkpoint("verify-sealed-publish-handoff");
  const root = env.RUNNER_TEMP;
  const { hostResult, identity, candidate, custody, clientKey, acceptanceKey } = readStagingHandoff({ context, settingsBytes,
    sealed: stagingRead(join(root, "private-staging-sealed/host.enc"), 512 * 1024),
    frontendCommit: env.STAGING_FRONTEND_REVISION, key: env.PRIVATE_EC2_STAGING_HANDOFF_KEY,
    pins: { buildSha: env.STAGING_BUILD_INPUT_SHA, sealedSha: env.STAGING_SEALED_SHA,
      candidateSha: env.STAGING_CANDIDATE_SHA, settingsSha: env.STAGING_SETTINGS_SHA } });
  const { qualificationWorkflow, buildWorkflow: frontendWorkflow } = candidate;
  const academySources = selectAcademySources(env.PRIVATE_EC2_ACADEMY_PROFILE_SOURCES, candidate);
  assert.equal(Boolean(hostResult.academyBrowserPin), Boolean(academySources), "Academy profile changed after provisioning");
  const academyBrowser = hostResult.hosted.academyBrowser;
  if (academySources) {
    checkAcademyArchivePin(hostResult.academyBrowserPin, hostResult.plan.candidateSha256, academySources);
    checkAcademyHostReceipt(academyBrowser, hostResult.academyBrowserPin);
  } else {
    assert.equal(academyBrowser, undefined);
  }
  const { api, run, packageMetadata } = privateStagingReaders(env);
  const resolveTag = async tag => run(["resolve", tag]).toString("utf8").trim();
  const automatic = { runId: context.qualificationRunId, commit: context.qualificationRevision, event: qualificationWorkflow.event,
    actorGithubUserId: qualificationWorkflow.actorGithubUserId, botId: env.PRIVATE_QUALIFICATION_HINT_BOT_ID,
    sealedDigest: custody.sealedDigest, resolveTag };
  const revisions = Object.fromEntries(Object.entries(candidate.sources).map(([name, item]) => [name, item.commit]));
  const directory = join(root, "private-staging-publish");
  mkdirSync(directory, { mode: 0o700 });
  const { privateEc2Provider } = await import("./private-ec2-provider.mjs");
  const { control } = await privateEc2Provider({ settings, directory, releaseId: candidate.releaseId, env });
  const verifyCurrent = async () => {
    requirePrivatePackage(await packageMetadata(packageName), packageName, "course");
    const [authority, registered] = await Promise.all([
      verifyPrivateQualificationInputs({ api, revisions, frontendWorkflow, qualificationWorkflow, pending: false }),
      verifyRegisteredStagingCompletion(candidate, automatic),
      verifyCompletedPrivateQualification(api, qualificationWorkflow, Date.now(), { allowAutomatic: true }),
    ]);
    assertAutomaticCompletionBinding(candidate, authority, "recheck");
    assert.ok(Object.values(authority.sources).every(source => source.branchProtected === true));
    assert.equal(candidate.sourceApproval.frontendWorkflowSha256, authority.frontendWorkflowSha256);
    assert.equal(candidate.sourceApproval.qualificationWorkflowSha256, authority.qualificationWorkflowSha256);
    assert.deepEqual(registered, custody);
    return verifyStagingHost({ aws: control.aws, settings, hostResult });
  };
  const { publishPrivateVercel } = await import("./private-staging-vercel.mjs");
  const deployment = await publishPrivateVercel({ identity, settings, host: hostResult.host, clientKey, acceptanceKey,
    acceptanceSigning: hostResult.acceptanceSigning, directory, cli: env.STAGING_VERCEL_CLI, aws: control.aws,
    verifyCurrent, env, bypass: env.PRIVATE_EC2_STAGING_VERCEL_BYPASS, archive: join(root, "private-staging-prebuilt/prebuilt.tar"),
    archiveSha256: env.STAGING_ARCHIVE_SHA, receiptSha256: env.STAGING_BUILD_RECEIPT_SHA, checkpoint });
  if (academySources) {
    checkpoint("bind-hosted-academy-evidence");
    const ownedHost = await verifyCurrent();
    const { hosted } = hostResult;
    const receipt = {
      version: 1, status: "ACADEMY_STAGING_VERIFIED", context, releaseId: candidate.releaseId,
      candidateSha256: ownedHost.candidateSha256, qualificationSealedDigest: custody.sealedDigest,
      launchNonce: ownedHost.launchNonce, expiresAt: hostResult.plan.expiresAt,
      stackId: ownedHost.stackId, instanceId: ownedHost.instanceId, deployment, revisions,
      images: Object.fromEntries(Object.entries(candidate.artifacts).map(([name, artifact]) => [name, artifact.image])),
      migrationsSha256: stagingSha(Buffer.from(JSON.stringify(hosted.acceptance.migrations))),
      rollbackSha256: stagingSha(Buffer.from(JSON.stringify(hosted.privateRollback))),
      academyBrowserArchive: hostResult.academyBrowserPin.archive, academyBrowser,
    };
    const bytes = Buffer.from(JSON.stringify(receipt, null, 2) + "\n");
    writeFileSync(join(root, "academy-staging-receipt.json"), bytes, { mode: 0o600, flag: "wx" });
    output(env, { academyReceiptSha: stagingSha(bytes) });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let job = "admission";
  let checkpoint;
  try {
    const env = { ...process.env };
    for (const key of providerEnv) delete process.env[key];
    assert.equal(process.argv.length, 3);
    const mode = process.argv[2];
    assert.ok(mode === "provision" || mode === "publish");
    const context = stagingRunContext(env, mode);
    assert.ok(isAbsolute(env.RUNNER_TEMP) && /^(?!0{64}$)[a-f0-9]{64}$/u.test(env.PRIVATE_EC2_STAGING_HANDOFF_KEY ?? ""));
    const settingsBytes = Buffer.from(env.PRIVATE_EC2_STAGING_SETTINGS ?? "");
    assert.ok(settingsBytes.length > 0 && settingsBytes.length <= 16_384);
    const settings = stagedSettings(settingsBytes.toString("utf8"));
    process.umask(0o077);
    job = mode;
    await (mode === "provision" ? provision : publish)(env, context, settings, settingsBytes, stage => { checkpoint = stage; });
    console.log(mode === "provision" ? "Verified owned EC2 host prepared for isolated build" : "Verified unaliased synthetic deployment");
  } catch {
    process.stderr.write(`Private staging refused during ${job}${checkpoint ? ` (${checkpoint})` : ""}\n`);
    process.exitCode = 1;
  }
}
