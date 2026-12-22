import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {privateEc2Provider} from "./private-ec2-provider.mjs";
import {planPrivateControlUpdate, checkPrivateControlUpdate, privateControlTemplate, privateControlTemplatePin} from "./private-ec2-control.mjs";

const template = JSON.parse(readFileSync(new URL("../../infra/ephemeral-staging/private-ec2-activation.cfn.json",import.meta.url)));
const account = "123456789012", releaseId = "p1-12345-1", region = "us-east-1", nonce = "a".repeat(32);
const prefix = `arn:aws:cloudformation:${region}:${account}`;
const arn = prefix + ":stack/lash-her-ephemeral-control/00000000-aaaa-bbbb-cccc-000000000000";
const id = prefix + ":changeSet/scope-" + nonce + "/00000000-aaaa-bbbb-cccc-000000000000";
const rule = "lash-her-ephemeral-private-expiry";
const summary = {StackId:arn,ChangeSetId:id,ChangeSetName:"scope-"+nonce,Status:"CREATE_COMPLETE",ExecutionStatus:"AVAILABLE"};
const mutable = ["PrivateProvisionRole", "PrivateCleanupRole", "OwnedHostRole", "StackServiceRole", "ExpiryFunction"];
const physical = Object.fromEntries(mutable.map(name => [name, `physical-${name}`]));
const ami = "ami-0123456789abcdef0";
const pins = {HostAmi:ami, ProvisionPrincipal:`arn:aws:iam::${account}:role/controller`, CleanupPrincipal:`arn:aws:iam::${account}:role/cleanup`};
const settings = {account,region,ami,bucket:"lash-her-ephemeral-stage-fixture",controlStackArn:arn,
  fixedControlParameters:pins,controlTemplateVersion:"s3-version+id/1=",privateSsmDocumentHash:"f".repeat(64)};
