import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configureEphemeralHost } from "../../ops/platform/ephemeral-staging/cloud.mjs";
import { privateEc2ResourceTypes, privateEc2Template, privateEc2ToolchainParameters } from "../../ops/platform/ephemeral-staging/ec2-toolchain.mjs";

const read = path => readFileSync(new URL(path,import.meta.url),"utf8");
const base = JSON.parse(read("../../ops/platform/ephemeral-staging/stack.cfn.json"));
const installer = read("../../infra/ephemeral-staging/private-ec2-toolchain.sh");
const privateBootstrap = JSON.parse(read("../../infra/ephemeral-staging/private-ec2-bootstrap.ssm.json"));
const settings={account:"123456789012",region:"us-east-1",bucket:"lash-her-ephemeral-stage-synthetic",
  ami:"ami-0ef46b6cf044a28ae",privateSsmDocumentHash:"e".repeat(64)};
const plan={releaseId:"p1-123-1",launchNonce:"b".repeat(32),candidateSha256:"c".repeat(64),
  expiresAt:new Date(Date.now()+3_600_000).toISOString()};
const toolchain={sha256:"d".repeat(64),versionId:"toolchain-version"};
const host={stackId:`arn:aws:cloudformation:${settings.region}:${settings.account}:stack/lash-her-ephemeral-${plan.releaseId}-${plan.launchNonce}/01234567-bbbb-cccc-dddd-0123456789ab`,
  instanceId:"i-0123456789abcdef0",gatewayIp:"203.0.113.12"};

const assertPrivateBootstrapContract = document => {
  assert.ok(document.parameters?.LaunchNonce, "private bootstrap must declare LaunchNonce");
  const commands = document.mainSteps?.[0]?.inputs?.runCommand;
  assert.ok(Array.isArray(commands), "private bootstrap must contain runCommand");
  const packetCommand = 'aws --region "$SSM_Region" s3api get-object --expected-bucket-owner "$SSM_Account" --bucket "$SSM_Bucket" --key "bootstrap/$SSM_ReleaseId/$SSM_LaunchNonce/$SSM_PacketSha256.tar" packet.tar >/dev/null';
  assert.equal(commands.filter(command => command === packetCommand).length, 1,
    "private bootstrap must fetch the exact release/nonce/digest packet key");
  const checksumIndex = commands.findIndex(command => command === 'echo "$SSM_PacketSha256  packet.tar" | sha256sum --check --status');
  const extractionIndex = commands.findIndex(command => command === "tar --extract --file packet.tar --no-same-owner");
  assert.ok(checksumIndex >= 0, "private bootstrap must validate the packet checksum");
  assert.ok(extractionIndex >= 0, "private bootstrap must extract the packet");
  assert.ok(checksumIndex < extractionIndex, "private bootstrap must validate checksum before extraction");
};

test("private bootstrap pins launch nonce and packet integrity before extraction", () => {
  assertPrivateBootstrapContract(privateBootstrap);

  const withoutLaunchNonce = structuredClone(privateBootstrap);
  delete withoutLaunchNonce.parameters.LaunchNonce;
  assert.throws(() => assertPrivateBootstrapContract(withoutLaunchNonce), /declare LaunchNonce/u);

  const checksumAfterExtraction = structuredClone(privateBootstrap);
  const commands = checksumAfterExtraction.mainSteps[0].inputs.runCommand;
  const checksumIndex = commands.findIndex(command => command.includes("sha256sum --check --status"));
  const extractionIndex = commands.findIndex(command => command.startsWith("tar --extract"));
  [commands[checksumIndex], commands[extractionIndex]] = [commands[extractionIndex], commands[checksumIndex]];
  assert.throws(() => assertPrivateBootstrapContract(checksumAfterExtraction), /before extraction/u);
});

