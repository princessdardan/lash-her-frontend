import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { assertOwnedResources, assertOwnedStack, hash, isReleaseId, matchesStackId, RELEASE_LIFETIME, resourceTypes, stackName, stackTags } from "./policy.mjs";
import { privateEc2ResourceTypes, privateEc2ToolchainParameters } from "./ec2-toolchain.mjs";

const exec = promisify(execFile);
const expiredStatuses = new Set(["CREATE_COMPLETE", "CREATE_FAILED", "ROLLBACK_COMPLETE", "ROLLBACK_FAILED", "DELETE_FAILED"]);
const role = settings => `arn:aws:iam::${settings.account}:role/lash-her-ephemeral-stack`;
const jsonFile = path => `file://${path}`;
const launchKey = plan => `launches/${plan.releaseId}/${plan.launchNonce}.json`;
const bindingKey = plan => `bindings/${plan.releaseId}/${plan.launchNonce}.json`;
const queueKey = "expiry/pending.json";
const launchToken = plan => `launch-${plan.launchNonce}`;
const packetKey = (releaseId, sha) => `bootstrap/${releaseId}/${sha}.tar`;
const markerFields = ["candidateSha256", "expiresAt", "launchNonce", "releaseId", "templateSha256"];

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  return value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])])) : value;
}
export const templateHash = value => hash(JSON.stringify(ordered(value)));

export function awsClient(settings, execute = exec, credentials = process.env) {
  const env = { PATH: process.env.PATH, AWS_PAGER: "", AWS_CLI_AUTO_PROMPT: "off", AWS_EC2_METADATA_DISABLED: "true",
    AWS_CONFIG_FILE: "/dev/null", AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
    AWS_ACCESS_KEY_ID: credentials.AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: credentials.AWS_SECRET_ACCESS_KEY,
    AWS_SESSION_TOKEN: credentials.AWS_SESSION_TOKEN };
  return async (service, operation, args = [], tolerate) => {
    try {
      const { stdout } = await execute("aws", ["--region", settings.region, "--output", "json", "--no-cli-pager", service, operation, ...args],
        { encoding: "utf8", timeout: 80_000, maxBuffer: 16_000_000,
          env: operation === "delete-stack" ? { ...env, AWS_MAX_ATTEMPTS: "1" } : env });
      return stdout.trim() === "" ? {} : JSON.parse(stdout);
    } catch (error) {
      if (tolerate?.(String(error.stderr))) return null;
      throw new Error(`AWS ephemeral staging command failed (${service} ${operation})`);
    }
  };
}

export async function verifyAwsAccount(aws, settings, purpose, privateV4 = false) {
  const caller = await aws("sts", "get-caller-identity");
  const name = `lash-her-ephemeral-${privateV4 ? "private-" : ""}${purpose}`;
  const prefix = `arn:aws:sts::${settings.account}:assumed-role/${name}/`;
  if (!["provision", "cleanup"].includes(purpose) || caller.Account !== settings.account ||
    typeof caller.Arn !== "string" || !caller.Arn.startsWith(prefix) ||
    !/^[A-Za-z0-9_+=,.@-]{2,64}$/u.test(caller.Arn.slice(prefix.length))) {
    throw new Error("The AWS caller must match the configured staging account and dedicated role");
  }
}

const stackAbsent = stderr => /\(ValidationError\).*Stack with id .* does not exist/u.test(stderr);
export async function describeStack(aws, name) {
  const output = await aws("cloudformation", "describe-stacks", ["--stack-name", name], stackAbsent);
  if (output === null) return null;
  if (output.Stacks?.length !== 1) throw new Error("Exact stack lookup required");
  return output.Stacks[0];
}

async function poll(maximum, read, ready, pending, pause = delay) {
  for (let count = 0; count < maximum; count++) {
    const value = await read();
    if (ready(value)) return value;
    if (!pending(value)) throw new Error("Ephemeral provider entered a failure state");
    await pause(10_000);
  }
  throw new Error("Ephemeral provider timed out");
}

