import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {privateEc2Provider} from "./private-ec2-provider.mjs";
import {planPrivateControlUpdate, checkPrivateControlUpdate} from "./private-ec2-control.mjs";

const template = JSON.parse(readFileSync(new URL("../../infra/ephemeral-staging/private-ec2-activation.cfn.json",import.meta.url)));
const account = "123456789012", releaseId = "p1-12345-1", region = "us-east-1", nonce = "a".repeat(32);
const prefix = `arn:aws:cloudformation:${region}:${account}`;
const arn = prefix + ":stack/lash-her-ephemeral-control/00000000-aaaa-bbbb-cccc-000000000000";
const id = prefix + ":changeSet/scope-" + nonce + "/00000000-aaaa-bbbb-cccc-000000000000";
const rule = "lash-her-ephemeral-private-expiry";
const ami = "ami-0123456789abcdef0";
const pins = {HostAmi:ami, ProvisionPrincipal:`arn:aws:iam::${account}:role/controller`, CleanupPrincipal:`arn:aws:iam::${account}:role/cleanup`};
const settings = {account,region,ami,bucket:"lash-her-ephemeral-stage-fixture",controlStackArn:arn,
  fixedControlParameters:pins,privateSsmDocumentHash:"f".repeat(64)};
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
  const state = {calls:[], role:"controller", stackId:arn, hash:Buffer.from(codeSha256,"hex").toString("base64")};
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
      assert.ok(args.includes("--use-previous-template") && !args.includes("--role-arn"));
      parameters = JSON.parse(arg("--parameters"));
      return json({StackId:state.stackId,Id:id});
    }
    if (op==="describe-change-set") {
      assert.equal(arg("--change-set-name"),id);
      assert.ok(args.includes("--no-paginate"));
      if (!described++) return json({Status:"CREATE_PENDING"});
      return json({ChangeSetId:id,ChangeSetName:"scope-"+nonce,StackId:arn,Status:"CREATE_COMPLETE",
        ExecutionStatus:"AVAILABLE",Parameters:parameters,Changes:["PrivateProvisionRole","PrivateCleanupRole",
          "OwnedHostRole","StackServiceRole","ExpiryFunction"].map(LogicalResourceId=>({Type:"Resource",ResourceChange:{
            LogicalResourceId,ResourceType:template.Resources[LogicalResourceId].Type,Action:"Modify",Replacement:"False",Scope:["Properties"]}}))});
    }
    if (op==="get-template") {
      assert.equal(arg("--change-set-name"),id);
      return json({TemplateBody:template});
    }
    if (op==="execute-change-set") {
      assert.equal(arg("--change-set-name"),id);
      return json({});
    }
    if (op==="describe-stacks") return json({Stacks:[{StackId:arn,Parameters:parameters,StackStatus:updated++?"UPDATE_COMPLETE":"UPDATE_IN_PROGRESS"}]});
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
    scope:{releaseId,launchNonce:nonce,launchBy:new Date(Date.now()+600_000).toISOString().split(".")[0]+"Z"},packet:uploaded});
  assert.equal(await controller.prepare(request),id);
  await assert.rejects(controller.apply(id));
  const result = await controller.describe(id);
  await controller.apply(checkPrivateControlUpdate({...result,request,changeSetId:id}));
  await assert.rejects(controller.enableRule("other"));
  await assert.rejects(aws("sts","get-caller-identity"));
  await controller.enableRule(rule);
  assert.match((await aws("sts","get-caller-identity")).Arn,/private-provision\//u);
  assert.equal(state.calls.filter(op=>op==="assume-role").length,1);
  assert.equal(state.calls.filter(op=>op==="execute-change-set").length,1);
  assert.ok(!state.calls.some(op=>op.startsWith("delete-")));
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