test("stock AMI launch uses a separately tagged owned interface, encrypted root, and expiry before toolchain installation", async () => {
  const template=privateEc2Template(base,installer);
  assert.deepEqual(Object.keys(template.Resources).sort(),Object.keys(privateEc2ResourceTypes).sort());
  assert.equal(template.Resources.Host.Properties.PropagateTagsToVolumeOnCreation,true);
  assert.equal(template.Resources.Host.Properties.BlockDeviceMappings[0].Ebs.Encrypted,true);
  assert.deepEqual(template.Resources.HostInterface.Properties.SubnetId,{Ref:"Subnet"});
  assert.deepEqual(template.Resources.HostInterface.Properties.GroupSet,[{Ref:"Firewall"}]);
  assert.deepEqual(template.Resources.AddressBinding.Properties.NetworkInterfaceId,{Ref:"HostInterface"});
  assert.deepEqual(template.Resources.Firewall.Properties.SecurityGroupIngress,base.Resources.Firewall.Properties.SecurityGroupIngress);
  assert.deepEqual(template.Resources.Firewall.Properties.SecurityGroupEgress,base.Resources.Firewall.Properties.SecurityGroupEgress);
  assert.equal(template.Resources.Host.Properties.SubnetId,undefined);
  assert.equal(base.Resources.HostInterface,undefined);
  const image={ImageId:settings.ami,OwnerId:"137112412989",Name:"al2023-ami-2023.12.20261201.0-kernel-6.1-x86_64",
    State:"available",Architecture:"x86_64",ImageType:"machine",VirtualizationType:"hvm",
    RootDeviceName:"/dev/xvda",RootDeviceType:"ebs"};
  const aws=async (service,operation,args)=>{
    assert.equal(service,"ec2");
    assert.equal(operation,"describe-images");
    assert.deepEqual(args,["--owners","amazon","--image-ids",settings.ami]);
    return {Images:[image]};
  };
  const params=await privateEc2ToolchainParameters({aws,settings,plan,toolchain,template});
  const filled=template.Resources.Host.Properties.UserData["Fn::Base64"]["Fn::Sub"]
    .replace(/\$\{([^}]+)\}/gu,(_,key)=>{
      const properties={...params,ExpiresEpoch:Math.floor(Date.parse(plan.expiresAt)/1000),
        "AWS::Region":settings.region,"AWS::AccountId":settings.account};
      assert.ok(Object.hasOwn(properties,key),`Unknown CloudFormation parameter ${key}`);
      return properties[key];
    });
  execFileSync("bash",["-n"],{input:filled,stdio:["pipe","ignore","ignore"]});
  assert.ok(filled.indexOf("enable --now lash-her-expiry.timer") < filled.indexOf("s3api get-object"));
  assert.match(filled,/for attempt in \$\(seq 1 12\)/u);
  assert.match(filled,/--if-none-match '\*'/u);
  const bad=async()=>({Images:[{...image,RootDeviceName:"/dev/sda1"}]});
  await assert.rejects(privateEc2ToolchainParameters({aws:bad,settings,plan,toolchain,template}));
});