export async function verifyPrivateExpiryConfiguration({ aws, settings, plan, expiry }, expectedState) {
  if (!["ENABLED", "DISABLED"].includes(expectedState)) throw new Error("Unknown rule state");
  const name = "lash-her-ephemeral-private-expiry";
  const functionArn = `arn:aws:lambda:${settings.region}:${settings.account}:function:${name}`;
  const ruleArn = `arn:aws:events:${settings.region}:${settings.account}:rule/${name}`;
  const roleArn = `arn:aws:iam::${settings.account}:role/lash-her-ephemeral-private-cleanup`;
  if (!/^(?!0{64}$)[a-f0-9]{64}$/u.test(expiry?.codeSha256 ?? "") ||
    !Number.isFinite(Date.parse(expiry.qualificationExpiresAt)) ||
    !Number.isFinite(Date.parse(expiry.launchBy)) || Date.parse(expiry.launchBy) <= Date.now() ||
    Date.parse(expiry.launchBy) > Date.parse(expiry.qualificationExpiresAt) - RELEASE_LIFETIME ||
    Date.parse(plan.expiresAt) > Date.parse(expiry.qualificationExpiresAt) ||
    Date.parse(plan.expiresAt) - Date.now() < RELEASE_LIFETIME - 5 * 60_000) {
    throw new Error("Exact private qualification and full EC2 staging window required");
  }
  const [configured, rule, targets] = await Promise.all([
    aws("lambda", "get-function-configuration", ["--function-name", functionArn]),
    aws("events", "describe-rule", ["--name",name]),
    aws("events", "list-targets-by-rule", ["--rule",name,"--no-paginate"]),
  ]);
  const environment = {OWNED_ACCOUNT:settings.account,OWNED_BUCKET:settings.bucket,
    OWNED_RELEASE_ID:plan.releaseId,OWNED_LAUNCH_NONCE:plan.launchNonce,OWNED_LAUNCH_BY:expiry.launchBy};
  const effective = configured.Environment?.Variables ?? {};
  if (configured.FunctionArn !== functionArn || configured.Role !== roleArn || configured.State !== "Active" ||
    configured.LastUpdateStatus !== "Successful" || configured.Runtime !== "nodejs24.x" ||
    configured.CodeSha256 !== Buffer.from(expiry.codeSha256,"hex").toString("base64") ||
    Object.keys(effective).length !== Object.keys(environment).length ||
    !Object.entries(environment).every(([key,value]) => effective[key] === value) ||
    rule.Arn !== ruleArn || rule.State !== expectedState || rule.ScheduleExpression !== "rate(5 minutes)" ||
    targets.NextToken != null || targets.Targets?.length !== 1 || targets.Targets[0].Arn !== functionArn ||
    targets.Targets[0].Input != null || targets.Targets[0].InputPath != null || targets.Targets[0].InputTransformer != null) {
    throw new Error("Independent exact-release EC2 expiry function and matching schedule required");
  }
  return functionArn;
}

export async function verifyPrivateExpiryAdmission({ aws, settings, plan, directory, expiry }) {
  const functionArn = await verifyPrivateExpiryConfiguration({ aws, settings, plan, expiry }, "ENABLED");
  const resultPath = join(directory,"private-expiry-probe.json");
  const result = await aws("lambda", "invoke", ["--function-name",functionArn,"--invocation-type","RequestResponse",
    "--cli-binary-format","raw-in-base64-out","--payload",JSON.stringify({probeOnly:true}),resultPath]);
  const stat=lstatSync(resultPath);
  if (result.StatusCode !== 200 || result.FunctionError !== undefined || !stat.isFile() || stat.nlink !== 1 ||
    stat.size < 1 || stat.size > 1024) throw new Error("Exact independent expiry role probe required");
  const evidence = JSON.parse(readFileSync(resultPath,"utf8"));
  if (evidence.state !== "private-ec2-cleanup-ready" || evidence.releaseId !== plan.releaseId ||
    evidence.launchNonce !== plan.launchNonce) throw new Error("Expiry probe belongs to another release");
}

