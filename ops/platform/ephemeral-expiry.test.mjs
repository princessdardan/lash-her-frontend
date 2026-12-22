import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { awsClient, cleanExpiredStacks, templateHash, verifyAwsAccount } from "./ephemeral-staging/cloud.mjs";
import { creationPlan, resourceTypes, stackName, stackTags } from "./ephemeral-staging/policy.mjs";
import { privateEc2ResourceTypes } from "./ephemeral-staging/ec2-toolchain.mjs";

const region = "ca-central-1", account = "123456789012";
const settings = { region, account, bucket: "lash-her-ephemeral-stage-fixture" };
const template = JSON.parse(readFileSync(new URL("./ephemeral-staging/stack.cfn.json", import.meta.url), "utf8"));
const time = new Date("2026-12-17T00:00:00.000Z"), expired = new Date("2026-12-17T02:01:00.000Z");
const instanceId = "i-0123456789abcdef0";
const resources = Object.entries(resourceTypes).map(([LogicalResourceId, ResourceType]) => ({
  LogicalResourceId, ResourceType, PhysicalResourceId: LogicalResourceId === "Host" ? instanceId : `resource-${LogicalResourceId}`,
}));
const etag = `"${"e".repeat(32)}"`;
const makeLaunch = (runId, location = region) => {
  const plan = creationPlan({ runId, attempt: "1" }, "a".repeat(64), templateHash(template), time);
  const name = stackName(plan.releaseId, plan.launchNonce);
  const id = `arn:aws:cloudformation:${location}:${account}:stack/${name}/00000000-aaaa-bbbb-cccc-000000000000`;
  const stack = { StackName: name, StackId: id, StackStatus: "CREATE_COMPLETE", EnableTerminationProtection: false,
    CreationTime: time.toISOString(), RoleARN: `arn:aws:iam::${account}:role/lash-her-ephemeral-stack`,
    Tags: Object.entries(stackTags(plan)).map(([Key, Value]) => ({ Key, Value })),
    Outputs: [{ OutputKey: "InstanceId", OutputValue: instanceId }] };
  return { plan, id, stack, events: [{ StackId: id, PhysicalResourceId: id, LogicalResourceId: name,
    ClientRequestToken: `launch-${plan.launchNonce}`, ResourceType: "AWS::CloudFormation::Stack", ResourceStatus: "CREATE_IN_PROGRESS" }] };
};
const key = (type, value) => `${type}/${value.plan.releaseId}/${value.plan.launchNonce}.json`;