test("private SSM starts only after separately proven toolchain readiness for the exact new instance", async t=>{
  const directory=mkdtempSync(join(tmpdir(),"ec2-ready-"));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const packet=join(directory,"packet.tar");
  writeFileSync(packet,"synthetic packet");
  const marker={releaseId:plan.releaseId,nonce:plan.launchNonce,candidateSha256:plan.candidateSha256,
    toolchainSha256:toolchain.sha256,expiresEpoch:Math.floor(Date.parse(plan.expiresAt)/1000),instanceId:host.instanceId};
  const counters=[];
  let stored=false;
  let supplied=marker;
  let absent=true;
  let carrier=JSON.stringify({...plan,gatewayIp:host.gatewayIp})+"\n";
  let failure;
  const markerKey=`bootstrap/${plan.releaseId}/${plan.launchNonce}.ready.json`;
  const aws=async (service,operation,args)=>{
    counters.push(operation);
    const readArg=name=>args[args.indexOf(name)+1];
    const bytes=JSON.stringify(supplied);
    switch (operation) {
      case "list-objects-v2":
        assert.equal(readArg("--prefix"),markerKey);
        if (absent) { absent=false; return {KeyCount:0,IsTruncated:false}; }
        return {KeyCount:1,IsTruncated:false,Contents:[{Key:markerKey}]};
      case "head-object":
        assert.equal(readArg("--key"),markerKey);
        return {VersionId:"ready-version",ServerSideEncryption:"AES256",ContentLength:Buffer.byteLength(bytes)};
      case "get-object":
        assert.equal(readArg("--version-id"),"ready-version");
        writeFileSync(args.at(-1),bytes);
        return {VersionId:"ready-version",ServerSideEncryption:"AES256",ContentLength:Buffer.byteLength(bytes)};
      case "put-object":
        assert.ok(readArg("--key").startsWith(`bootstrap/${plan.releaseId}/${plan.launchNonce}/`));
        stored=true;
        return {};
      case "describe-instance-information":
        assert.ok(stored);
        return {InstanceInformationList:[{InstanceId:host.instanceId,PingStatus:"Online"}]};
      case "send-command":
        assert.ok(stored);
        assert.equal(readArg("--document-name"),"lash-her-ephemeral-private-bootstrap-v2");
        assert.equal(readArg("--document-hash"),settings.privateSsmDocumentHash);
        assert.deepEqual(JSON.parse(readArg("--parameters")).LaunchNonce,[plan.launchNonce]);
        return {Command:{CommandId:"12345678-1234-1234-1234-123456789abc"}};
      case "get-command-invocation":
        return {InstanceId:host.instanceId,CommandId:readArg("--command-id"),DocumentName:"lash-her-ephemeral-private-bootstrap-v2",
          DocumentVersion:"1",...(failure === undefined ? {Status:"Success",ResponseCode:0,StandardOutputContent:carrier}
            : {Status:"Failed",ResponseCode:1,StandardErrorContent:failure})};
      default: assert.fail(operation);
    }
  };
  const result=await configureEphemeralHost({aws,settings,plan,host,packet,pause:async()=>{},toolchain,directory});
  assert.equal(result.gatewayIp,host.gatewayIp);
  assert.deepEqual(counters.slice(0,5),["list-objects-v2","list-objects-v2","head-object","get-object","put-object"]);
  carrier=carrier.trimEnd();
  await assert.rejects(configureEphemeralHost({aws,settings,plan,host,packet,toolchain,directory}),/Complete private EC2 host receipt/u);
  carrier=" ".repeat(24_000)+"\n";
  await assert.rejects(configureEphemeralHost({aws,settings,plan,host,packet,toolchain,directory}),/Complete private EC2 host receipt/u);
  const phases=[];
  const checkpoint=phase=>phases.push(phase);
  failure="Ephemeral host bootstrap failed (academy-image-load)\nfailed to run commands: exit status 1\n";
  await assert.rejects(configureEphemeralHost({aws,settings,plan,host,packet,toolchain,directory,checkpoint}),/Owned bootstrap command failed/u);
  assert.deepEqual(phases,["academy-image-load"]);
  failure+="private child output";
  await assert.rejects(configureEphemeralHost({aws,settings,plan,host,packet,toolchain,directory,checkpoint}),/Owned bootstrap command failed/u);
  assert.deepEqual(phases,["academy-image-load"]);
  supplied={...marker,instanceId:"i-77777777777777777"};
  counters.length=0;
  await assert.rejects(configureEphemeralHost({aws,settings,plan,host,packet,toolchain,directory}));
  assert.ok(!counters.includes("put-object") && !counters.includes("send-command"));
});

test("private launch full-window gate refuses wrong run, stale qualification or another manifest", async () => {
  const { privateEc2LaunchPlan }=await import("./private-ec2-launch.mjs");
  const now=Date.parse("2030-01-01T00:00:00Z");
  const qualification={runId:"123",attempt:"1",completedAt:new Date(now-30*60_000).toISOString()};
  const candidate={qualificationWorkflow:{runId:"123",attempt:"1"},releaseId:"p1-123-1"};
  const checked={candidateSha256:"sha256:"+"a".repeat(64),qualification};
  const input={candidate,checked,now,nonce:"b".repeat(32),reviewedTemplate:privateEc2Template(base,installer)};
  const selected=privateEc2LaunchPlan(input);
  assert.equal(selected.releaseId,candidate.releaseId);
  assert.equal(selected.expiresAt,"2030-01-01T02:00:00.000Z");
  assert.throws(()=>privateEc2LaunchPlan({...input,now:now+31*60_000}),/two-hour/u);
  assert.throws(()=>privateEc2LaunchPlan({...input,candidate:{...candidate,releaseId:"p1-124-1"}}));
  assert.throws(()=>privateEc2LaunchPlan({...input,nonce:"0".repeat(32)}));
});

