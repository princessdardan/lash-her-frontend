import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { describeStack, templateHash, verifyPrivateExpiryConfiguration, verifyRetiredPrivateLaunch } from "../../ops/platform/ephemeral-staging/cloud.mjs";
import { MAX_CANDIDATE_AGE, RELEASE_LIFETIME } from "../../ops/platform/ephemeral-staging/policy.mjs";

const template = JSON.parse(readFileSync(new URL("../../infra/ephemeral-staging/private-ec2-activation.cfn.json", import.meta.url)));
const mutable = ["PrivateProvisionRole", "PrivateCleanupRole", "StackServiceRole", "OwnedHostRole", "ExpiryFunction"];
const rule = "lash-her-ephemeral-private-expiry";
const indirect = {
  ExpiryRule: { property: "Targets", recreation: "Never", dependency: "ExpiryFunction.Arn", replacement: "False" },
  ExpiryInvocation: { property: "SourceArn", recreation: "Always", dependency: "ExpiryRule.Arn", replacement: "Conditional" },
};

export function privateControlStackPolicy() {
  return { Statement: [
    { Effect: "Deny", Principal: "*", Action: ["Update:Replace", "Update:Delete"], Resource: "*" },
    { Effect: "Allow", Principal: "*", Action: "Update:Modify",
      Resource: [...mutable, ...Object.keys(indirect)].sort().map(name => `LogicalResourceId/${name}`) },
  ] };
}

