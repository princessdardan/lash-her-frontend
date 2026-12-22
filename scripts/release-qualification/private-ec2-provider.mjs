import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { awsClient, describeStack, verifyAwsAccount } from "../../ops/platform/ephemeral-staging/cloud.mjs";
import { privateControlTemplatePin } from "./private-ec2-control.mjs";
import { privateLaunchIntentStore } from "./private-staging-intent.mjs";

const rule = "lash-her-ephemeral-private-expiry";
const provision = "lash-her-ephemeral-private-provision";

function session(env) {
  const credentials = {};
  for (const key of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"]) {
    credentials[key] = env[key];
    delete env[key];
  }
  assert.ok(Object.values(credentials).every(value => typeof value === "string" && value.length > 0),
    "Temporary AWS session required");
  return credentials;
}

async function waitFor(read, state, pending, pause) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const current = await read();
    if (state(current)) return current;
    if (!pending(current)) throw new Error("Unexpected control transition");
    await pause(5000);
  }
  throw new Error("Control transition requires reconciliation");
}

// This adapter can retarget only the existing stack. The release-specific
// provision role is assumed after the independent expiry schedule is armed.
export async function privateEc2Provider({ settings, directory, releaseId, env = process.env,
  execute, pause = sleep }) {
  const credentials = session(env);
  const { url: controlTemplateUrl } = privateControlTemplatePin(settings);
  const { account, region, bucket, controlStackArn: stack, fixedControlParameters: pins } = settings;
  assert.match(account, /^[0-9]{12}$/u);
  assert.equal(region, "us-east-1");
  assert.equal(settings.ami, pins.HostAmi);
  assert.match(settings.ami, /^ami-[a-f0-9]{17}$/u);
  assert.match(settings.privateSsmDocumentHash, /^(?!0{64}$)[a-f0-9]{64}$/u);
  assert.match(releaseId, /^p1-[1-9][0-9]{0,19}-1$/u);
  const namespace = `arn:aws:cloudformation:${region}:${account}`;
  assert.ok(stack.startsWith(namespace + ":stack/lash-her-ephemeral-"));
  assert.match(stack, /:stack\/[a-zA-Z0-9-]+\/[a-f0-9-]{36}$/u);
  const rolePrefix = `arn:aws:iam::${account}:role/`;
  const controllerName = pins.ProvisionPrincipal.split("/").at(-1);
  assert.ok(pins.ProvisionPrincipal.startsWith(rolePrefix) && pins.CleanupPrincipal !== pins.ProvisionPrincipal);
  assert.match(controllerName, /^[A-Za-z0-9_+=,.@-]{1,64}$/u);
  assert.ok(![provision, "lash-her-ephemeral-private-cleanup", "lash-her-ephemeral-stack",
    "lash-her-ephemeral-host"].includes(controllerName));
  const client = awsClient(settings, execute, credentials);
  const caller = await client("sts", "get-caller-identity");
  assert.ok(caller.Account === account &&
    caller.Arn?.startsWith(`arn:aws:sts::${account}:assumed-role/${controllerName}/`), "Unexpected control principal");
  const launchStore = privateLaunchIntentStore({aws:client,settings,directory,releaseId});
  let uploaded, changeId, verified, applyAttempted = false, applied = false, armed = false, provisionClient;
  const cfn = (op, args) => client("cloudformation", op, ["--stack-name", stack, ...args]);
  const controller = {
    launchStore,
    async storeExpiry(key, packet) {
      assert.ok(!uploaded && !changeId);
      const { packet: path, codeSha256, size } = packet;
      const file = lstatSync(path);
      assert.ok(file.isFile() && file.nlink === 1 && file.size === size && size > 0 && size < 1_000_000);
      const digest = createHash("sha256").update(readFileSync(path)).digest();
      assert.equal(codeSha256, digest.toString("hex"));
      const nonce = key.split("/")[2];
      assert.match(nonce, /^(?!0{32}$)[a-f0-9]{32}$/u);
      assert.equal(key, `bootstrap/${releaseId}/${nonce}/expiry-${codeSha256}.zip`);
      const checksum = digest.toString("base64");
      const result = await client("s3api", "put-object", ["--bucket", bucket, "--expected-bucket-owner", account,
        "--key", key, "--if-none-match", "*", "--server-side-encryption", "AES256", "--body", path,
        "--checksum-sha256", checksum]);
      assert.equal(result.ServerSideEncryption, "AES256");
      assert.equal(result.ChecksumSHA256, checksum);
      assert.match(result.VersionId, /^[a-zA-Z0-9._+/=-]{1,1024}$/u);
      assert.notEqual(result.VersionId, "null");
      uploaded = { nonce, codeSha256, version: result.VersionId };
      return { key, codeSha256, version: result.VersionId };
    },
    async prepare(request) {
      assert.ok(uploaded && !changeId && request.StackName === stack && request.ChangeSetType === "UPDATE" &&
        request.TemplateURL === controlTemplateUrl && request.UsePreviousTemplate === undefined &&
        request.TemplateBody === undefined && request.ChangeSetName === "scope-" + uploaded.nonce);
      const params = Object.fromEntries(request.Parameters.map(p => [p.ParameterKey, p.ParameterValue]));
      assert.equal(request.Parameters.length, 9);
      assert.deepEqual(params, { ...pins, FoundationBucket: bucket, ReleaseId: releaseId, LaunchNonce: uploaded.nonce,
        LaunchBy: params.LaunchBy, ExpiryCodeSha256: uploaded.codeSha256, ExpiryCodeVersion: uploaded.version });
      assert.ok(Date.parse(params.LaunchBy) > Date.now() && Date.parse(params.LaunchBy) <= Date.now() + 900_000);
      const result = await cfn("create-change-set", ["--change-set-type","UPDATE","--template-url",controlTemplateUrl,
        "--capabilities","CAPABILITY_NAMED_IAM","--change-set-name",request.ChangeSetName,
        "--client-token",request.ChangeSetName,"--parameters",JSON.stringify(request.Parameters)]);
      assert.equal(result.StackId, stack);
      assert.ok(result.Id?.startsWith(namespace + ":changeSet/" + request.ChangeSetName + "/"));
      changeId = result.Id;
      return changeId;
    },
    async describe(id) {
      assert.ok(changeId && id === changeId && !applyAttempted);
      verified = undefined;
      const args = ["--change-set-name",id];
      const response = await waitFor(() => cfn("describe-change-set", [...args,"--no-paginate"]),
        r => r.Status === "CREATE_COMPLETE", r => ["CREATE_PENDING","CREATE_IN_PROGRESS"].includes(r.Status), pause);
      const propertyPreview = await cfn("describe-change-set", [...args,"--include-property-values","--no-paginate"]);
      const { TemplateBody: templateBody } = await cfn("get-template", [...args,"--template-stage","Original"]);
      assert.ok([response, propertyPreview].every(preview => preview.StackId === stack && preview.ChangeSetId === id));
      verified = id;
      return {response,propertyPreview,templateBody};
    },
    async apply(id) {
      assert.ok(id && id === changeId && id === verified && !applyAttempted);
      applyAttempted = true;
      // Executing a change set deletes its siblings. Refuse an incomplete inventory.
      const { Summaries: summaries, NextToken: nextToken } = await cfn("list-change-sets", ["--no-paginate"]);
      assert.ok(nextToken == null && Array.isArray(summaries) && summaries.length === 1,
        "Expected exactly one control change set");
      const [summary] = summaries;
      assert.ok(summary.StackId === stack && summary.ChangeSetId === id &&
        summary.ChangeSetName === "scope-" + uploaded.nonce && summary.Status === "CREATE_COMPLETE" &&
        summary.ExecutionStatus === "AVAILABLE", "The sole control change set must be the verified executable preview");
      await cfn("execute-change-set",["--change-set-name",id,"--client-request-token","bind-" + uploaded.nonce]);
      await waitFor(() => describeStack(client, stack),
        s => s?.StackId === stack && s.StackStatus === "UPDATE_COMPLETE" &&
          s.Parameters?.some(p => p.ParameterKey === "LaunchNonce" && p.ParameterValue === uploaded.nonce),
        s => s?.StackId === stack && ["CREATE_COMPLETE","UPDATE_COMPLETE","UPDATE_IN_PROGRESS",
          "UPDATE_COMPLETE_CLEANUP_IN_PROGRESS"].includes(s.StackStatus), pause);
      applied = true;
    },
    async enableRule(name) {
      assert.ok(applied && !armed && name === rule);
      const args = ["--name", rule];
      await client("events", "enable-rule",args);
      const arn = `arn:aws:events:${region}:${account}:rule/${rule}`;
      await waitFor(() => client("events","describe-rule",args),
        r => r.Arn === arn && r.State === "ENABLED", r => r.Arn === arn && r.State === "DISABLED", pause);
      armed = true;
    },
  };
  const aws = async (...args) => {
    assert.ok(armed, "Provisioning refused before automatic expiry");
    if (!provisionClient) {
      const { Credentials: c } = await client("sts","assume-role",["--role-arn",rolePrefix + provision,
        "--role-session-name","stage-" + releaseId,"--duration-seconds","3600"]);
      const delegated = awsClient(settings,execute,session({AWS_ACCESS_KEY_ID:c?.AccessKeyId,
        AWS_SECRET_ACCESS_KEY:c?.SecretAccessKey,AWS_SESSION_TOKEN:c?.SessionToken}));
      await verifyAwsAccount(delegated,settings,"provision",true);
      provisionClient = delegated;
    }
    return provisionClient(...args);
  };
  return { aws, control: {aws:client,controller} };
}