test("expiry readiness requires the exact Lambda digest, schedule and read-only successful probe", async t => {
  const {verifyPrivateExpiryAdmission}=await import("../../ops/platform/ephemeral-staging/cloud.mjs");
  const directory=mkdtempSync(join(tmpdir(),"ec2-expiry-admission-"));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const started=Date.now();
  const expected={...plan,expiresAt:new Date(started+2*3600_000).toISOString()};
  const expiry={codeSha256:"f".repeat(64),launchBy:new Date(started+5*60_000).toISOString(),
    qualificationExpiresAt:new Date(started+3*3600_000).toISOString()};
  const functionArn=`arn:aws:lambda:us-east-1:${settings.account}:function:lash-her-ephemeral-private-expiry`;
  const ruleArn=`arn:aws:events:us-east-1:${settings.account}:rule/lash-her-ephemeral-private-expiry`;
  let override={}, targets=[{Arn:functionArn}], probeError, called=0;
  const aws=async (_service,operation,args)=>{
    switch(operation) {
      case "get-function-configuration": return {FunctionArn:functionArn,Role:`arn:aws:iam::${settings.account}:role/lash-her-ephemeral-private-cleanup`,
        State:"Active",LastUpdateStatus:"Successful",Runtime:"nodejs24.x",CodeSha256:Buffer.from(expiry.codeSha256,"hex").toString("base64"),
        Environment:{Variables:{OWNED_ACCOUNT:settings.account,OWNED_BUCKET:settings.bucket,OWNED_RELEASE_ID:expected.releaseId,
          OWNED_LAUNCH_NONCE:expected.launchNonce,OWNED_LAUNCH_BY:expiry.launchBy}},...override};
      case "describe-rule": return {Arn:ruleArn,State:"ENABLED",ScheduleExpression:"rate(5 minutes)"};
      case "list-targets-by-rule": return {Targets:targets};
      case "invoke":
        called++;
        assert.deepEqual(JSON.parse(args[args.indexOf("--payload")+1]),{probeOnly:true});
        writeFileSync(args.at(-1),JSON.stringify({state:"private-ec2-cleanup-ready",releaseId:expected.releaseId,launchNonce:expected.launchNonce}));
        return {StatusCode:200,...(probeError ? {FunctionError:"Unhandled"} : {})};
      default: assert.fail(operation);
    }
  };
  const invoke=()=>verifyPrivateExpiryAdmission({aws,settings,plan:expected,directory,expiry});
  await invoke();
  override={CodeSha256:"unrelated"};
  await assert.rejects(invoke());
  override={};
  targets=[{Arn:functionArn,Input:'{"probeOnly":true}'}];
  await assert.rejects(invoke());
  assert.equal(called,1);
  targets=[{Arn:functionArn}];
  probeError=true;
  await assert.rejects(invoke());
  assert.equal(called,2);
});