export async function readPrivateControlFence(aws, settings) {
  const id = settings.controlStackArn;
  const args = ["--stack-name", id];
  const [policy, inventory] = await Promise.all([
    aws("cloudformation", "get-stack-policy", args),
    aws("cloudformation", "list-stack-resources", [...args, "--no-paginate"]),
  ]);
  assert.equal(typeof policy.StackPolicyBody, "string", "Private control replacement fence required");
  assert.deepEqual(JSON.parse(policy.StackPolicyBody), privateControlStackPolicy());
  assert.ok(!inventory.NextToken && Array.isArray(inventory.StackResourceSummaries));
  const rows = inventory.StackResourceSummaries;
  const physical = Object.fromEntries(rows.map(row => {
    assert.ok(template.Resources[row.LogicalResourceId]?.Type === row.ResourceType &&
      typeof row.PhysicalResourceId === "string" && row.PhysicalResourceId.length > 0 &&
      ["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(row.ResourceStatus));
    return [row.LogicalResourceId, row.PhysicalResourceId];
  }));
  assert.equal(Object.keys(physical).length, rows.length);
  assert.deepEqual(Object.keys(physical).sort(), Object.keys(template.Resources).sort());
  assert.equal(physical.ExpiryFunction, rule);
  assert.equal(physical.ExpiryRule, rule);
  return physical;
}

const values = parameters => {
  const result = Object.fromEntries(parameters.map(p => [p.ParameterKey, p.ParameterValue]));
  assert.equal(parameters.length, Object.keys(result).length);
  assert.deepEqual(Object.keys(result).sort(), Object.keys(template.Parameters).sort());
  for (const [key, value] of Object.entries(result)) {
    assert.equal(typeof value, "string");
    const pattern = template.Parameters[key].AllowedPattern;
    if (pattern) assert.match(value, new RegExp(`^(?:${pattern})$`, "u"));
  }
  return result;
};

// The IAM template pin alone would still allow overrides of fixed stack
// parameters. Enforce those at CloudFormation evaluation, before resource writes.
export function privateControlTemplate(settings) {
  const fixed = { ...settings?.fixedControlParameters, FoundationBucket: settings?.bucket };
  assert.deepEqual(Object.keys(fixed).sort(), ["CleanupPrincipal", "FoundationBucket", "HostAmi", "ProvisionPrincipal"]);
  const keys = Object.keys(fixed).sort();
  for (const key of keys) {
    const pattern = key === "HostAmi" ? "ami-[a-f0-9]{17}" : template.Parameters[key].AllowedPattern;
    assert.ok(typeof fixed[key] === "string" && new RegExp(`^(?:${pattern})$`, "u").test(fixed[key]));
  }
  assert.equal(template.Rules, undefined);
  return { ...template, Rules: { PreserveControlParameters: { Assertions: keys.map(key => ({
    Assert: { "Fn::Equals": [{ Ref: key }, fixed[key]] }, AssertDescription: `Keep the reviewed ${key} unchanged.`,
  })) } } };
}

// The controller IAM policy authorizes exactly this versioned TemplateURL.
// An in-process UsePreviousTemplate check cannot constrain an IAM caller.
export function privateControlTemplatePin(settings) {
  assert.match(settings?.bucket ?? "", /^lash-her-ephemeral-stage-[a-z0-9-]{6,34}$/u);
  assert.equal(settings.region, "us-east-1");
  const version = settings.controlTemplateVersion;
  assert.match(version ?? "", /^[a-zA-Z0-9._+/=-]{1,1024}$/u);
  assert.notEqual(version, "null");
  const key = `control-templates/private-ec2-${templateHash(privateControlTemplate(settings))}.json`;
  const url = new URL(`https://${settings.bucket}.s3.${settings.region}.amazonaws.com/${key}`);
  url.searchParams.set("versionId", version);
  return { key, version, url: url.href };
}

export function nextPrivateScope({ releaseId, qualification, now = Date.now() }) {
  assert.equal(qualification.attempt, "1");
  assert.equal(releaseId, `p1-${qualification.runId}-1`);
  assert.match(releaseId, /^p1-[1-9][0-9]{0,19}-1$/u);
  const completed = Date.parse(qualification.completedAt);
  const deadline = Math.min(now + 15 * 60_000, completed + MAX_CANDIDATE_AGE - RELEASE_LIFETIME);
  assert.ok(completed <= now && deadline >= now + 5 * 60_000, "Insufficient staging preparation window");
  return { releaseId, launchNonce: randomBytes(16).toString("hex"), launchBy: new Date(deadline).toISOString().slice(0,19) + "Z" };
}

// A read-only preflight. Control writes are deliberately outside the provision
// and cleanup roles. Neither role can expand its own access by submitting a template.
export async function inspectPrivateControl({ aws, settings, directory, now = new Date() }) {
  const { controlStackArn: id, region, account, bucket, fixedControlParameters } = settings;
  assert.equal(region, "us-east-1");
  assert.match(account, /^[0-9]{12}$/u);
  assert.ok(id.startsWith(`arn:aws:cloudformation:${region}:${account}:stack/lash-her-ephemeral-`));
  assert.match(id, /:stack\/[A-Za-z0-9-]+\/[0-9a-f-]{36}$/u);
  const stack = await describeStack(aws, id);
  assert.equal(stack.StackId, id);
  assert.ok(["CREATE_COMPLETE","UPDATE_COMPLETE"].includes(stack.StackStatus));
  assert.equal(stack.RoleARN, undefined, "Unexpected private control service role");
  const prior = values(stack.Parameters);
  assert.deepEqual({ FoundationBucket: prior.FoundationBucket, HostAmi: prior.HostAmi,
    CleanupPrincipal: prior.CleanupPrincipal, ProvisionPrincipal: prior.ProvisionPrincipal },
    { ...fixedControlParameters, FoundationBucket: bucket });
  assert.ok(Date.parse(prior.LaunchBy) < now.getTime());
  const { TemplateBody: body } = await aws("cloudformation","get-template",["--stack-name",id,"--template-stage","Original"]);
  assert.equal(templateHash(typeof body === "string" ? JSON.parse(body) : body), templateHash(privateControlTemplate(settings)));
  const schedule = await aws("events","describe-rule",["--name",rule]);
  assert.equal(schedule.Arn, `arn:aws:events:${region}:${account}:rule/${rule}`);
  assert.equal(schedule.State, "DISABLED");
  const retired = await verifyRetiredPrivateLaunch({ aws, settings, directory, now,
    scope: { releaseId: prior.ReleaseId, launchNonce: prior.LaunchNonce } });
  return { id, prior, retired };
}

export function planPrivateControlUpdate({ observed, scope, packet, settings, now = Date.now() }) {
  const { prior, id } = observed;
  assert.notEqual(prior.ReleaseId, scope.releaseId);
  assert.notEqual(prior.LaunchNonce, scope.launchNonce);
  assert.match(scope.launchNonce, /^(?!0{32}$)[a-f0-9]{32}$/u);
  assert.ok(now < Date.parse(scope.launchBy) && Date.parse(scope.launchBy) <= now + 15 * 60_000);
  assert.match(packet.codeSha256, /^(?!0{64}$)[a-f0-9]{64}$/u);
  assert.notEqual(packet.version, "null");
  assert.notEqual(packet.version, prior.ExpiryCodeVersion);
  assert.equal(packet.key, `bootstrap/${scope.releaseId}/${scope.launchNonce}/expiry-${packet.codeSha256}.zip`);
  const parameters = { ...prior, ReleaseId: scope.releaseId, LaunchNonce: scope.launchNonce,
    LaunchBy: scope.launchBy, ExpiryCodeSha256: packet.codeSha256, ExpiryCodeVersion: packet.version };
  const Parameters = Object.entries(parameters).map(([ParameterKey,ParameterValue]) => ({ParameterKey,ParameterValue}));
  values(Parameters);
  return { StackName: id, ChangeSetName: "scope-" + scope.launchNonce, ChangeSetType: "UPDATE",
    TemplateURL: privateControlTemplatePin(settings).url, Capabilities: ["CAPABILITY_NAMED_IAM"], Parameters };
}

// Only approve the exact no-replacement delta for the existing control stack.
// Property-level CloudFormation output must resolve the two indirect ARN references
// to unchanged properties. The installed stack policy independently denies replacement.
export function checkPrivateControlUpdate({ request, changeSetId, response, propertyPreview, templateBody, settings, physical, now = Date.now() }) {
  assert.ok(changeSetId.startsWith(request.StackName.split(":stack/")[0] + ":changeSet/" + request.ChangeSetName + "/"));
  assert.ok(Date.parse(values(request.Parameters).LaunchBy) > now);
  assert.equal(templateHash(typeof templateBody === "string" ? JSON.parse(templateBody) : templateBody), templateHash(privateControlTemplate(settings)));
  for (const [kind, preview] of [["structural", response], ["property", propertyPreview]]) {
    assert.equal(preview.StackId, request.StackName);
    assert.equal(preview.ChangeSetId, changeSetId);
    assert.equal(preview.ChangeSetName, request.ChangeSetName);
    assert.equal(preview.Status, "CREATE_COMPLETE");
    assert.equal(preview.ExecutionStatus, "AVAILABLE");
    assert.ok(!preview.NextToken && !preview.IncludeNestedStacks && !preview.ParentChangeSetId && !preview.RootChangeSetId);
    assert.deepEqual(values(preview.Parameters), values(request.Parameters));
    const names = preview.Changes.map(row => row.ResourceChange.LogicalResourceId).sort();
    const propagated = kind === "structural" && names.length === mutable.length + Object.keys(indirect).length;
    assert.deepEqual(names, [...mutable, ...(propagated ? Object.keys(indirect) : [])].sort());
    for (const { Type, ResourceChange: change } of preview.Changes) {
      const name = change.LogicalResourceId;
      assert.equal(Type, "Resource");
      assert.equal(change.ResourceType, template.Resources[name].Type);
      assert.ok(Object.hasOwn(physical, name));
      assert.equal(change.PhysicalResourceId, physical[name]);
      assert.equal(change.Action, "Modify");
      assert.deepEqual(change.Scope, ["Properties"]);
      if (kind === "property") {
        for (const raw of [change.BeforeContext, change.AfterContext]) {
          assert.ok(typeof raw === "string" && raw.length <= 262_144);
          const properties = JSON.parse(raw)?.Properties;
          assert.ok(properties && Object.getPrototypeOf(properties) === Object.prototype && Object.keys(properties).length > 0);
        }
      } else {
        assert.equal(change.BeforeContext, undefined);
        assert.equal(change.AfterContext, undefined);
      }
      if (Object.hasOwn(indirect, name)) {
        const { property, recreation, dependency, replacement } = indirect[name];
        assert.equal(change.Replacement, replacement);
        assert.deepEqual(change.Details, [{
          Target: { Attribute: "Properties", Name: property, RequiresRecreation: recreation },
          Evaluation: "Dynamic", ChangeSource: "ResourceAttribute", CausingEntity: dependency,
        }]);
      } else {
        assert.equal(change.Replacement, "False");
        assert.ok(Array.isArray(change.Details) && change.Details.length > 0 &&
          change.Details.every(detail => detail.Target?.Attribute === "Properties" &&
            detail.Target.RequiresRecreation === "Never"));
      }
    }
  }
  return changeSetId;
}

// Build the control handoff in a serialized controller. The intake job has no
// credentials for these operations. Only the pinned release can proceed.
export async function bindPrivateControl({ aws, settings, directory, candidate, qualification, custody, candidateSha256, packet,
  fresh, controller, now = Date.now, checkpoint = () => {} }) {
  privateControlTemplatePin(settings);
  const inspect = () => inspectPrivateControl({ aws, settings, directory, now: new Date(now()) });
  const fence = () => readPrivateControlFence(aws, settings);
  checkpoint("verify-control-fence");
  const observed = await inspect();
  const physical = await fence();
  const scope = nextPrivateScope({ releaseId: candidate.releaseId, qualification, now: now() });
  assert.equal(candidate.qualificationWorkflow.runId, qualification.runId);
  const key = `bootstrap/${scope.releaseId}/${scope.launchNonce}/expiry-${packet.codeSha256}.zip`;
  assert.match(packet.codeSha256, /^(?!0{64}$)[a-f0-9]{64}$/u);
  assert.notEqual(scope.releaseId, observed.prior.ReleaseId);
  await fresh();
  const claim = { version: 1, ...scope, candidateSha256, tuple: custody.tuple, sealedDigest: custody.sealedDigest };
  const intentKey = `launch-intent/${scope.releaseId}.json`;
  // A lost acknowledgement or pre-existing intent requires reconciliation.
  // Never generate a second host for the same completed qualification.
  checkpoint("claim-staging-launch");
  assert.equal(await controller.launchStore.create(intentKey, structuredClone(claim)), true, "Launch already claimed");
  assert.deepEqual(await controller.launchStore.read(intentKey), claim);
  checkpoint("store-expiry-package");
  const uploaded = await controller.storeExpiry(key, packet);
  assert.equal(uploaded.codeSha256, packet.codeSha256);
  const request = planPrivateControlUpdate({ observed, scope, packet: uploaded, settings, now: now() });
  checkpoint("create-control-preview");
  const changeSetId = await controller.prepare(structuredClone(request));
  const verify = async () => {
    checkpoint("read-control-preview");
    const previews = await controller.describe(changeSetId);
    checkpoint("verify-control-preview");
    return checkPrivateControlUpdate({ ...previews, request, changeSetId, settings, physical, now: now() });
  };
  await verify();
  checkpoint("recheck-control-fence");
  assert.deepEqual(await inspect(), observed);
  await fresh();
  const verifiedId = await verify();
  checkpoint("recheck-control-fence");
  assert.deepEqual(await fence(), physical);
  checkpoint("apply-control-preview");
  await controller.apply(verifiedId);
  checkpoint("verify-control-update");
  assert.deepEqual(await fence(), physical);
  const stack = await describeStack(aws, observed.id);
  assert.equal(stack.StackId, observed.id);
  assert.equal(stack.StackStatus, "UPDATE_COMPLETE");
  assert.deepEqual(values(stack.Parameters), values(request.Parameters));
  const expiry = { codeSha256: packet.codeSha256, launchBy: scope.launchBy,
    qualificationExpiresAt: new Date(Date.parse(qualification.completedAt) + MAX_CANDIDATE_AGE).toISOString() };
  const config = { aws, settings, plan: { ...scope, expiresAt: new Date(now() + RELEASE_LIFETIME).toISOString() }, expiry };
  await verifyPrivateExpiryConfiguration(config, "DISABLED");
  checkpoint("arm-private-expiry");
  await controller.enableRule(rule);
  await verifyPrivateExpiryConfiguration(config, "ENABLED");
  await fresh();
  // launchPrivateEc2Staging independently invokes the exact Lambda in probe-only mode.
  return { approvedNonce: scope.launchNonce, approvedLaunchBy: scope.launchBy, expiryCodeSha256: packet.codeSha256 };
}