export async function createEphemeralStack({ aws, settings, plan, template, directory, fresh, pause, toolchain, expiry }) {
  const name = stackName(plan.releaseId, plan.launchNonce);
  const artifact = join(directory, "launch.json");
  writeFileSync(artifact, JSON.stringify(plan), { mode: 0o600, flag: "wx" });
  const templateBody = readFileSync(template, "utf8"), reviewedTemplate = JSON.parse(templateBody);
  if (templateHash(reviewedTemplate) !== plan.templateSha256) throw new Error("Ephemeral template changed");
  await verifyAwsAccount(aws, settings, "provision", toolchain !== undefined);
  if (Object.hasOwn(reviewedTemplate.Parameters ?? {}, "ToolchainSha256") !== Boolean(toolchain)) {
    throw new Error("Exact staging toolchain configuration required");
  }
  const launchParameters = toolchain === undefined ? {} :
    await privateEc2ToolchainParameters({ aws, settings, plan, toolchain, template: reviewedTemplate });
  if (toolchain !== undefined) await verifyPrivateExpiryAdmission({ aws, settings, plan, directory, expiry });
  for await (const summaries of activeStackPages(aws)) {
    if (summaries.some(stack => new RegExp(`^lash-her-ephemeral-${plan.releaseId}-[0-9a-f]{32}$`, "u").test(stack.StackName))) {
      throw new Error("Ephemeral release already has an active stack");
    }
  }
  await fresh();
  // Write this before CreateStack, so cancellation or lost AWS responses cannot orphan an undiscoverable stack.
  await aws("s3api", "put-object", ["--bucket", settings.bucket, "--key", launchKey(plan), "--body", artifact,
    "--if-none-match", "*", "--server-side-encryption", "AES256", "--expected-bucket-owner", settings.account]);
  await fresh();
  const expected = toolchain === undefined ? resourceTypes : privateEc2ResourceTypes;
  const input = {
    StackName: name, RoleARN: role(settings), EnableTerminationProtection: false, OnFailure: "ROLLBACK",
    ClientRequestToken: launchToken(plan), TimeoutInMinutes: 15,
    ResourceTypes: [...new Set(Object.values(expected))],
    TemplateBody: templateBody,
    Parameters: Object.entries({ HostAmi: settings.ami, ExpiresEpoch: String(Math.floor(Date.parse(plan.expiresAt) / 1000)),
      ...launchParameters })
      .map(([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue })),
    Tags: Object.entries(stackTags(plan)).map(([Key, Value]) => ({ Key, Value })),
  };
  const file = join(directory, "create-stack.json");
  writeFileSync(file, JSON.stringify(input), { mode: 0o600, flag: "wx" });
  const { StackId } = await aws("cloudformation", "create-stack", ["--cli-input-json", jsonFile(file)]);
  if (!matchesStackId(StackId, settings, plan)) {
    throw new Error("CloudFormation did not return the expected new stack");
  }
  const binding = join(directory, "stack-binding.json");
  writeFileSync(binding, JSON.stringify({ ...plan, stackId: StackId }), { mode: 0o600, flag: "wx" });
  await aws("s3api", "put-object", ["--bucket", settings.bucket, "--key", bindingKey(plan), "--body", binding,
    "--if-none-match", "*", "--server-side-encryption", "AES256", "--expected-bucket-owner", settings.account]);
  const stack = await poll(100, () => describeStack(aws, StackId), value => value?.StackStatus === "CREATE_COMPLETE",
    value => value?.StackStatus === "CREATE_IN_PROGRESS", pause);
  if (assertOwnedStack(stack, settings, plan) !== StackId) throw new Error("Unexpected stack ARN");
  const outputs = Object.fromEntries(stack.Outputs.map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]));
  if (!/^i-[0-9a-f]{17}$/u.test(outputs.InstanceId ?? "") || !isIPv4(outputs.GatewayIp)) throw new Error("Exact ephemeral host output required");
  const resources = await stackResources(aws, StackId);
  assertOwnedResources(resources,expected);
  if (resources.length !== Object.keys(expected).length ||
    resources.find(resource => resource.LogicalResourceId === "Host")?.PhysicalResourceId !== outputs.InstanceId ||
    (toolchain !== undefined && !/^eni-[a-f0-9]{17}$/u.test(
      resources.find(resource => resource.LogicalResourceId === "HostInterface")?.PhysicalResourceId ?? ""))) {
    throw new Error("Stack instance output does not match the owned resource");
  }
  return { stackId: StackId, instanceId: outputs.InstanceId, gatewayIp: outputs.GatewayIp };
}

async function stackResources(aws, id) {
  return (await aws("cloudformation", "list-stack-resources", ["--stack-name", id])).StackResourceSummaries;
}