test("host proof rejects incomplete worker evidence and any reused container across rollback rounds", async () => {
  const {verifyPrivateEc2HostProof}=await import("./private-ec2-launch.mjs");
  const names=["gateway","courseRuntime","communityRuntime","frontendMigration","courseMigration","communityMigration"];
  const side=value=>Object.fromEntries(names.map(name=>[name,{indexDigest:"sha256:"+value.repeat(64),
    manifestDigest:"sha256:"+(value==="a"?"d":"e").repeat(64),image:`fixture/${name}@sha256:${value.repeat(64)}`}]));
  const images={current:side("a"),historical:side("b")};
  const services={"gateway":"gateway","course-api":"courseRuntime","community-api":"communityRuntime",
    "course-tls":"gateway","community-tls":"gateway"};
  const workers=["community-worker","course-export-cleanup","course-media","course-publisher","course-snapshot"];
  const time=n=>new Date(Date.parse("2030-01-01T00:00:00Z")+n*1000).toISOString();
  const item=(pin,n)=>({id:n.toString(16).padStart(64,"0"),image:pin.indexDigest,platform:pin.manifestDigest,startedAt:time(n)});
  const round=(lane,n)=>Object.fromEntries(Object.entries(services).map(([service,key],i)=>[service,item(images[lane][key],n+i)]));
  const workerRound=(n)=>Object.fromEntries(workers.map((service,i)=>[service,
    item(images.current[i===0?"communityRuntime":"courseRuntime"],n+i)]));
  const native={migrationLoginClosed:true,runtimeRoleVerified:true,readOnlyPostflight:true,serverMajor:18};
  const receipt={launchNonce:plan.launchNonce,expiresAt:plan.expiresAt,privateRollback:{
    version:1,state:"private-ec2-forward-historical-restore-passed",historicalIngress:"closed",fixtureSha256:"sha256:"+"c".repeat(64),
    before:round("current",10),historical:round("historical",20),restored:round("current",30),
  },acceptance:{workerRestartVerified:true,workers,privateWorkerRestart:{state:"private-ec2-worker-restart-verified",
    before:workerRound(40),after:workerRound(50)},migrations:Object.fromEntries(["course","community","frontend"].map(name=>
    [name,{native,applied:1,image:images.current[name+"Migration"].image}]))}};
  verifyPrivateEc2HostProof(receipt,plan,images);
  const hostCarrier={...receipt,releaseId:plan.releaseId,candidateSha256:plan.candidateSha256,
    gatewayIp:"192.0.2.1",slug:"fixture-course",ca:"a".repeat(2_500),clientCert:"b".repeat(2_500)};
  assert.ok(Buffer.byteLength(JSON.stringify(hostCarrier)+"\n")<24_000);
  for (const tamper of [
    value=>{value.acceptance.privateWorkerRestart.before={};},
    value=>{delete value.acceptance.privateWorkerRestart.after["course-media"];},
    value=>{value.acceptance.privateWorkerRestart.before["course-media"].id=value.acceptance.privateWorkerRestart.before["course-publisher"].id;},
    value=>{value.privateRollback.restored.gateway.id=value.privateRollback.before.gateway.id;},
    value=>{value.privateRollback.version=2;},
    value=>{value.privateRollback.fixtureSha256="sha256:"+"0".repeat(64);},
  ]) {
    const copy=structuredClone(receipt);
    tamper(copy);
    assert.throws(()=>verifyPrivateEc2HostProof(copy,plan,images));
  }
});

