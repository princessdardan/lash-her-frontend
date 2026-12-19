import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { assertOwnedResources, assertOwnedStack, hash, isReleaseId, RELEASE_LIFETIME, resourceTypes, stackName, stackTags } from "./policy.mjs";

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

export function awsClient(settings, execute = exec) {
  const env = { PATH: process.env.PATH, AWS_PAGER: "", AWS_CLI_AUTO_PROMPT: "off", AWS_EC2_METADATA_DISABLED: "true",
    AWS_CONFIG_FILE: "/dev/null", AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
    AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    AWS_SESSION_TOKEN: process.env.AWS_SESSION_TOKEN };
  return async (service, operation, args = [], tolerate) => {
    try {
      const { stdout } = await execute("aws", ["--region", settings.region, "--output", "json", "--no-cli-pager", service, operation, ...args],
        { encoding: "utf8", timeout: 80_000, maxBuffer: 16_000_000, env });
      return stdout.trim() === "" ? {} : JSON.parse(stdout);
    } catch (error) {
      if (tolerate?.(String(error.stderr))) return null;
      throw new Error(`AWS ephemeral staging command failed (${service} ${operation})`);
    }
  };
}

export async function verifyAwsAccount(aws, settings, purpose) {
  const caller = await aws("sts", "get-caller-identity");
  if (!["provision", "cleanup"].includes(purpose) || caller.Account !== settings.account ||
    !caller.Arn?.startsWith(`arn:aws:sts::${settings.account}:assumed-role/lash-her-ephemeral-${purpose}/`)) {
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

export async function createEphemeralStack({ aws, settings, plan, template, directory, fresh, pause }) {
  const name = stackName(plan.releaseId, plan.launchNonce);
  const artifact = join(directory, "launch.json");
  writeFileSync(artifact, JSON.stringify(plan), { mode: 0o600, flag: "wx" });
  if (templateHash(JSON.parse(readFileSync(template, "utf8"))) !== plan.templateSha256) throw new Error("Ephemeral template changed");
  await verifyAwsAccount(aws, settings, "provision");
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
  const input = {
    StackName: name, RoleARN: role(settings), EnableTerminationProtection: false, OnFailure: "ROLLBACK",
    ClientRequestToken: launchToken(plan), TimeoutInMinutes: 15,
    ResourceTypes: [...new Set(Object.values(resourceTypes))],
    TemplateBody: readFileSync(template, "utf8"),
    Parameters: Object.entries({ HostAmi: settings.ami, ExpiresEpoch: String(Math.floor(Date.parse(plan.expiresAt) / 1000)) })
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
  assertOwnedResources(resources);
  if (resources.length !== Object.keys(resourceTypes).length ||
    resources.find(resource => resource.LogicalResourceId === "Host")?.PhysicalResourceId !== outputs.InstanceId) {
    throw new Error("Stack instance output does not match the owned resource");
  }
  return { stackId: StackId, instanceId: outputs.InstanceId, gatewayIp: outputs.GatewayIp };
}

async function stackResources(aws, id) {
  return (await aws("cloudformation", "list-stack-resources", ["--stack-name", id])).StackResourceSummaries;
}

export async function configureEphemeralHost({ aws, settings, plan, host, packet, pause }) {
  const digest = hash(readFileSync(packet));
  await aws("s3api", "put-object", ["--bucket", settings.bucket, "--key", packetKey(plan.releaseId, digest), "--body", packet,
    "--if-none-match", "*", "--server-side-encryption", "AES256", "--expected-bucket-owner", settings.account]);
  await poll(36, async () => (await aws("ssm", "describe-instance-information",
    ["--filters", `Key=InstanceIds,Values=${host.instanceId}`])).InstanceInformationList,
  value => value?.length === 1 && value[0].InstanceId === host.instanceId && value[0].PingStatus === "Online", () => true, pause);
  const result = await aws("ssm", "send-command", ["--document-name", "lash-her-ephemeral-bootstrap-v1", "--document-version", "1",
    "--document-hash", settings.ssmDocumentHash, "--document-hash-type", "Sha256",
    "--instance-ids", host.instanceId, "--timeout-seconds", "1500", "--parameters",
    JSON.stringify({ Bucket: [settings.bucket], Account: [settings.account], Region: [settings.region],
      ReleaseId: [plan.releaseId], PacketSha256: [digest] })]);
  const id = result.Command?.CommandId;
  if (!/^[a-f0-9-]{36}$/u.test(id ?? "")) throw new Error("Invalid owned bootstrap command ID");
  const invocation = await poll(155, () => aws("ssm", "get-command-invocation", ["--command-id", id, "--instance-id", host.instanceId],
    stderr => /\(InvocationDoesNotExist\)/u.test(stderr)), value => value?.Status === "Success",
  value => value === null || ["Pending", "InProgress", "Delayed"].includes(value.Status), pause);
  if (invocation.InstanceId !== host.instanceId || invocation.CommandId !== id ||
    invocation.DocumentName !== "lash-her-ephemeral-bootstrap-v1" || invocation.DocumentVersion !== "1" ||
    invocation.ResponseCode !== 0) throw new Error("Exact owned bootstrap result required");
  const receipt = JSON.parse(invocation.StandardOutputContent);
  if (receipt.releaseId !== plan.releaseId || receipt.candidateSha256 !== plan.candidateSha256 ||
    receipt.gatewayIp !== host.gatewayIp) throw new Error("Host bootstrap receipt belongs to another release");
  return receipt;
}

export async function cleanExpiredStack({ aws, settings, plan, id, directory, persisted = false, now = new Date() }) {
  if (Object.keys(plan).sort().join(",") !== markerFields.join(",")) throw new Error("Unexpected ephemeral launch record");
  if (!Number.isFinite(Date.parse(plan.expiresAt))) throw new Error("Unexpected ephemeral expiration");
  if (!(Date.parse(plan.expiresAt) <= now.getTime())) return null;
  if (!matchesStackId(id, settings, plan)) throw new Error("Exact stack ARN required");
  await verifyLaunchProof(aws, settings, plan, id, directory);
  const stack = await describeStack(aws, id);
  if (assertOwnedStack(stack, settings, plan, now) !== id || stack.LastUpdatedTime != null) {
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
  if (resources?.length !== 0 || !["CREATE_FAILED", "ROLLBACK_COMPLETE", "DELETE_FAILED"].includes(stack.StackStatus)) {
    assertOwnedResources(resources);
  }
  if (stack.StackStatus === "CREATE_COMPLETE" && (resources.length !== Object.keys(resourceTypes).length ||
    !/^i-[0-9a-f]{17}$/u.test(resources.find(resource => resource.LogicalResourceId === "Host")?.PhysicalResourceId ?? "") ||
    resources.find(resource => resource.LogicalResourceId === "Host")?.PhysicalResourceId !==
      stack.Outputs?.find(output => output.OutputKey === "InstanceId")?.OutputValue)) throw new Error("Complete original instance inventory required");
  await aws("cloudformation", "delete-stack", ["--stack-name", id, "--client-request-token",
    `expiry-${plan.releaseId}-${plan.candidateSha256.slice(0, 12)}-${now.getTime()}`]);
  return "delete-requested";
}

function matchesStackId(id, settings, plan) {
  const name = stackName(plan.releaseId, plan.launchNonce);
  return new RegExp(`^arn:aws:cloudformation:${settings.region}:${settings.account}:stack/${name}/[a-f0-9-]{36}$`, "u").test(id ?? "");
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

async function writeQueue(aws, settings, file, pending, etag) {
  writeFileSync(file, JSON.stringify(pending), { mode: 0o600 });
  const result = await aws("s3api", "put-object", ["--bucket", settings.bucket, "--key", queueKey, "--body", file,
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

export async function cleanExpiredStacks({ aws, settings, directory, now = new Date() }) {
  await verifyAwsAccount(aws, settings, "cleanup");
  const queueFile = join(directory, "pending.json");
  const stored = await readObject(aws, settings, queueKey, queueFile, 8_000_000);
  let etag = stored?.etag;
  const pending = stored?.value ?? { version: 1, stacks: {} };
  if (pending.version !== 1 || !pending.stacks || Object.getPrototypeOf(pending.stacks) !== Object.prototype) {
    throw new Error("Ephemeral expiry queue refused");
  }
  const results = [];
  const recorded = new Set(Object.keys(pending.stacks));
  for await (const summaries of activeStackPages(aws)) {
    for (const { StackName, StackId, CreationTime } of summaries) {
      const match = /^lash-her-ephemeral-(p1-[0-9]+-[0-9]+)-([0-9a-f]{32})$/u.exec(StackName ?? "");
      if (!match || !isReleaseId(match[1])) continue;
      const [, releaseId, launchNonce] = match, identity = { releaseId, launchNonce };
      if (!matchesStackId(StackId, settings, identity) || Object.hasOwn(pending.stacks, StackId) ||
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
  if (Object.keys(pending.stacks).length > recorded.size) etag = await writeQueue(aws, settings, queueFile, pending, etag);
  let changed = false;
  for (const [id, plan] of Object.entries(pending.stacks)) {
    try {
      const state = await cleanExpiredStack({ aws, settings, plan, id, directory, persisted: recorded.has(id), now });
      if (state) results.push({ releaseId: plan.releaseId, state });
      if (state === "deleted") {
        delete pending.stacks[id];
        changed = true;
      }
    } catch {
      results.push({ releaseId: plan?.releaseId, state: "refused" });
    }
  }
  if (changed) await writeQueue(aws, settings, queueFile, pending, etag);
  return results;
}