export async function verifyEphemeralToolchainReady({ aws, settings, plan, host, toolchain, directory, pause }) {
  if (!matchesStackId(host.stackId, settings, plan) || !/^i-[a-f0-9]{17}$/u.test(host.instanceId ?? "") ||
      !/^(?!0{64}$)[a-f0-9]{64}$/u.test(toolchain.sha256 ?? "")) throw new Error("Missing owned EC2 toolchain authority");
  const key = `bootstrap/${plan.releaseId}/${plan.launchNonce}.ready.json`;
  const exact = ["--bucket", settings.bucket, "--expected-bucket-owner", settings.account, "--key", key];
  await poll(42, async () => {
    if (Date.parse(plan.expiresAt) <= Date.now() + 120_000) throw new Error("EC2 toolchain readiness expired");
    const page = await aws("s3api","list-objects-v2",["--bucket",settings.bucket,"--expected-bucket-owner",settings.account,
      "--prefix",key,"--max-keys","1","--no-paginate"]);
    if (page.IsTruncated !== false || ![0,1].includes(page.KeyCount) ||
        (page.KeyCount === 1 && (page.Contents?.length !== 1 || page.Contents[0].Key !== key)) ||
        (page.KeyCount === 0 && page.Contents?.length > 0)) throw new Error("Exact scoped EC2 readiness lookup required");
    return page.KeyCount === 1;
  }, value => value === true, value => value === false, pause);
  const head = await aws("s3api","head-object",exact);
  if (!Number.isSafeInteger(head.ContentLength) || head.ContentLength < 1 || head.ContentLength > 4096 ||
      head.ServerSideEncryption !== "AES256" || !/^[a-zA-Z0-9._+/=-]{1,1024}$/u.test(head.VersionId ?? "") ||
      head.VersionId === "null") throw new Error("Exact versioned EC2 toolchain marker required");
  const file = join(directory, "toolchain-ready.json");
  const output = await aws("s3api", "get-object", [...exact, "--version-id", head.VersionId, file]);
  const stat = lstatSync(file);
  if (output.VersionId !== head.VersionId || output.ContentLength !== head.ContentLength ||
      output.ServerSideEncryption !== "AES256" || !stat.isFile() || stat.nlink !== 1 || stat.size !== head.ContentLength) {
    throw new Error("EC2 toolchain marker changed");
  }
  const ready = JSON.parse(readFileSync(file, "utf8"));
  const wanted = { releaseId: plan.releaseId, nonce: plan.launchNonce, candidateSha256: plan.candidateSha256,
    toolchainSha256: toolchain.sha256, expiresEpoch: Math.floor(Date.parse(plan.expiresAt) / 1000), instanceId: host.instanceId };
  if (Object.keys(ready).length !== Object.keys(wanted).length ||
      !Object.entries(wanted).every(([name,value]) => ready[name] === value)) {
    throw new Error("EC2 readiness belongs to another launch, toolchain or instance");
  }
}

export async function configureEphemeralHost({ aws, settings, plan, host, packet, pause, toolchain, directory, checkpoint = () => {} }) {
  const privateV4 = toolchain !== undefined;
  const documentName = privateV4 ? "lash-her-ephemeral-private-bootstrap-v2" : "lash-her-ephemeral-bootstrap-v1";
  const documentHash = privateV4 ? settings.privateSsmDocumentHash : settings.ssmDocumentHash;
  if (privateV4) {
    if (!/^(?!0{64}$)[a-f0-9]{64}$/u.test(documentHash ?? "")) throw new Error("Exact private SSM document hash required");
    await verifyEphemeralToolchainReady({ aws, settings, plan, host, toolchain, directory, pause });
  }
  const digest = await (async () => {
    const checksum = createHash("sha256");
    for await (const chunk of createReadStream(packet)) checksum.update(chunk);
    return checksum.digest("hex");
  })();
  const key = privateV4 ? `bootstrap/${plan.releaseId}/${plan.launchNonce}/${digest}.tar` : packetKey(plan.releaseId,digest);
  await aws("s3api", "put-object", ["--bucket", settings.bucket, "--key", key, "--body", packet,
    "--if-none-match", "*", "--server-side-encryption", "AES256", "--expected-bucket-owner", settings.account]);
  await poll(36, async () => (await aws("ssm", "describe-instance-information",
    ["--filters", `Key=InstanceIds,Values=${host.instanceId}`])).InstanceInformationList,
  value => value?.length === 1 && value[0].InstanceId === host.instanceId && value[0].PingStatus === "Online", () => true, pause);
  const result = await aws("ssm", "send-command", ["--document-name", documentName, "--document-version", "1",
    "--document-hash", documentHash, "--document-hash-type", "Sha256",
    "--instance-ids", host.instanceId, "--timeout-seconds", "1500", "--parameters",
    JSON.stringify({ Bucket: [settings.bucket], Account: [settings.account], Region: [settings.region],
      ReleaseId: [plan.releaseId], PacketSha256: [digest], ...(privateV4 ? {LaunchNonce:[plan.launchNonce]} : {}) })]);
  const id = result.Command?.CommandId;
  if (!/^[a-f0-9-]{36}$/u.test(id ?? "")) throw new Error("Invalid owned bootstrap command ID");
  const invocation = await poll(155, () => aws("ssm", "get-command-invocation", ["--command-id", id, "--instance-id", host.instanceId],
    stderr => /\(InvocationDoesNotExist\)/u.test(stderr)), value => ["Success", "Failed"].includes(value?.Status),
  value => value === null || ["Pending", "InProgress", "Delayed"].includes(value.Status), pause);
  if (invocation.InstanceId !== host.instanceId || invocation.CommandId !== id ||
    invocation.DocumentName !== documentName || invocation.DocumentVersion !== "1") throw new Error("Exact owned bootstrap result required");
  if (invocation.Status === "Failed" || invocation.ResponseCode !== 0) {
    if (privateV4 && invocation.Status === "Failed") {
      const failure = /^Ephemeral host bootstrap failed \((academy-(?:host-admission|archive|image-load|image-check|browser(?:-timeout|-cleanup)?|receipt|release-runtime))\)(?:\r?\nfailed to run commands: exit status 1)?\r?\n?$/u;
      const phase = failure.exec(invocation.StandardErrorContent ?? "")?.[1];
      if (phase) checkpoint(phase);
    }
    throw new Error("Owned bootstrap command failed");
  }
  const carrier = invocation.StandardOutputContent;
  if (privateV4 && (typeof carrier !== "string" || Buffer.byteLength(carrier) >= 24_000 || !carrier.endsWith("\n"))) {
    throw new Error("Complete private EC2 host receipt required");
  }
  const receipt = JSON.parse(carrier);
  if (receipt.releaseId !== plan.releaseId || receipt.candidateSha256 !== plan.candidateSha256 ||
    receipt.gatewayIp !== host.gatewayIp) throw new Error("Host bootstrap receipt belongs to another release");
  return receipt;
}

