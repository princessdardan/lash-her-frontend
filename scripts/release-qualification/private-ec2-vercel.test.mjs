import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deployVerifiedEc2Prebuilt, prebuiltEc2Digest, stageIdentity } from "./private-ec2-vercel.mjs";

const settings={vercelTarget:"dedicated-synthetic",vercelTeamId:"team_2Hrn5eMZyZxfAWdmYvyKi9t3",
  vercelProjectId:"prj_g0158c5rJJcTIkzxLefwE4oXBp6z",vercelTeamSlug:"dardan-demiris-projects",
  vercelProjectSlug:"lash-her-ephemeral-synthetic",vercelFunctionRegion:"iad1"};
const sha=bytes=>"sha256:"+createHash("sha256").update(bytes).digest("hex");

test("EC2 prebuilt upload requires the reviewed CLI and passes launch secrets only in the scoped deploy environment",async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),"p5-ec2-vercel-test-")));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const openssl=(parts)=>execFileSync("openssl",parts,{cwd:root,stdio:"ignore",timeout:10_000});
  openssl(["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=Fixture CA","-keyout","ca.key","-out","ca.pem"]);
  openssl(["req","-newkey","rsa:2048","-nodes","-subj","/CN=Fixture Client","-keyout","client.key","-out","client.csr"]);
  openssl(["x509","-req","-days","1","-in","client.csr","-CA","ca.pem","-CAkey","ca.key","-CAcreateserial","-out","client.pem"]);
  const ca=readFileSync(join(root,"ca.pem"),"utf8"),clientCert=readFileSync(join(root,"client.pem"),"utf8");
  const expiresAt=new Date(new X509Certificate(clientCert).validTo).toISOString();
  const releaseId="p1-123-1",launchNonce="a".repeat(32),frontendCommit="b".repeat(40);
  const candidateBytes=Buffer.from(JSON.stringify({version:4,releaseId,sources:{frontend:{commit:frontendCommit}}}));
  const candidateSha256=sha(candidateBytes).slice(7),gatewayIp="192.0.2.1",slug="fixture-course";
  const host={gatewayIp,stackId:"fixture-stack",instanceId:"fixture-instance"};
  const hostResult={state:"owned-private-ec2-host-verified",liveProductionAuthorized:false,host,
    plan:{releaseId,launchNonce,candidateSha256,expiresAt},clientKeyFile:join(root,"client.key"),
    hosted:{gatewayIp,launchNonce,expiresAt,slug,ca,clientCert,privateRollback:{state:"private-ec2-forward-historical-restore-passed"},
      acceptance:{courseId:"fixture-course-id",userId:"fixture-user-id"}},
    acceptanceSigning:{learner:"d".repeat(64),member:"e".repeat(64)}};
  const directory=join(root,"upload");
  mkdirSync(join(directory,".vercel/output"),{mode:0o700,recursive:true});
  writeFileSync(join(directory,".vercel/output/config.json"),'{"version":3}');
  writeFileSync(join(directory,".vercel/project.json"),JSON.stringify({projectId:settings.vercelProjectId,
    orgId:settings.vercelTeamId,projectName:settings.vercelProjectSlug}));
  assert.equal(stageIdentity(hostResult,candidateBytes).clientCert,clientCert);
  const buildReceipt=Buffer.from(JSON.stringify({identity:{releaseId,launchNonce,candidateSha256,frontendCommit,expiresAt,gatewayIp,slug,
    clientCertSha256:sha(new X509Certificate(clientCert).raw)},outputSha256:prebuiltEc2Digest(directory,settings)}));
  const options={hostResult,candidateBytes,directory,settings,cli:"/isolated/vercel",buildReceipt,
    expectedBuildReceiptSha256:sha(buildReceipt),
    verifyCurrent:async()=>({candidateSha256:sha(candidateBytes),stackId:host.stackId,instanceId:host.instanceId,launchNonce})};
  await assert.rejects(deployVerifiedEc2Prebuilt({...options,execute:async (_,args)=>{
    assert.deepEqual(args,["--version"]);
    return {stdout:"50.39.0\n"};
  }}),/Reviewed protected deployment CLI version required/u);
  await assert.rejects(deployVerifiedEc2Prebuilt({...options,expectedBuildReceiptSha256:"sha256:"+"0".repeat(64),
    execute:async()=>assert.fail("Bad build receipt reached the CLI")}));
  const uploads=[];
  await assert.rejects(deployVerifiedEc2Prebuilt({...options,execute:async (_,args,{env})=>{
    if(args[0]==="--version") return {stdout:"66.2.0\n"};
    if(args[0]==="api") {
      assert.equal(env.EPHEMERAL_TLS_CLIENT_KEY,undefined);
      const path=args[1].split("?")[0];
      const data=path==="/v1/env"?{data:[],pagination:{count:0,next:null,prev:null}}:
        path.endsWith("/env")?{envs:[],hiddenProductionEnvCount:0}:
        {id:settings.vercelProjectId,accountId:settings.vercelTeamId,name:settings.vercelProjectSlug,
          autoAssignCustomDomains:false,autoExposeSystemEnvs:true,oidcTokenConfig:{enabled:true,issuerMode:"team"},
          ssoProtection:{deploymentType:"all"}};
      return {stdout:JSON.stringify(data)};
    }
    uploads.push({args,env});
    throw new Error("Simulated ambiguous provider response");
  }}),/requires reconciliation before retry/u);
  assert.equal(uploads.length,1);
  const [{args,env}]=uploads;
  assert.equal(args[0],"deploy");
  assert.ok(["--prebuilt","--skip-domain","--prod"].every(flag=>args.includes(flag)));
  assert.equal(args[args.indexOf("--project")+1],settings.vercelProjectId);
  assert.equal(args[args.indexOf("--regions")+1],"iad1");
  assert.deepEqual(args.filter((_,i)=>args[i-1]==="--env"),
    ["EPHEMERAL_TLS_CLIENT_KEY","EPHEMERAL_ACCEPTANCE_KEY","EPHEMERAL_ACCEPTANCE_SIGNING"]);
  assert.ok(Buffer.from(env.EPHEMERAL_TLS_CLIENT_KEY,"base64").equals(readFileSync(hostResult.clientKeyFile)));
  assert.ok(!args.some(value=>value.includes("PRIVATE KEY") || value.includes(env.EPHEMERAL_ACCEPTANCE_KEY)));
  assert.ok(readFileSync(join(directory,"owned-upload-intent.json")).length>0);
});
