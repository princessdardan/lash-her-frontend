import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cleanExpiredStacks, templateHash } from "./ephemeral-staging/cloud.mjs";
import { creationPlan, resourceTypes, stackName, stackTags } from "./ephemeral-staging/policy.mjs";
import { privateEc2ResourceTypes } from "./ephemeral-staging/ec2-toolchain.mjs";

const region = "ca-central-1", account = "123456789012";
const settings = { region, account, bucket: "lash-her-ephemeral-stage-test" };
const template = JSON.parse(readFileSync(new URL("./ephemeral-staging/stack.cfn.json", import.meta.url), "utf8"));
const time = new Date("2026-12-17T00:00:00.000Z"), expired = new Date("2026-12-17T02:01:00.000Z");
const instanceId = "i-0123456789abcdef0";
const resources = Object.entries(resourceTypes).map(([LogicalResourceId, ResourceType]) => ({
  LogicalResourceId, ResourceType, PhysicalResourceId: LogicalResourceId === "Host" ? instanceId : `resource-${LogicalResourceId}`,
}));
const etag = `"${"e".repeat(32)}"`;
const makeLaunch = runId => {
  const plan = creationPlan({ runId, attempt: "1" }, "a".repeat(64), templateHash(template), time);
  const name = stackName(plan.releaseId, plan.launchNonce);
  const id = `arn:aws:cloudformation:${region}:${account}:stack/${name}/00000000-aaaa-bbbb-cccc-000000000000`;
  const stack = { StackName: name, StackId: id, StackStatus: "CREATE_COMPLETE", EnableTerminationProtection: false,
    CreationTime: time.toISOString(), RoleARN: `arn:aws:iam::${account}:role/lash-her-ephemeral-stack`,
    Tags: Object.entries(stackTags(plan)).map(([Key, Value]) => ({ Key, Value })),
    Outputs: [{ OutputKey: "InstanceId", OutputValue: instanceId }] };
  return { plan, id, stack, events: [{ StackId: id, PhysicalResourceId: id, LogicalResourceId: name,
    ClientRequestToken: `launch-${plan.launchNonce}`, ResourceType: "AWS::CloudFormation::Stack", ResourceStatus: "CREATE_IN_PROGRESS" }] };
};
const key = (type, value) => `${type}/${value.plan.releaseId}/${value.plan.launchNonce}.json`;

function fixture(t, privateScope) {
  const directory = mkdtempSync(join(tmpdir(), "ephemeral-expiry-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const objects = new Map(), stacks = new Map(), deleteRequests = [], objectReads = [];
  const queue = privateScope ? `expiry/${privateScope.releaseId}/${privateScope.launchNonce}/pending.json` : "expiry/pending.json";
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
      case "delete-stack": deleteRequests.push(arg("--stack-name")); return {};
      default: assert.fail(command);
    }
  };
  return { add, aws, state, deleteRequests, stacks, objects, objectReads, put, sweep: now => cleanExpiredStacks({ aws, settings, directory, now, privateScope }) };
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