function fixture(t, privateScope, location = region) {
  const directory = mkdtempSync(join(tmpdir(), "ephemeral-expiry-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const objects = new Map(), stacks = new Map(), deleteRequests = [], objectReads = [];
  const queue = privateScope ? `expiry/${privateScope.releaseId}/${privateScope.launchNonce}/pending.json` : "expiry/pending.json";
  const tokens = [], records = [];
  const state = { pages: [], events: [], inventory: resources, body: template };
  const put = (type, release) => objects.set(key(type, release), type === "launches" ? release.plan : { ...release.plan, stackId: release.id });
  const add = (release, bound = true) => {
    put("launches", release);
    if (bound) put("bindings", release);
    stacks.set(release.id, release.stack);
    state.pages = [[...stacks.values()]];
    state.events.push(...release.events);
  };
  const aws = async (_service, command, args = []) => {
    const arg = name => args[args.indexOf(name) + 1];
    switch (command) {
      case "get-caller-identity": return { Account: account, Arn: `arn:aws:sts::${account}:assumed-role/lash-her-ephemeral-${privateScope ? "private-" : ""}cleanup/mock` };
      case "get-object": {
        const name = arg("--key");
        objectReads.push(name);
        if (!objects.has(name)) return null;
        const bytes = Buffer.from(JSON.stringify(objects.get(name)));
        writeFileSync(args.at(-1), bytes);
        return { ETag: etag, ContentLength: bytes.length };
      }
      case "list-objects-v2": return { KeyCount: objects.has(arg("--prefix")) ? 1 : 0,
        Contents: objects.has(arg("--prefix")) ? [{ Key: arg("--prefix") }] : [] };
      case "put-object":
        assert.equal(arg("--key"), queue);
        assert.equal(arg(objects.has(queue) ? "--if-match" : "--if-none-match"), objects.has(queue) ? etag : "*");
        objects.set(arg("--key"), JSON.parse(readFileSync(arg("--body"), "utf8")));
        return { ETag: etag };
      case "list-stacks": {
        assert.ok(args.includes("--no-paginate"));
        assert.ok(!args.includes("DELETE_COMPLETE"));
        const index = args.includes("--next-token") ? Number(arg("--next-token")) : 0;
        return { StackSummaries: state.pages[index] ?? [], ...(index + 1 >= state.pages.length ? {} : { NextToken: String(index + 1) }) };
      }
      case "describe-stack-events": return { StackEvents: state.events.filter(event => event.StackId === arg("--stack-name")) };
      case "describe-stacks": return stacks.has(arg("--stack-name")) ? { Stacks: [stacks.get(arg("--stack-name"))] } : null;
      case "get-template": return { TemplateBody: state.body };
      case "list-stack-resources": return { StackResourceSummaries: state.inventory };
      case "delete-stack":
        deleteRequests.push(arg("--stack-name"));
        tokens.push(arg("--client-request-token"));
        if (state.loseResponse) throw new Error("Response lost");
        return {};
      default: assert.fail(command);
    }
  };
  return { add, aws, directory, state, deleteRequests, tokens, records, stacks, objects, objectReads, put,
    sweep: now => cleanExpiredStacks({ aws, settings: { ...settings, region: location }, directory, now,
      privateScope, record: ids => records.push(ids) }) };
}

test("large active inventories paginate, ignore historical launches and confirm delayed deletion separately", async t => {
  const f = fixture(t), release = makeLaunch("3101");
  f.add(release);
  const unrelated = Array.from({ length: 1_202 }, (_, i) => ({ StackName: `unrelated-stack-${i}`, CreationTime: time.toISOString() }));
  f.state.pages = [unrelated.slice(0, 600), unrelated.slice(600), [release.stack]];
  for (let i = 0; i < 1200; i++) f.objects.set(`launches/historical/${i}.json`, {});
  assert.deepEqual(await f.sweep(time), []);
  assert.deepEqual(await f.sweep(expired), [{ releaseId: release.plan.releaseId, state: "delete-requested" }]);
  assert.deepEqual(f.deleteRequests, [release.id]);
  release.stack.StackStatus = "DELETE_IN_PROGRESS";
  assert.deepEqual(await f.sweep(expired), [{ releaseId: release.plan.releaseId, state: "pending" }]);
  f.state.pages = [];
  release.stack.StackStatus = "DELETE_COMPLETE";
  assert.deepEqual(await f.sweep(expired), [{ releaseId: release.plan.releaseId, state: "deleted" }]);
  assert.deepEqual(f.objects.get("expiry/pending.json").stacks, {});
  assert.ok(f.objectReads.every(name => !name.includes("historical")));
});

test("copied tags on a replacement cannot override the immutable returned ARN, including a poisoned pending queue", async t => {
  const f = fixture(t), release = makeLaunch("3102");
  f.add(release);
  const id = release.id.replace("00000000-aaaa", "11111111-aaaa");
  const copy = { ...release.stack, StackId: id };
  f.stacks.set(id, copy);
  f.state.pages = [[copy]];
  assert.deepEqual(await f.sweep(expired), [{ releaseId: release.plan.releaseId, state: "refused" }]);
  f.objects.set("expiry/pending.json", { version: 1, stacks: { [id]: release.plan } });
  const offset = f.objectReads.length;
  assert.deepEqual(await f.sweep(expired), [{ releaseId: release.plan.releaseId, state: "refused" }]);
  assert.ok(f.objectReads.slice(offset).includes(key("launches", release)));
  assert.ok(f.objectReads.slice(offset).includes(key("bindings", release)));
  assert.deepEqual(f.deleteRequests, []);
});

test("lost launch response requires exact CloudFormation event and cleans failed partial launches only", async t => {
  const f = fixture(t), left = makeLaunch("3103"), right = makeLaunch("3104");
  left.stack.StackStatus = "ROLLBACK_COMPLETE";
  right.stack.StackStatus = "CREATE_FAILED";
  right.events = [];
  f.add(left, false);
  f.add(right, false);
  f.state.inventory = resources.slice(0, 1);
  const results = await f.sweep(expired);
  assert.ok(results.some(item => item.releaseId === left.plan.releaseId && item.state === "delete-requested"));
  assert.ok(results.some(item => item.releaseId === right.plan.releaseId && item.state === "refused"));
  assert.deepEqual(f.deleteRequests, [left.id]);
});

test("complete stack with incomplete inventory, modified template, foreign resources or update refuses deletion", async t => {
  const f = fixture(t), release = makeLaunch("3105");
  f.add(release);
  f.state.inventory = resources.slice(0, -1);
  assert.equal((await f.sweep(expired))[0].state, "refused");
  f.state.inventory = resources.map(row => row.LogicalResourceId === "Host" ? { ...row, PhysicalResourceId: "i-11111111111111111" } : row);
  assert.equal((await f.sweep(expired))[0].state, "refused");
  f.state.inventory = resources;
  f.state.body = { ...template, Description: "different" };
  assert.equal((await f.sweep(expired))[0].state, "refused");
  f.state.body = template;
  release.stack.LastUpdatedTime = expired.toISOString();
  assert.equal((await f.sweep(expired))[0].state, "refused");
  assert.deepEqual(f.deleteRequests, []);
});


test("private expiry skips all other stacks and retains terminal proof for a failed schedule shutdown", async t => {
  const release=makeLaunch("4105"), foreign=makeLaunch("4106");
  const f=fixture(t,release.plan);
  f.add(release);
  f.add(foreign);
  f.state.inventory=Object.entries(privateEc2ResourceTypes).map(([LogicalResourceId,ResourceType])=>({LogicalResourceId,ResourceType,
    PhysicalResourceId:LogicalResourceId==="Host" ? instanceId : LogicalResourceId==="HostInterface" ? "eni-11111111111111111" : "owned"}));
  const queue=`expiry/${release.plan.releaseId}/${release.plan.launchNonce}/pending.json`;
  f.objects.set(queue,{version:1,stacks:{[foreign.id]:foreign.plan}});
  await assert.rejects(f.sweep(expired),/another launch/u);
  assert.deepEqual(f.deleteRequests,[]);
  f.objects.delete(queue);
  assert.deepEqual(await f.sweep(expired),[{releaseId:release.plan.releaseId,state:"delete-requested"}]);
  release.stack.StackStatus="DELETE_COMPLETE";
  assert.deepEqual(await f.sweep(expired),[{releaseId:release.plan.releaseId,state:"deleted"}]);
  assert.deepEqual(await f.sweep(expired),[{releaseId:release.plan.releaseId,state:"deleted"}]);
  assert.deepEqual(f.deleteRequests,[release.id]);
  assert.ok(f.objects.get(queue).stacks[release.id]);
  assert.ok(!f.objectReads.some(name=>name.includes(foreign.plan.releaseId)));
});

test("only persisted private deletion accepts an omitted protection field and retries rule shutdown", async t => {
  const { finishPrivateExpiry } = await import("../../scripts/release-qualification/private-ec2-expiry.mjs");
  const release = makeLaunch("4107"), f = fixture(t, release.plan);
  f.add(release);
  const { plan, stack, id } = release;
  const queue = 'expiry/' + plan.releaseId + '/' + plan.launchNonce + '/pending.json';
  const disabled = [];
  const sweep = async () => finishPrivateExpiry(await f.sweep(expired), plan, async name => disabled.push(name));
  const refused = [{ releaseId: plan.releaseId, state: "refused" }];
  delete stack.EnableTerminationProtection;
  assert.deepEqual(await sweep(), refused);
  assert.equal(f.objects.has(queue), false);
  stack.StackStatus = "DELETE_COMPLETE";
  assert.deepEqual(await sweep(), refused);
  f.objects.set(queue, { version: 1, stacks: { [id]: plan } });
  f.state.pages = [[]];
  for (const bad of [{ StackId: id.slice(0,-1) + "b" }, { RoleARN: "other" }, { Tags: [] },
    { LastUpdatedTime: time.toISOString() }, { EnableTerminationProtection: true }, { EnableTerminationProtection: null },
    { StackStatus: "DELETE_IN_PROGRESS" }, { StackStatus: "CREATE_COMPLETE" }]) {
    f.stacks.set(id, { ...stack, ...bad });
    assert.deepEqual(await sweep(), refused);
  }
  f.stacks.set(id, stack);
  f.objects.delete(key("bindings", release));
  f.state.events = [];
  assert.deepEqual(await sweep(), refused);
  f.put("bindings", release);
  assert.deepEqual(disabled, []);
  await assert.rejects(finishPrivateExpiry(await f.sweep(expired), plan, async () => {
    throw new Error("shutdown interrupted");
  }), /shutdown interrupted/u);
  const done = [{ releaseId: plan.releaseId, state: "deleted" }];
  assert.deepEqual(await sweep(), done);
  assert.deepEqual(await sweep(), done);
  for (const result of [[], [...done, ...refused], [{ ...done[0], releaseId: "p1-999-1" }], { probeOnly: true }]) {
    await finishPrivateExpiry(result, plan, () => assert.fail("unexpected shutdown"));
  }
  assert.deepEqual(disabled, Array(2).fill("lash-her-ephemeral-private-expiry"));
  assert.deepEqual(f.deleteRequests, []);
  assert.ok(f.objects.get(queue).stacks[id]);
});

test("retargeting requires independent historical identity and an empty active inventory without cleanup", async t => {
  const { verifyRetiredPrivateLaunch } = await import("./ephemeral-staging/cloud.mjs");
  const { plan, stack, id, events } = makeLaunch("4110");
  const f = fixture(t, plan);
  const read = () => verifyRetiredPrivateLaunch({ aws: f.aws, settings, scope: plan, directory: f.directory, now: expired });
  f.add({ plan, stack, id, events });
  await assert.rejects(read(), /prior release receipt/u);
  f.objects.set(`expiry/${plan.releaseId}/${plan.launchNonce}/pending.json`, { version: 1, stacks: { [id]: plan } });
  await assert.rejects(read(), /deletion unverified/u);
  stack.StackStatus = "DELETE_COMPLETE";
  delete stack.EnableTerminationProtection;
  f.state.pages = [[], [makeLaunch("4111").stack]];
  await assert.rejects(read(), /Active staging/u);
  f.state.pages = [[]];
  assert.equal(await read(), id);
  f.stacks.delete(id);
  await assert.rejects(read(), /deletion unverified/u);
  assert.deepEqual(f.deleteRequests, []);
});

test("rehearsed control handoff rechecks prior retirement and a disabled then enabled single target", async t => {
  const { bindPrivateControl, privateControlStackPolicy, privateControlTemplate } = await import("../../scripts/release-qualification/private-ec2-control.mjs");
  const prior = makeLaunch("4112");
  const f = fixture(t, prior.plan);
  prior.id = prior.stack.StackId = prior.id.replace(region, "us-east-1");
  prior.stack.StackStatus = "DELETE_COMPLETE";
  delete prior.stack.EnableTerminationProtection;
  f.add(prior);
  f.state.pages = [[]];
  f.objects.set(`expiry/${prior.plan.releaseId}/${prior.plan.launchNonce}/pending.json`, { version: 1, stacks: { [prior.id]: prior.plan } });
  const prefix = `arn:aws:cloudformation:us-east-1:${account}`;
  const controlStackArn = prefix + ":stack/lash-her-ephemeral-control/00000000-aaaa-bbbb-cccc-000000000000";
  const fixedControlParameters = { HostAmi: "ami-0123456789abcdef0", CleanupPrincipal: `arn:aws:iam::${account}:role/cleanup`,
    ProvisionPrincipal: `arn:aws:iam::${account}:role/provision` };
  const rule = "lash-her-ephemeral-private-expiry", functionArn = `arn:aws:lambda:us-east-1:${account}:function:${rule}`;
  const config = { ...settings, region: "us-east-1", controlStackArn, fixedControlParameters, controlTemplateVersion: "version-1" };
  const templateBody = privateControlTemplate(config);
  const controlResources = Object.entries(templateBody.Resources).map(([LogicalResourceId,{Type}]) => ({
    LogicalResourceId, ResourceType:Type, ResourceStatus:"CREATE_COMPLETE",
    PhysicalResourceId:["ExpiryRule","ExpiryFunction"].includes(LogicalResourceId) ? rule : "owned-" + LogicalResourceId,
  }));
  const physical = Object.fromEntries(controlResources.map(r => [r.LogicalResourceId,r.PhysicalResourceId]));
  let state = "DISABLED", applied = false, request, fresh = 0;
  let hasReplacementFence = true;
  const original = { ...fixedControlParameters, FoundationBucket: settings.bucket, ReleaseId: prior.plan.releaseId,
    LaunchNonce: prior.plan.launchNonce, LaunchBy: "2026-12-17T00:15:00Z", ExpiryCodeSha256: "f".repeat(64), ExpiryCodeVersion: "old" };
  const aws = async (service, op, args) => {
    if (op === "describe-stacks" && args.includes(controlStackArn)) return { Stacks: [{
      StackId: controlStackArn, StackStatus: applied ? "UPDATE_COMPLETE" : "CREATE_COMPLETE",
      Parameters: applied ? request.Parameters : Object.entries(original).map(([ParameterKey, ParameterValue]) => ({ParameterKey, ParameterValue}))
    }] };
    if (op === "get-template") return { TemplateBody: templateBody };
    if (op === "get-stack-policy" && args.includes(controlStackArn)) {
      return hasReplacementFence ? { StackPolicyBody: JSON.stringify(privateControlStackPolicy()) } : {};
    }
    if (op === "list-stack-resources" && args.includes(controlStackArn)) return { StackResourceSummaries: controlResources };
    if (op === "describe-rule") return { Arn: `arn:aws:events:us-east-1:${account}:rule/${rule}`, State: state, ScheduleExpression: "rate(5 minutes)" };
    if (op === "list-targets-by-rule") return { Targets: [{ Arn: functionArn }] };
    if (op === "get-function-configuration") {
      const v = Object.fromEntries(request.Parameters.map(p => [p.ParameterKey, p.ParameterValue]));
      return { FunctionArn: functionArn, Role: `arn:aws:iam::${account}:role/lash-her-ephemeral-private-cleanup`,
        State: "Active", LastUpdateStatus: "Successful", Runtime: "nodejs24.x",
        CodeSha256: Buffer.from(v.ExpiryCodeSha256, "hex").toString("base64"),
        Environment: { Variables: { OWNED_ACCOUNT: account, OWNED_BUCKET: settings.bucket, OWNED_RELEASE_ID: v.ReleaseId,
          OWNED_LAUNCH_NONCE: v.LaunchNonce, OWNED_LAUNCH_BY: v.LaunchBy } } };
    }
    return f.aws(service, op, args);
  };
  let claimed;
  const controller = {
    launchStore: {
      create: async (key, value) => {
        assert.equal(key, "launch-intent/p1-4113-1.json");
        if (claimed) return false;
        claimed = value;
        return true;
      },
      read: async () => claimed,
    },
    storeExpiry: async (key, packet) => ({ key, version: "new", codeSha256: packet.codeSha256 }),
    prepare: async value => {
      request = value;
      return prefix + ":changeSet/" + request.ChangeSetName + "/00000000-aaaa-bbbb-cccc-000000000000";
    },
    describe: async ChangeSetId => {
      const response = { ChangeSetId, ChangeSetName: request.ChangeSetName, StackId: controlStackArn,
        Status: "CREATE_COMPLETE", ExecutionStatus: "AVAILABLE", Parameters: request.Parameters,
        Changes: ["PrivateProvisionRole","PrivateCleanupRole","StackServiceRole","OwnedHostRole","ExpiryFunction"].map(
          LogicalResourceId => ({ Type: "Resource", ResourceChange: { LogicalResourceId, Action: "Modify", Scope: ["Properties"],
            ResourceType: templateBody.Resources[LogicalResourceId].Type, PhysicalResourceId:physical[LogicalResourceId], Replacement: "False",
            Details:[{Target:{Attribute:"Properties",RequiresRecreation:"Never"}}] } })) };
      const propertyPreview = structuredClone(response);
      for (const {ResourceChange} of propertyPreview.Changes) {
        ResourceChange.BeforeContext = '{"Properties":{"owned":"before"}}';
        ResourceChange.AfterContext = '{"Properties":{"owned":"after"}}';
      }
      return { templateBody,response,propertyPreview };
    },
    apply: async () => { assert.equal(fresh, 2); applied = true; },
    enableRule: async name => { assert.equal(name, rule); assert.ok(applied); state = "ENABLED"; },
  };
  const run = () => bindPrivateControl({ aws, settings: config, controller, directory: f.directory, fresh: async () => { fresh++; },
    custody: {tuple:"sha256:"+"b".repeat(64),sealedDigest:"sha256:"+"c".repeat(64)}, candidateSha256:"sha256:"+"a".repeat(64),
    candidate: { releaseId: "p1-4113-1", qualificationWorkflow: {runId: "4113"} },
    qualification: { runId: "4113", attempt: "1", completedAt: new Date().toISOString() }, packet: {codeSha256: "a".repeat(64)} });
  state = "ENABLED";
  await assert.rejects(run());
  assert.equal(request, undefined);
  state = "DISABLED";
  hasReplacementFence = false;
  await assert.rejects(run(), /Private control replacement fence required/u);
  assert.equal(claimed, undefined);
  assert.equal(request, undefined);
  assert.equal(applied, false);
  assert.equal(state, "DISABLED");
  hasReplacementFence = true;
  assert.match((await run()).approvedNonce, /^[a-f0-9]{32}$/u);
  assert.equal(fresh, 3);
  assert.equal(state, "ENABLED");
  state = "DISABLED";
  applied = false;
  await assert.rejects(run(), /Launch already claimed/u);
  assert.equal(applied, false);
  assert.deepEqual(f.deleteRequests, []);
});

test("expiry adapter identifiers survive lost responses without conflating attempts", async t => {
  for (const privateMode of [true, false]) {
    const release = makeLaunch("4201", "us-east-1");
    const f = fixture(t, privateMode ? release.plan : undefined, "us-east-1");
    f.add(release);
    if (privateMode) {
      f.state.inventory = Object.entries(privateEc2ResourceTypes).map(([LogicalResourceId, ResourceType]) => ({
        LogicalResourceId, ResourceType, PhysicalResourceId: LogicalResourceId === "Host" ? instanceId :
          LogicalResourceId === "HostInterface" ? "eni-11111111111111111" : "owned",
      }));
    }
    f.state.loseResponse = true;
    assert.equal((await f.sweep(expired))[0].state, "refused");
    assert.equal(f.tokens.length, 1);
    f.state.loseResponse = false;
    assert.equal((await f.sweep(new Date(expired.getTime() + 300_000)))[0].state, "delete-requested");
    const [first, second] = f.records;
    assert.match(first.binding, /^[a-f0-9]{64}$/u);
    assert.equal(first.binding, second.binding);
    assert.equal(f.tokens[0], f.tokens[1]);
    assert.equal(f.tokens[0], privateMode ? `private-expiry-${release.plan.releaseId}-${release.plan.launchNonce}` :
      `expiry-${first.binding}`);
    assert.equal(new Set(f.records.flatMap(x => [x.sessionId, x.checkRequestId, x.operationRequestId])).size, 6);
    if (privateMode) t.diagnostic("adapter-identifiers " + JSON.stringify(second));
  }
});

test("expiry refuses malformed stack IDs and role sessions before deletion", async t => {
  for (const nonce of ["", "0".repeat(32), ["a".repeat(32)]]) {
    assert.throws(() => stackName("p1-4202-1", nonce), /launch identity/u);
  }
  for (const suffix of ["-".repeat(36), "00000000-0000-0000-0000-000000000000", "a".repeat(36)]) {
    const f = fixture(t), release = makeLaunch("4202");
    release.stack.StackId = release.id = release.id.replace(/[^/]+$/u, suffix);
    f.add(release);
    await f.sweep(expired);
    assert.deepEqual(f.records, []);
    assert.deepEqual(f.tokens, []);
  }
  for (const session of ["", " ", "nested/session", "x".repeat(65)]) {
    const caller = async () => ({ Account: account,
      Arn: `arn:aws:sts::${account}:assumed-role/lash-her-ephemeral-private-cleanup/${session}` });
    await assert.rejects(verifyAwsAccount(caller, settings, "cleanup", true), /dedicated role/u);
  }
  const calls = [];
  const cli = awsClient(settings, async (_file, _args, options) => {
    calls.push(options.env.AWS_MAX_ATTEMPTS);
    throw new Error("transport failure");
  }, {});
  await assert.rejects(cli("cloudformation", "delete-stack"), /command failed/u);
  assert.deepEqual(calls, ["1"]);
});

test("private Lambda only forwards the exact launch ARN and deletion token to the SDK", async () => {
  const { privateExpiryAws } = await import("../../scripts/release-qualification/private-ec2-expiry.mjs");
  const { id, plan } = makeLaunch("4203", "us-east-1");
  const requests = [];
  class DeleteStackCommand {
    constructor(input) { this.input = input; }
  }
  const client = privateExpiryAws({
    commands: { DeleteStackCommand }, settings: { ...settings, region: "us-east-1" }, scope: plan,
    cloudFormation: async command => { requests.push(command.input); throw new Error("response lost"); },
  });
  const token = `private-expiry-${plan.releaseId}-${plan.launchNonce}`;
  const send = (arn, value) => client("cloudformation", "delete-stack",
    ["--stack-name", arn, "--client-request-token", value]);
  for (const bad of ["", " ", undefined, token + "-1"]) await assert.rejects(send(id, bad));
  await assert.rejects(send(makeLaunch("4204", "us-east-1").id, token));
  assert.deepEqual(requests, []);
  await assert.rejects(send(id, token), /observation refused/u);
  assert.deepEqual(requests, [{ StackName: id, ClientRequestToken: token }]);
});