const fakeEnv = () => ({AWS_ACCESS_KEY_ID:"fixture",AWS_SECRET_ACCESS_KEY:"test-only",AWS_SESSION_TOKEN:"temporary",GH_TOKEN:"excluded"});

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(),"aws-controller-"));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const file = join(directory,"fixture.zip");
  const body = Buffer.from("reviewed packet");
  writeFileSync(file,body);
  const codeSha256 = createHash("sha256").update(body).digest("hex");
  const packet = {packet:file,size:body.length,codeSha256};
  const key = `bootstrap/${releaseId}/${nonce}/expiry-${codeSha256}.zip`;
  const state = {calls:[], role:"controller", stackId:arn, hash:Buffer.from(codeSha256,"hex").toString("base64"),
    propertyReads:0, propertyId:id, inventory:{Summaries:[summary]}};
  let described = 0, updated = 0, enabled = 0, parameters;
  const execute = async (bin, argv, {env}) => {
    assert.equal(bin,"aws");
    assert.equal(env.GH_TOKEN,undefined);
    assert.equal(env.AWS_SHARED_CREDENTIALS_FILE,"/dev/null");
    const [service, op, ...args] = argv.slice(5);
    state.calls.push(op);
    const arg = name => args[args.indexOf(name)+1];
    const json = value => ({stdout:JSON.stringify(value)});
    if (service==="cloudformation") assert.equal(arg("--stack-name"),arn);
    if (op==="get-caller-identity") {
      const role = env.AWS_ACCESS_KEY_ID==="delegated" ? "lash-her-ephemeral-private-provision" : state.role;
      return json({Account:account,Arn:`arn:aws:sts::${account}:assumed-role/${role}/session`});
    }
    if (op==="put-object") {
      assert.equal(arg("--if-none-match"),"*");
      assert.equal(arg("--expected-bucket-owner"),account);
      assert.equal(arg("--key"),key);
      return json({VersionId:"fresh-version",ServerSideEncryption:"AES256",ChecksumSHA256:state.hash});
    }
    if (op==="create-change-set") {
      assert.equal(arg("--change-set-type"),"UPDATE");
      assert.equal(arg("--template-url"), privateControlTemplatePin(settings).url);
      assert.ok(!["--use-previous-template", "--template-body", "--role-arn"].some(flag => args.includes(flag)));
      parameters = JSON.parse(arg("--parameters"));
      return json({StackId:state.stackId,Id:id});
    }
    if (op==="describe-change-set") {
      assert.equal(arg("--change-set-name"),id);
      assert.ok(args.includes("--no-paginate"));
      const propertyView = args.includes("--include-property-values");
      if (state.deniedRead === (propertyView ? "properties" : "structural")) {
        throw Object.assign(new Error("Denied read"), {stderr:"AccessDenied"});
      }
      if (!described++) return json({Status:"CREATE_PENDING"});
      if (propertyView) state.propertyReads++;
      return json({ChangeSetId:propertyView ? state.propertyId : id,ChangeSetName:"scope-"+nonce,StackId:arn,Status:"CREATE_COMPLETE",
        ExecutionStatus:"AVAILABLE",Parameters:parameters,Changes:mutable.map(LogicalResourceId=>({Type:"Resource",ResourceChange:{
          LogicalResourceId,ResourceType:template.Resources[LogicalResourceId].Type,PhysicalResourceId:physical[LogicalResourceId],
          Action:"Modify",Replacement:"False",Scope:["Properties"],
          ...(propertyView && {BeforeContext:'{"Properties":{"owned":"before"}}',AfterContext:'{"Properties":{"owned":"after"}}'}),
          Details:[{Target:{Attribute:"Properties",RequiresRecreation:"Never"}}]}}))});
    }
    if (op==="get-template") {
      assert.equal(arg("--change-set-name"),id);
      return json({TemplateBody:privateControlTemplate(settings)});
    }
    if (op==="list-change-sets") {
      assert.deepEqual(args, ["--stack-name", arn, "--no-paginate"]);
      if (state.inventoryError) throw state.inventoryError;
      return json(state.inventory);
    }
    if (op==="execute-change-set") {
      assert.equal(arg("--change-set-name"),id);
      assert.equal(arg("--client-request-token"),"bind-"+nonce);
      if (state.executionError) throw state.executionError;
      return json({});
    }
    if (op==="describe-stacks") return json({Stacks:[{StackId:arn,Parameters:parameters,
      StackStatus:updated++?(state.updateTerminalStatus ?? "UPDATE_COMPLETE"):"UPDATE_IN_PROGRESS"}]});
    if (op==="enable-rule") {assert.equal(arg("--name"),rule);return json({});}
    if (op==="describe-rule") return json({Arn:`arn:aws:events:${region}:${account}:rule/${rule}`,State:enabled++?"ENABLED":"DISABLED"});
    if (op==="assume-role") {
      assert.equal(arg("--role-arn"),`arn:aws:iam::${account}:role/lash-her-ephemeral-private-provision`);
      return json({Credentials:{AccessKeyId:"delegated",SecretAccessKey:"test-only",SessionToken:"short"}});
    }
    throw new Error("unexpected operation");
  };
  const open = async (env = fakeEnv()) => privateEc2Provider({settings,directory,releaseId,env,execute,pause:async()=>{}});
  return {open,packet,key,state};
}