export async function cleanExpiredStack({ aws, settings, plan, id, directory, persisted = false, now = new Date(), privateV4 = false, record }) {
  if (Object.keys(plan).sort().join(",") !== markerFields.join(",")) throw new Error("Unexpected ephemeral launch record");
  if (!Number.isFinite(Date.parse(plan.expiresAt))) throw new Error("Unexpected ephemeral expiration");
  if (!(Date.parse(plan.expiresAt) <= now.getTime())) return null;
  if (!matchesStackId(id, settings, plan)) throw new Error("Exact stack ARN required");
  // Keep invocation IDs separate from the stable provider token and launch binding.
  const sessionId = randomUUID();
  const binding = templateHash({ action: "RemoveExpiredLaunch", id, privateV4, plan });
  await verifyLaunchProof(aws, settings, plan, id, directory);
  const stack = await describeStack(aws, id);
  const completedPrivateArn = privateV4 && persisted ? id : undefined;
  if (assertOwnedStack(stack, settings, plan, now, { completedPrivateArn }) !== id || stack.LastUpdatedTime != null) {
    throw new Error("Exact unchanged original stack required");
  }
  // A separate observation of the full ARN closes the pending record.
  if (stack.StackStatus === "DELETE_COMPLETE" && persisted) return "deleted";
  if (stack.StackStatus === "DELETE_IN_PROGRESS" || stack.StackStatus.endsWith("_IN_PROGRESS")) return "pending";
  if (!expiredStatuses.has(stack.StackStatus)) throw new Error("Unexpected expired stack state");
  const { TemplateBody } = await aws("cloudformation", "get-template", ["--stack-name", id, "--template-stage", "Original"]);
  if (templateHash(typeof TemplateBody === "string" ? JSON.parse(TemplateBody) : TemplateBody) !== plan.templateSha256) {
    throw new Error("Expired stack template differs from the original launch record");
  }
  const resources = await stackResources(aws, id);
  const expected = privateV4 ? privateEc2ResourceTypes : resourceTypes;
  if (resources?.length !== 0 || !["CREATE_FAILED", "ROLLBACK_COMPLETE", "DELETE_FAILED"].includes(stack.StackStatus)) {
    assertOwnedResources(resources, expected);
  }
  if (privateV4 && stack.StackStatus === "CREATE_COMPLETE" && !/^eni-[a-f0-9]{17}$/u.test(
    resources.find(resource => resource.LogicalResourceId === "HostInterface")?.PhysicalResourceId ?? "")) {
    throw new Error("Exact original release interface required");
  }
  if (stack.StackStatus === "CREATE_COMPLETE" && (resources.length !== Object.keys(expected).length ||
    !/^i-[0-9a-f]{17}$/u.test(resources.find(resource => resource.LogicalResourceId === "Host")?.PhysicalResourceId ?? "") ||
    resources.find(resource => resource.LogicalResourceId === "Host")?.PhysicalResourceId !==
      stack.Outputs?.find(output => output.OutputKey === "InstanceId")?.OutputValue)) throw new Error("Complete original instance inventory required");
  // Emit correlation metadata only after the complete ownership and inventory check.
  record?.({ sessionId, binding, checkRequestId: `check-${sessionId}`, operationRequestId: `remove-${sessionId}` });
  const token = privateV4 ? `private-expiry-${plan.releaseId}-${plan.launchNonce}` : `expiry-${binding}`;
  await aws("cloudformation", "delete-stack", ["--stack-name", id, "--client-request-token", token]);
  return "delete-requested";
}