test("fresh automatic control update retains every resource and rejects expired or ambiguous plans", async () => {
  const { nextPrivateScope, planPrivateControlUpdate, checkPrivateControlUpdate, privateControlTemplate, privateControlTemplatePin } = await import("./private-ec2-control.mjs");
  const now = Date.parse("2026-12-20T10:00:00Z");
  const qualification = { attempt: "1", runId: "987", completedAt: new Date(now - 1000).toISOString() };
  const releaseId = "p1-987-1";
  const scope = nextPrivateScope({ releaseId, qualification, now });
  assert.throws(() => nextPrivateScope({ releaseId, qualification, now: now + 3600_000 }));
  assert.throws(() => nextPrivateScope({ releaseId: "p1-777-1", qualification, now }));
  const prior = { FoundationBucket: "lash-her-ephemeral-stage-abcdef", ReleaseId: "p1-900-1", LaunchNonce: "b".repeat(32),
    LaunchBy: "2026-12-20T07:00:00Z", HostAmi: "ami-0123456789abcdef0", ExpiryCodeSha256: "e".repeat(64),
    ExpiryCodeVersion: "version1", CleanupPrincipal: "arn:aws:iam::123456789012:role/cleanup",
    ProvisionPrincipal: "arn:aws:iam::123456789012:role/provision" };
  const prefix = "arn:aws:cloudformation:us-east-1:123456789012";
  const observed = { id: prefix + ":stack/lash-her-ephemeral-control/00000000-aaaa-bbbb-cccc-000000000000", prior };
  const packet = { version: "version2", codeSha256: "f".repeat(64),
    key: `bootstrap/${releaseId}/${scope.launchNonce}/expiry-${"f".repeat(64)}.zip` };
  const { HostAmi, CleanupPrincipal, ProvisionPrincipal } = prior;
  const settings = { region: "us-east-1", bucket: prior.FoundationBucket, controlTemplateVersion: "reviewed-version",
    fixedControlParameters: { HostAmi, CleanupPrincipal, ProvisionPrincipal } };
  const templateBody = privateControlTemplate(settings);
  const request = planPrivateControlUpdate({ observed, scope, packet, settings, now });
  assert.equal(request.TemplateURL, privateControlTemplatePin(settings).url);
  assert.equal(request.UsePreviousTemplate, undefined);
  assert.equal(request.ChangeSetType, "UPDATE");
  assert.throws(() => planPrivateControlUpdate({ observed, scope, packet: { ...packet, key: "other" }, settings, now }));
  assert.throws(() => planPrivateControlUpdate({ observed, scope: { ...scope, releaseId: prior.ReleaseId }, packet, settings, now }));
  const changeSetId = prefix + ":changeSet/" + request.ChangeSetName + "/00000000-aaaa-bbbb-cccc-000000000000";
  const physical = Object.fromEntries(Object.keys(templateBody.Resources).map(name => [name, "physical-" + name]));
  const changes = ["PrivateProvisionRole","PrivateCleanupRole","StackServiceRole","OwnedHostRole","ExpiryFunction"]
    .map(LogicalResourceId => ({ Type: "Resource", ResourceChange: { LogicalResourceId,
      ResourceType: templateBody.Resources[LogicalResourceId].Type, PhysicalResourceId: physical[LogicalResourceId],
      Action: "Modify", Replacement: "False", Scope: ["Properties"],
      Details: [{Target:{Attribute:"Properties",RequiresRecreation:"Never"}}] } }));
  const response = { ChangeSetId: changeSetId, ChangeSetName: request.ChangeSetName, StackId: observed.id,
    Status: "CREATE_COMPLETE", ExecutionStatus: "AVAILABLE", Parameters: request.Parameters, Changes: changes };
  const propertyPreview = structuredClone(response);
  for (const {ResourceChange} of propertyPreview.Changes) {
    ResourceChange.BeforeContext = '{"Properties":{"owned":"before"}}';
    ResourceChange.AfterContext = '{"Properties":{"owned":"after"}}';
  }
  const input = { request, response, propertyPreview, changeSetId, now, templateBody, settings, physical };
  assert.equal(checkPrivateControlUpdate(input), changeSetId);
  assert.throws(() => checkPrivateControlUpdate({...input,response:propertyPreview}));
  const propagation = [
    ["ExpiryRule","False","Targets","Never","ExpiryFunction.Arn"],
    ["ExpiryInvocation","Conditional","SourceArn","Always","ExpiryRule.Arn"],
  ].map(([LogicalResourceId,Replacement,Name,RequiresRecreation,CausingEntity]) => ({ Type: "Resource", ResourceChange: {
    LogicalResourceId, Replacement, PhysicalResourceId:physical[LogicalResourceId],
    ResourceType:templateBody.Resources[LogicalResourceId].Type, Action:"Modify", Scope:["Properties"], Details:[{
      Target:{Attribute:"Properties",Name,RequiresRecreation}, Evaluation:"Dynamic", ChangeSource:"ResourceAttribute", CausingEntity,
    }],
  } }));
  const bothPreviews = { ...input, response: { ...response, Changes: [...changes, ...propagation] } };
  assert.equal(checkPrivateControlUpdate(bothPreviews), changeSetId);
  assert.throws(() => checkPrivateControlUpdate({...bothPreviews, propertyPreview:bothPreviews.response}));
  const directPermission = structuredClone(bothPreviews);
  directPermission.response.Changes.at(-1).ResourceChange.Details[0].ChangeSource = "DirectModification";
  assert.throws(() => checkPrivateControlUpdate(directPermission));
  for (const change of [{PhysicalResourceId:"other"},{BeforeContext:undefined},{AfterContext:'{"Properties":{}}'},
    {Details:[{Target:{Attribute:"Properties",RequiresRecreation:"Always"}}]}]) {
    const changed = structuredClone(bothPreviews);
    Object.assign(changed.propertyPreview.Changes[0].ResourceChange,change);
    assert.throws(() => checkPrivateControlUpdate(changed));
  }
  for (const mutation of [{ NextToken: "more" }, { StackId: "different" }, { Parameters: request.Parameters.slice(1) },
    { Changes: changes.slice(1) }, { Changes: [...changes, changes[0]] }, { IncludeNestedStacks: true },
    ...[{ Replacement: "Conditional" }, { Action: "Remove" }, { Replacement: "True" }].map(change => ({
      Changes: [{ ...changes[0], ResourceChange: { ...changes[0].ResourceChange, ...change } }, ...changes.slice(1)]
    }))]) assert.throws(() => checkPrivateControlUpdate({ ...input, response: { ...response, ...mutation } }));
  assert.throws(() => checkPrivateControlUpdate({ ...input, now: now + 16 * 60_000 }));
  assert.throws(() => checkPrivateControlUpdate({ ...input, templateBody: { ...templateBody, Resources: {} } }));
});