test("provider performs a bounded no-replacement update and assumes the provision role only after rule readback",async t=>{
  const {open,packet,key,state} = fixture(t);
  const env = fakeEnv();
  const {aws,control:{controller}} = await open(env);
  assert.deepEqual(Object.keys(env),["GH_TOKEN"]);
  await assert.rejects(aws("sts","get-caller-identity"),/before automatic expiry/u);
  const uploaded = await controller.storeExpiry(key,packet);
  const request = planPrivateControlUpdate({observed:{id:arn,prior:{...pins,FoundationBucket:settings.bucket}},
    scope:{releaseId,launchNonce:nonce,launchBy:new Date(Date.now()+600_000).toISOString().split(".")[0]+"Z"},packet:uploaded,settings});
  for (const change of [{TemplateURL:request.TemplateURL.replace("versionId=", "unversioned=")},
    {UsePreviousTemplate:true}, {TemplateBody:"{}"}]) await assert.rejects(controller.prepare({...request,...change}));
  const foreignAmi = request.Parameters.map(parameter => parameter.ParameterKey === "HostAmi"
    ? {...parameter, ParameterValue:"ami-11111111111111111"} : parameter);
  await assert.rejects(controller.prepare({...request, Parameters:foreignAmi}));
  assert.ok(!state.calls.includes("create-change-set"));
  assert.equal(await controller.prepare(request),id);
  await assert.rejects(controller.apply(id));
  state.propertyId = id.replace(/0$/u, "1");
  await assert.rejects(controller.describe(id));
  await assert.rejects(controller.apply(id));
  state.propertyId = id;
  const result = await controller.describe(id);
  await controller.apply(checkPrivateControlUpdate({...result,request,changeSetId:id,settings,physical}));
  await assert.rejects(controller.enableRule("other"));
  await assert.rejects(aws("sts","get-caller-identity"));
  await controller.enableRule(rule);
  assert.match((await aws("sts","get-caller-identity")).Arn,/private-provision\//u);
  assert.equal(state.calls.filter(op=>op==="assume-role").length,1);
  assert.equal(state.calls.filter(op=>op==="execute-change-set").length,1);
  const list = state.calls.indexOf("list-change-sets");
  assert.ok(list > state.calls.lastIndexOf("get-template"));
  assert.equal(state.calls[list + 1],"execute-change-set");
  assert.equal(state.propertyReads,2);
  assert.ok(!state.calls.some(op=>op.startsWith("delete-")));
});

async function preparePreview(controller, key, packet) {
  const uploaded = await controller.storeExpiry(key,packet);
  const observed = {id:arn,prior:{...pins,FoundationBucket:settings.bucket}};
  const scope = {releaseId,launchNonce:nonce,launchBy:new Date(Date.now()+600_000).toISOString().split(".")[0]+"Z"};
  const request = planPrivateControlUpdate({observed,scope,packet:uploaded,settings});
  assert.equal(await controller.prepare(request),id);
  return request;
}

test("a denied describe stops without another identifier, execution or delegation", async t=>{
  for (const [view,readCount] of [["structural",1],["properties",3]]) {
    await t.test(view,async t=>{
      const {open,packet,key,state} = fixture(t);
      const {aws,control:{controller}} = await open();
      await preparePreview(controller,key,packet);
      state.deniedRead = view;
      await assert.rejects(controller.describe(id),/cloudformation describe-change-set/u);
      await assert.rejects(controller.apply(id));
      await assert.rejects(controller.enableRule(rule));
      await assert.rejects(aws("sts","get-caller-identity"));
      assert.equal(state.calls.filter(op=>op==="describe-change-set").length,readCount);
      assert.ok(!state.calls.some(op=>["get-template","list-change-sets","execute-change-set","enable-rule","assume-role"].includes(op)));
    });
  }
});

test("execution requires a complete inventory containing only the verified change set", async t=>{
  for (const [label,inventory] of Object.entries({
    missing:{Summaries:[]},
    sibling:{Summaries:[summary,{...summary,ChangeSetId:id.replace(/0$/u,"1")}]},
    morePages:{Summaries:[summary],NextToken:"more"},
    foreign:{Summaries:[{...summary,StackId:arn.replace(/0$/u,"1")}]},
    substituted:{Summaries:[{...summary,ChangeSetId:id.replace(/0$/u,"1")}]},
    wrongNonce:{Summaries:[{...summary,ChangeSetName:"scope-"+"b".repeat(32)}]},
    stale:{Summaries:[{...summary,ExecutionStatus:"OBSOLETE"}]},
    unavailable:{Summaries:[{...summary,Status:"FAILED",ExecutionStatus:"UNAVAILABLE"}]},
    denied:{},
  })) {
    await t.test(label,async t=>{
      const {open,packet,key,state} = fixture(t);
      const {controller} = (await open()).control;
      const request = await preparePreview(controller,key,packet);
      const previews = await controller.describe(id);
      const verified = checkPrivateControlUpdate({...previews,request,changeSetId:id,settings,physical});
      state.inventory = inventory;
      if (label==="denied") state.inventoryError = Object.assign(new Error("Denied inventory"),{stderr:"AccessDenied"});
      await assert.rejects(controller.apply(verified),/exactly one control change set|sole control change set|cloudformation list-change-sets/u);
      await assert.rejects(controller.enableRule(rule));
      assert.equal(state.calls.at(-1),"list-change-sets");
    });
  }
});

test("denied or ambiguous execution cannot be sent again or arm expiry", async t=>{
  for (const stderr of ["AccessDenied","connection timed out after request"]) {
    await t.test(stderr,async t=>{
      const {open,packet,key,state} = fixture(t);
      const {aws,control:{controller}} = await open();
      const request = await preparePreview(controller,key,packet);
      const previews = await controller.describe(id);
      const verified = checkPrivateControlUpdate({...previews,request,changeSetId:id,settings,physical});
      state.executionError = Object.assign(new Error("Execution failed"),{stderr});
      await assert.rejects(controller.apply(verified),/cloudformation execute-change-set/u);
      await assert.rejects(controller.apply(verified));
      await assert.rejects(controller.describe(verified));
      await assert.rejects(controller.enableRule(rule));
      await assert.rejects(aws("sts","get-caller-identity"));
      assert.deepEqual(state.calls.slice(-2),["list-change-sets","execute-change-set"]);
    });
  }
});

test("an accepted execution that rolls back cannot arm expiry, delegate or execute again",async t=>{
  const {open,packet,key,state} = fixture(t);
  const {aws,control:{controller}} = await open();
  const request = await preparePreview(controller,key,packet);
  const views = await controller.describe(id);
  const verified = checkPrivateControlUpdate({...views,request,changeSetId:id,settings,physical});
  state.updateTerminalStatus = "UPDATE_ROLLBACK_COMPLETE";
  await assert.rejects(controller.apply(verified), /Unexpected control transition/u);
  await assert.rejects(controller.apply(verified));
  await assert.rejects(controller.enableRule(rule));
  await assert.rejects(aws("sts","get-caller-identity"));
  assert.deepEqual(state.calls.slice(-4),["list-change-sets","execute-change-set","describe-stacks","describe-stacks"]);
});

test("missing, foreign, modified and ambiguous inputs cannot produce a control update",async t=>{
  const {open,packet,key,state} = fixture(t);
  await assert.rejects(open({}),/Temporary AWS/u);
  state.role = "unrelated";
  await assert.rejects(open(),/Unexpected control/u);
  state.role = "controller";
  const {controller} = (await open()).control;
  await assert.rejects(controller.storeExpiry(key.replace(nonce,"c".repeat(32))+"-other",packet));
  await assert.rejects(controller.storeExpiry(key,{...packet,codeSha256:"d".repeat(64)}));
  state.hash = "different";
  await assert.rejects(controller.storeExpiry(key,packet));
  await assert.rejects(controller.prepare({StackName:arn}));
  await assert.rejects(controller.enableRule(rule));
  assert.deepEqual(state.calls,["get-caller-identity","get-caller-identity","put-object"]);
});

test("the template pin rejects an unknown version, bucket or region before AWS", () => {
  const {key,version,url} = privateControlTemplatePin(settings);
  const parsed = new URL(url);
  assert.match(key, /^control-templates\/private-ec2-[a-f0-9]{64}\.json$/u);
  assert.equal(parsed.searchParams.get("versionId"), version);
  assert.equal(parsed.hostname, settings.bucket + ".s3.us-east-1.amazonaws.com");
  for (const invalid of [{controlTemplateVersion:undefined}, {controlTemplateVersion:"null"},
    {controlTemplateVersion:"x&versionId=other"}, {bucket:"foreign"}, {region:"us-west-2"}]) {
    assert.throws(() => privateControlTemplatePin({...settings,...invalid}));
  }
});

test("the immutable template constrains every fixed parameter without changing any resource", () => {
  const rendered = privateControlTemplate(settings);
  assert.deepEqual(rendered.Parameters.HostAmi, {Type:"String", AllowedPattern:"ami-[a-f0-9]{17}"});
  const { Rules, ...unchanged } = rendered;
  assert.deepEqual(unchanged, template);
  assert.deepEqual(Object.fromEntries(Rules.PreserveControlParameters.Assertions.map(({Assert}) => {
    const [{Ref}, value] = Assert["Fn::Equals"];
    return [Ref,value];
  })), { ...settings.fixedControlParameters, FoundationBucket: settings.bucket });
  const other = {...settings, fixedControlParameters:{...settings.fixedControlParameters, HostAmi:"ami-11111111111111111"}};
  assert.notEqual(privateControlTemplatePin(settings).key, privateControlTemplatePin(other).key);
  assert.throws(() => privateControlTemplate({...settings,fixedControlParameters:{...settings.fixedControlParameters, Unexpected:"no"}}));
});