async function launchedBy(aws, id, plan) {
  // Establish ownership even if the provision runner lost the CreateStack response.
  const { StackEvents } = await aws("cloudformation", "describe-stack-events", ["--stack-name", id]);
  if (!StackEvents?.some(event => event.StackId === id && event.PhysicalResourceId === id &&
    event.LogicalResourceId === stackName(plan.releaseId, plan.launchNonce) && event.ResourceType === "AWS::CloudFormation::Stack" &&
    event.ResourceStatus === "CREATE_IN_PROGRESS" && event.ClientRequestToken === launchToken(plan))) {
    throw new Error("Exact CloudFormation launch operation required");
  }
}

async function verifyLaunchProof(aws, settings, plan, id, directory) {
  const immutable = await readObject(aws, settings, launchKey(plan), join(directory, `${plan.launchNonce}-launch.json`), 2048);
  if (!immutable || Object.keys(immutable.value).sort().join(",") !== markerFields.join(",") ||
    markerFields.some(key => immutable.value[key] !== plan[key])) throw new Error("Immutable launch plan does not match");
  const binding = await readObject(aws, settings, bindingKey(plan), join(directory, `${plan.launchNonce}-binding.json`), 2048);
  if (binding) {
    if (binding.value.stackId !== id || markerFields.some(key => binding.value[key] !== plan[key])) {
      throw new Error("Stack ARN differs from the immutable create response");
    }
  } else await launchedBy(aws, id, plan);
}

async function readObject(aws, settings, key, file, maxSize) {
  const result = await aws("s3api", "get-object", ["--bucket", settings.bucket, "--key", key, "--expected-bucket-owner",
    settings.account, file], stderr => /\((NoSuchKey|AccessDenied)\)/u.test(stderr));
  if (result === null) {
    const listing = await aws("s3api", "list-objects-v2", ["--bucket", settings.bucket, "--prefix", key,
      "--max-keys", "1", "--no-paginate", "--expected-bucket-owner", settings.account]);
    if (listing.IsTruncated || listing.Contents?.some(entry => entry.Key === key) ||
      !Number.isSafeInteger(listing.KeyCount)) throw new Error("Expiry proof could not be read");
    return null;
  }
  if (!/^"[a-f0-9]{32}"$/u.test(result.ETag ?? "") || !Number.isSafeInteger(result.ContentLength) ||
    result.ContentLength < 1 || result.ContentLength > maxSize) {
    throw new Error("Ephemeral expiry object refused");
  }
  const bytes = readFileSync(file);
  if (bytes.length !== result.ContentLength) throw new Error("Ephemeral expiry object length differs from provider metadata");
  return { etag: result.ETag, value: JSON.parse(bytes) };
}

async function writeQueue(aws, settings, file, pending, etag, ownedQueue) {
  writeFileSync(file, JSON.stringify(pending), { mode: 0o600 });
  const result = await aws("s3api", "put-object", ["--bucket", settings.bucket, "--key", ownedQueue, "--body", file,
    ...(etag ? ["--if-match", etag] : ["--if-none-match", "*"]), "--server-side-encryption", "AES256",
    "--expected-bucket-owner", settings.account]);
  if (!/^"[a-f0-9]{32}"$/u.test(result.ETag ?? "")) throw new Error("Expiry queue write was not confirmed");
  return result.ETag;
}