test("automatic launch rejects missing, shared and manually targeted controller inputs before any side effects", async () => {
  const { launchPrivateEc2Staging } = await import("./private-ec2-launch.mjs");
  const aws = () => assert.fail("unexpected provider call");
  const control = { aws: () => assert.fail("unexpected control call"), controller: {} };
  await assert.rejects(launchPrivateEc2Staging({ automatic: {}, aws }), /Independent automatic/u);
  await assert.rejects(launchPrivateEc2Staging({ automatic: {}, aws, control: { ...control, aws } }), /Independent automatic/u);
  for (const name of ["approvedNonce", "approvedLaunchBy", "expiryCodeSha256"]) {
    await assert.rejects(launchPrivateEc2Staging({ automatic: {}, aws, control, [name]: "injected" }), /targeting refused/u);
  }
  await assert.rejects(launchPrivateEc2Staging({ aws, control }), /Manual qualification/u);
});

test("control stack fence requires exact replacement denial and complete physical inventory", async () => {
  const { privateControlStackPolicy, privateControlTemplate, readPrivateControlFence } = await import("./private-ec2-control.mjs");
  const settings = { controlStackArn: "owned-control", region: "us-east-1", bucket: "lash-her-ephemeral-stage-fixture",
    fixedControlParameters: { HostAmi: "ami-0123456789abcdef0",
      CleanupPrincipal: "arn:aws:iam::123456789012:role/cleanup",
      ProvisionPrincipal: "arn:aws:iam::123456789012:role/controller" } };
  const rule = "lash-her-ephemeral-private-expiry";
  const summaries = Object.entries(privateControlTemplate(settings).Resources).map(([LogicalResourceId,{Type}])=>({
    LogicalResourceId, ResourceType:Type, ResourceStatus:"CREATE_COMPLETE",
    PhysicalResourceId:["ExpiryRule","ExpiryFunction"].includes(LogicalResourceId) ? rule : "physical-" + LogicalResourceId,
  }));
  const read = async (policy,inventory) => readPrivateControlFence(async (service,operation,args)=>{
    assert.equal(service,"cloudformation");
    assert.equal(args[1],settings.controlStackArn);
    if (operation==="get-stack-policy") return {StackPolicyBody:JSON.stringify(policy)};
    assert.equal(operation,"list-stack-resources");
    assert.ok(args.includes("--no-paginate"));
    return inventory;
  },settings);
  const policy = privateControlStackPolicy(), inventory = { StackResourceSummaries:summaries };
  assert.equal((await read(policy,inventory)).ExpiryRule,rule);
  const noReplaceFence = structuredClone(policy);
  noReplaceFence.Statement[0].Action = ["Update:Delete"];
  await assert.rejects(read(noReplaceFence,inventory));
  await assert.rejects(read(policy,{...inventory,NextToken:"more"}));
  await assert.rejects(read(policy,{StackResourceSummaries:summaries.slice(1)}));
  await assert.rejects(read(policy,{StackResourceSummaries:[...summaries,{...summaries[0]}]}));
  await assert.rejects(read(policy,{StackResourceSummaries:summaries.map(row => row.LogicalResourceId === "ExpiryRule"
    ? {...row,PhysicalResourceId:"other-rule"} : row)}));
});