const activeStatuses = ["CREATE_IN_PROGRESS", "CREATE_FAILED", "CREATE_COMPLETE", "ROLLBACK_IN_PROGRESS",
  "ROLLBACK_FAILED", "ROLLBACK_COMPLETE", "DELETE_IN_PROGRESS", "DELETE_FAILED", "UPDATE_IN_PROGRESS",
  "UPDATE_COMPLETE_CLEANUP_IN_PROGRESS", "UPDATE_COMPLETE", "UPDATE_FAILED", "UPDATE_ROLLBACK_IN_PROGRESS",
  "UPDATE_ROLLBACK_FAILED", "UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS", "UPDATE_ROLLBACK_COMPLETE",
  "IMPORT_IN_PROGRESS", "IMPORT_COMPLETE", "IMPORT_ROLLBACK_IN_PROGRESS", "IMPORT_ROLLBACK_FAILED", "IMPORT_ROLLBACK_COMPLETE"];

async function* activeStackPages(aws) {
  const tokens = new Set();
  let token;
  do {
    const page = await aws("cloudformation", "list-stacks", ["--no-paginate", "--stack-status-filter", ...activeStatuses,
      ...(token ? ["--next-token", token] : [])]);
    if (!Array.isArray(page.StackSummaries)) throw new Error("Ephemeral active inventory refused");
    yield page.StackSummaries;
    token = page.NextToken;
    if (token && (typeof token !== "string" || tokens.has(token))) throw new Error("Ephemeral active inventory pagination refused");
    if (token) tokens.add(token);
  } while (token);
}

export async function cleanExpiredStacks({ aws, settings, directory, now = new Date(), privateScope, record }) {
  const isPrivate = privateScope !== undefined;
  await verifyAwsAccount(aws, settings, "cleanup", isPrivate);
  if (isPrivate && (!isReleaseId(privateScope.releaseId) || !privateScope.releaseId.endsWith("-1") ||
    !/^(?!0{32}$)[a-f0-9]{32}$/u.test(privateScope.launchNonce ?? ""))) throw new Error("Exact private launch scope required");
  const ownedQueue = isPrivate ? `expiry/${privateScope.releaseId}/${privateScope.launchNonce}/pending.json` : queueKey;
  const allowed = (id, plan) => !isPrivate || (plan?.releaseId === privateScope.releaseId &&
    plan?.launchNonce === privateScope.launchNonce && matchesStackId(id, settings, privateScope));
  const queueFile = join(directory, "pending.json");
  const stored = await readObject(aws, settings, ownedQueue, queueFile, isPrivate ? 16_384 : 8_000_000);
  let etag = stored?.etag;
  const pending = stored?.value ?? { version: 1, stacks: {} };
  if (pending.version !== 1 || !pending.stacks || Object.getPrototypeOf(pending.stacks) !== Object.prototype) {
    throw new Error("Ephemeral expiry queue refused");
  }
  const results = [];
  const recorded = new Set(Object.keys(pending.stacks));
  if (isPrivate && (recorded.size > 1 || !Object.entries(pending.stacks).every(([id,plan]) => allowed(id,plan)))) {
    throw new Error("Private expiry queue contains another launch");
  }
  for await (const summaries of activeStackPages(aws)) {
    for (const { StackName, StackId, CreationTime } of summaries) {
      const match = /^lash-her-ephemeral-(p1-[0-9]+-[0-9]+)-([0-9a-f]{32})$/u.exec(StackName ?? "");
      if (!match || !isReleaseId(match[1])) continue;
      const [, releaseId, launchNonce] = match, identity = { releaseId, launchNonce };
      if (!allowed(StackId,identity) || !matchesStackId(StackId, settings, identity) || Object.hasOwn(pending.stacks, StackId) ||
        !(now.getTime() - Date.parse(CreationTime) >= RELEASE_LIFETIME - 10 * 60_000)) continue;
      try {
        const marker = await readObject(aws, settings, launchKey(identity), join(directory, `${StackName}.json`), 2048);
        const plan = marker?.value;
        if (plan?.releaseId !== releaseId || plan.launchNonce !== launchNonce) throw new Error("Exact launch record required");
        if (Date.parse(plan.expiresAt) > now.getTime()) continue;
        const stack = await describeStack(aws, StackId);
        if (assertOwnedStack(stack, settings, plan, now) !== StackId) throw new Error("Exact owned stack required");
        await verifyLaunchProof(aws, settings, plan, StackId, directory);
        pending.stacks[StackId] = plan;
      } catch {
        results.push({ releaseId, state: "refused" });
      }
    }
  }
  if (isPrivate && Object.keys(pending.stacks).length > 1) throw new Error("Private launch has ambiguous authorization records");
  if (Object.keys(pending.stacks).length > recorded.size) etag = await writeQueue(aws, settings, queueFile, pending, etag, ownedQueue);
  let changed = false;
  for (const [id, plan] of Object.entries(pending.stacks)) {
    try {
      const state = await cleanExpiredStack({ aws, settings, plan, id, directory, persisted: recorded.has(id), now, privateV4:isPrivate, record });
      if (state) results.push({ releaseId: plan.releaseId, state });
      // Retain the single private terminal record so disabling an independent
      // schedule can be retried after a crash or a lost provider response.
      if (state === "deleted" && !isPrivate) {
        delete pending.stacks[id];
        changed = true;
      }
    } catch {
      results.push({ releaseId: plan?.releaseId, state: "refused" });
    }
  }
  if (changed) await writeQueue(aws, settings, queueFile, pending, etag, ownedQueue);
  return results;
}


// The caller verifies the role and the IAM-enforced CreateStack deadline.
// Keep the schedule enabled on any uncertain provider observation.
export async function probePrivateExpiry({ aws, settings, scope, directory, launchBy, now = Date.now() }) {
  await verifyAwsAccount(aws,settings,"cleanup",true);
  if (now >= Date.parse(launchBy)) throw new Error("The owned create window expired");
  for await (const page of activeStackPages(aws)) {
    if (page.some(stack => stack.StackName === stackName(scope.releaseId,scope.launchNonce))) {
      throw new Error("The expiry probe requires an unused exact launch");
    }
  }
  for (const [object,file] of [[launchKey(scope),"probe-launch.json"],[bindingKey(scope),"probe-binding.json"]]) {
    if (await readObject(aws,settings,object,join(directory,file),2048)) {
      throw new Error("The expiry probe found an earlier launch record");
    }
  }
  return {state:"private-ec2-cleanup-ready",...scope};
}

export async function inspectUnusedPrivateExpiry({ aws, settings, scope, directory, launchBy, now = Date.now() }) {
  if (!Number.isFinite(Date.parse(launchBy)) || now < Date.parse(launchBy) + 15 * 60_000) return false;
  const [marker, binding, stack] = await Promise.all([
    readObject(aws, settings, launchKey(scope), join(directory,"idle-launch.json"), 2048),
    readObject(aws, settings, bindingKey(scope), join(directory,"idle-binding.json"), 2048),
    describeStack(aws,stackName(scope.releaseId,scope.launchNonce)),
  ]);
  // A create response or surviving stack requires the ordinary owned
  // reconciliation path even when the independent schedule has fired late.
  if (binding !== null || stack !== null) return false;
  return marker === null || (marker.value.releaseId === scope.releaseId && marker.value.launchNonce === scope.launchNonce &&
    Number.isFinite(Date.parse(marker.value.expiresAt)) && Date.parse(marker.value.expiresAt) <= now);
}

// Control stack reuse must never invoke cleanup. Read the retained queue, bind
// the original launch to the full ARN again, then require a terminal readback.
export async function verifyRetiredPrivateLaunch({ aws, settings, scope, directory, now = new Date() }) {
  if (!isReleaseId(scope.releaseId) || !scope.releaseId.endsWith("-1") ||
      !/^(?!0{32}$)[a-f0-9]{32}$/u.test(scope.launchNonce ?? "")) throw new Error("Invalid prior scope");
  const key = `expiry/${scope.releaseId}/${scope.launchNonce}/pending.json`;
  const queue = (await readObject(aws, settings, key, join(directory, "retired.json"), 16_384))?.value;
  if (queue?.version !== 1 || !queue.stacks || Object.keys(queue.stacks).length !== 1) {
    throw new Error("Single prior release receipt required");
  }
  const [[id, plan]] = Object.entries(queue.stacks);
  if (!matchesStackId(id, settings, scope) || plan?.releaseId !== scope.releaseId || plan.launchNonce !== scope.launchNonce ||
      Object.keys(plan).sort().join(",") !== markerFields.join(",") || !(Date.parse(plan.expiresAt) <= now.getTime())) {
    throw new Error("Prior launch identity refused");
  }
  await verifyLaunchProof(aws, settings, plan, id, directory);
  const stack = await describeStack(aws, id);
  if (stack?.StackStatus !== "DELETE_COMPLETE" || stack.LastUpdatedTime != null ||
      assertOwnedStack(stack, settings, plan, now, { completedPrivateArn: id }) !== id) {
    throw new Error("Prior release deletion unverified");
  }
  for await (const page of activeStackPages(aws)) {
    if (page.some(row => typeof row.StackName !== "string" || row.StackName.startsWith("lash-her-ephemeral-p1-"))) {
      throw new Error("Active staging release prevents control reuse");
    }
  }
  return id;
}
