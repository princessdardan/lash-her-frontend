import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, createPrivateKey, randomBytes, X509Certificate } from "node:crypto";
import { closeSync, constants, copyFileSync, cpSync, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync,
  readdirSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { assertApplication, assertDeployment, verifyVercelProject } from "../../ops/platform/ephemeral-staging/vercel.mjs";
import { assertNextBuild, writeFrontendProfile } from "../../ops/platform/ephemeral-staging/frontend-build.mjs";
import { approvedVercelTarget } from "../../ops/platform/ephemeral-staging/policy.mjs";
import { verifyBrowserAcceptance } from "../../ops/platform/staging-acceptance/browser.mjs";

const exec = promisify(execFile);
const hostPattern = /^[a-z0-9-]+\.vercel\.app$/u;
const sha = bytes => "sha256:"+createHash("sha256").update(bytes).digest("hex");
const project = "prj_g0158c5rJJcTIkzxLefwE4oXBp6z";
const reviewedCliVersion = "66.2.0";

function cliEnvironment() {
  return {PATH:process.env.PATH,HOME:process.env.HOME,CI:"true",VERCEL_TELEMETRY_DISABLED:"1",
    __VERCEL_NATIVE_DOWNLOAD:"0"};
}

function checkTarget(settings) {
  assert.ok(approvedVercelTarget(settings) && settings.vercelTarget==="dedicated-synthetic" &&
    settings.vercelProjectId===project && settings.existingHostGatewayIp===undefined);
}

export function stageIdentity(hostResult, candidateBytes) {
  assert.equal(hostResult.state,"owned-private-ec2-host-verified");
  assert.equal(hostResult.liveProductionAuthorized,false);
  assert.equal(sha(candidateBytes),"sha256:"+hostResult.plan.candidateSha256);
  const candidate=JSON.parse(candidateBytes);
  const {host,hosted,plan}=hostResult;
  assert.equal(candidate.version,4);
  assert.equal(candidate.releaseId,plan.releaseId);
  assert.equal(host.gatewayIp,hosted.gatewayIp);
  assert.equal(hosted.launchNonce,plan.launchNonce);
  assert.equal(hosted.expiresAt,plan.expiresAt);
  assert.equal(hosted.privateRollback?.state,"private-ec2-forward-historical-restore-passed");
  const server= new X509Certificate(hosted.ca);
  const client = new X509Certificate(hosted.clientCert);
  assert.ok(server.ca && server.verify(server.publicKey) && client.checkIssued(server) && client.verify(server.publicKey));
  assert.equal(Date.parse(client.validTo),Date.parse(plan.expiresAt));
  return {releaseId:plan.releaseId,launchNonce:plan.launchNonce,candidateSha256:plan.candidateSha256,
    frontendCommit:candidate.sources.frontend.commit,expiresAt:plan.expiresAt,gatewayIp:host.gatewayIp,slug:hosted.slug,
    ca:hosted.ca,clientCert:hosted.clientCert,acceptance:true,
    acceptanceFixture:{courseId:hosted.acceptance.courseId,userId:hosted.acceptance.userId}};
}

export function prepareEc2VercelSource({ identity, settings, checkout, source, archive }) {
  checkTarget(settings);
  assert.ok(Date.parse(identity.expiresAt)>Date.now()+10*60_000);
  assert.match(identity.frontendCommit,/^[a-f0-9]{40}$/u);
  const revision=execFileSync("git",["-C",checkout,"rev-parse","HEAD"],{stdio:["ignore","pipe","ignore"]});
  assert.equal(revision.toString().trim(),identity.frontendCommit);
  mkdirSync(source,{mode:0o700});
  const fd=openSync(archive,"wx",0o600);
  try {
    execFileSync("git",["-C",checkout,"archive","--format=tar",identity.frontendCommit],
      {stdio:["ignore",fd,"ignore"],timeout:60_000});
  } finally { closeSync(fd); }
  execFileSync("tar",["-xf",archive,"-C",source],{stdio:"ignore",timeout:60_000});
  return writeFrontendProfile(source,identity,settings);
}

export function prebuiltEc2Digest(directory, settings, { compiler = false } = {}) {
  checkTarget(settings);
  const projectFile=join(directory,".vercel/project.json"), metadata=lstatSync(projectFile);
  assert.ok(metadata.isFile() && metadata.size > 0 && metadata.size <= 8192);
  const linked=readFileSync(projectFile);
  const link=JSON.parse(linked);
  assert.equal(link.projectId,settings.vercelProjectId);
  assert.equal(link.orgId,settings.vercelTeamId);
  assert.equal(link.projectName,settings.vercelProjectSlug);
  if (compiler) assertNextBuild(directory);
  const root=join(directory,".vercel/output"), config=join(root,"config.json");
  assert.ok(lstatSync(root).isDirectory() && realpathSync(root)===root);
  assert.ok(lstatSync(config).isFile() && lstatSync(config).size<=1_000_000);
  const output=JSON.parse(readFileSync(config));
  assert.equal(output.version,3);
  assert.equal(output.crons?.length ?? 0,0);
  const files=[];
  const buffer=Buffer.alloc(128*1024);
  let total=0;
  function scan(path) {
    for (const name of readdirSync(path).sort()) {
      assert.ok(files.length<50_000 && /^[^\u0000-\u001f\u007f/\\]{1,255}$/u.test(name) &&
        !name.startsWith("._") && name!=="__MACOSX");
      const entry=join(path,name), relativeName=relative(root,entry), before=lstatSync(entry);
      if (before.isDirectory()) {
        files.push([relativeName,"directory",before.mode&0o777]);
        scan(entry);
      } else if (before.isSymbolicLink()) {
        const target=readlinkSync(entry);
        assert.ok(!isAbsolute(target) && realpathSync(entry).startsWith(root+sep));
        files.push([relativeName,"link",target]);
      } else {
        assert.ok(before.isFile() && (compiler || before.nlink===1));
        total+=before.size;
        assert.ok(total<=3*1024**3);
        const fd=openSync(entry,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
        try {
          const opened=fstatSync(fd);
          assert.ok(opened.isFile() && opened.dev===before.dev && opened.ino===before.ino && opened.size===before.size);
          const hasher=createHash("sha256");
          let size=0;
          for (let count; (count=readSync(fd,buffer))>0;) {
            size+=count;
            assert.ok(size<=opened.size);
            hasher.update(buffer.subarray(0,count));
          }
          const after=fstatSync(fd);
          assert.equal(size,opened.size);
          assert.equal(after.mtimeMs,opened.mtimeMs);
          assert.equal(after.ctimeMs,opened.ctimeMs);
          files.push([relativeName,"file",opened.mode&0o777,hasher.digest("hex")]);
        } finally { closeSync(fd); }
      }
    }
  }
  scan(root);
  return sha(Buffer.concat([linked,Buffer.from(JSON.stringify(files))]));
}

function launchBuildIdentity(identity) {
  return {releaseId:identity.releaseId,launchNonce:identity.launchNonce,candidateSha256:identity.candidateSha256,
    frontendCommit:identity.frontendCommit,expiresAt:identity.expiresAt,gatewayIp:identity.gatewayIp,slug:identity.slug,
    clientCertSha256:sha(new X509Certificate(identity.clientCert).raw)};
}

export function materializePrivateEc2Build({ compiler, upload, identity, settings, receiptFile }) {
  const profile=JSON.parse(readFileSync(join(compiler,"src/lib/env/ephemeral-frontend.json")));
  assert.equal(profile.version,1);
  const expected=launchBuildIdentity(identity);
  assert.deepEqual(launchBuildIdentity(profile),expected);
  const outputSha256=prebuiltEc2Digest(compiler,settings,{compiler:true});
  mkdirSync(upload,{mode:0o700});
  mkdirSync(join(upload,".vercel"),{mode:0o700});
  copyFileSync(join(compiler,".vercel/project.json"),join(upload,".vercel/project.json"),constants.COPYFILE_EXCL);
  cpSync(join(compiler,".vercel/output"),join(upload,".vercel/output"),
    {recursive:true,force:false,errorOnExist:true,verbatimSymlinks:true});
  assert.equal(prebuiltEc2Digest(upload,settings),outputSha256);
  const receipt=Buffer.from(JSON.stringify({identity:expected,outputSha256})+"\n");
  writeFileSync(receiptFile,receipt,{mode:0o600,flag:"wx"});
  return {receiptSha256:sha(receipt),outputSha256};
}

export async function vercelReadOnly({ cli, directory, settings, deploymentHost, execute = exec }) {
  checkTarget(settings);
  assert.ok(isAbsolute(cli) && isAbsolute(directory));
  const reader = async input => {
    const url=new URL(input);
    assert.equal(url.origin,"https://api.vercel.com");
    assert.equal(url.searchParams.get("teamId"),settings.vercelTeamId);
    assert.ok(!url.username && !url.password && !url.hash);
    let keys;
    if (url.pathname===`/v9/projects/${settings.vercelProjectId}`) keys=["teamId"];
    else if (url.pathname===`/v10/projects/${settings.vercelProjectId}/env` && url.searchParams.get("decrypt")==="false") keys=["decrypt","teamId"];
    else if (url.pathname==="/v1/env" && url.searchParams.get("projectId")===settings.vercelProjectId) keys=["projectId","teamId"];
    else {
      assert.ok(hostPattern.test(deploymentHost ?? "") && url.pathname===`/v13/deployments/${deploymentHost}`);
      keys=["teamId"];
    }
    assert.deepEqual([...url.searchParams.keys()].sort(),keys);
    const {stdout}=await execute(cli,["api",url.pathname+url.search,"-X","GET","--scope",settings.vercelTeamSlug],
      {cwd:directory,timeout:15_000,maxBuffer:1_000_000,encoding:"utf8",
        env:cliEnvironment()});
    return Response.json(JSON.parse(stdout));
  };
  return verifyVercelProject({settings,token:"operator-cli-read-only",fetch:reader});
}

export async function deployVerifiedEc2Prebuilt({
  hostResult, candidateBytes, directory, settings, cli, buildReceipt, expectedBuildReceiptSha256,
  verifyCurrent, browser, square, execute = exec, fetch = globalThis.fetch,
}) {
  checkTarget(settings);
  const identity=stageIdentity(hostResult,candidateBytes);
  assert.equal(sha(buildReceipt),expectedBuildReceiptSha256);
  const proof=JSON.parse(buildReceipt);
  assert.deepEqual(proof.identity,launchBuildIdentity(identity));
  assert.equal(proof.outputSha256,prebuiltEc2Digest(directory,settings));
  assert.deepEqual(readdirSync(directory),[".vercel"]);
  assert.deepEqual(readdirSync(join(directory,".vercel")).sort(),["output","project.json"]);
  assert.equal(realpathSync(directory),directory);
  assert.equal(lstatSync(directory).mode&0o077,0);
  assert.ok(isAbsolute(cli));
  const version=await execute(cli,["--version"],{cwd:directory,timeout:5_000,maxBuffer:1024,encoding:"utf8",
    env:cliEnvironment()});
  assert.equal(version.stdout.trim(),reviewedCliVersion,"Reviewed protected deployment CLI version required");
  const fresh=async()=>{
    assert.ok(Date.parse(identity.expiresAt)>Date.now()+7*60_000);
    const current=await verifyCurrent();
    assert.equal(current.candidateSha256,"sha256:"+identity.candidateSha256);
    assert.equal(current.stackId,hostResult.host.stackId);
    assert.equal(current.instanceId,hostResult.host.instanceId);
    assert.equal(current.launchNonce,identity.launchNonce);
  };
  await fresh();
  await vercelReadOnly({cli,directory,settings,execute});
  const key=readFileSync(hostResult.clientKeyFile);
  assert.ok(key.length>0 && key.length<=8192 && new X509Certificate(identity.clientCert).checkPrivateKey(createPrivateKey(key)));
  const acceptanceKey=randomBytes(32).toString("hex");
  const signing=hostResult.acceptanceSigning;
  assert.ok([signing.learner,signing.member].every(value=>/^(?!0{64}$)[a-f0-9]{64}$/u.test(value)) &&
    new Set([acceptanceKey,signing.learner,signing.member]).size===3);
  const meta={ephemeralRelease:identity.releaseId,ephemeralLaunch:identity.launchNonce,
    candidateSha256:identity.candidateSha256,frontendCommit:identity.frontendCommit,prebuiltSha256:proof.outputSha256};
  await fresh();
  assert.equal(proof.outputSha256,prebuiltEc2Digest(directory,settings));
  const startedAt=Date.now();
  const intent=openSync(join(directory,"owned-upload-intent.json"),"wx",0o600);
  try {
    writeFileSync(intent,JSON.stringify({meta,startedAt,expiry:identity.expiresAt}));
    fsyncSync(intent);
  } finally { closeSync(intent); }
  const dirFd=openSync(directory,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try { fsyncSync(dirFd); }
  finally { closeSync(dirFd); }
  let output;
  try {
    output=await execute(cli,["deploy","--prebuilt","--prod","--skip-domain","--yes","--scope",settings.vercelTeamSlug,
      "--project",settings.vercelProjectId,"--regions",settings.vercelFunctionRegion,
      "--env","EPHEMERAL_TLS_CLIENT_KEY","--env","EPHEMERAL_ACCEPTANCE_KEY","--env","EPHEMERAL_ACCEPTANCE_SIGNING",
      ...Object.entries(meta).flatMap(([key,value])=>["--meta",`${key}=${value}`])],{cwd:directory,timeout:300_000,maxBuffer:1_000_000,
      encoding:"utf8",env:{...cliEnvironment(),
        VERCEL_ORG_ID:settings.vercelTeamId,VERCEL_PROJECT_ID:settings.vercelProjectId,EPHEMERAL_TLS_CLIENT_KEY:key.toString("base64"),
        EPHEMERAL_ACCEPTANCE_KEY:acceptanceKey,EPHEMERAL_ACCEPTANCE_SIGNING:JSON.stringify(signing)}});
  } catch { throw new Error("Private EC2 Vercel upload requires reconciliation before retry"); }
  const url=new URL(output.stdout.trim());
  assert.ok(hostPattern.test(url.hostname) && url.href===`https://${url.hostname}/`);
  const verify=async()=>{
    const api=await vercelReadOnly({cli,directory,settings,execute,deploymentHost:url.hostname});
    const project=await api(`/v9/projects/${settings.vercelProjectId}`);
    assert.equal(project.id,settings.vercelProjectId);
    assert.equal(project.accountId,settings.vercelTeamId);
    const bypasses=Object.entries(project.protectionBypass ?? {}).filter(([,rule])=>rule?.scope==="automation-bypass");
    assert.equal(bypasses.length,1);
    const [[bypass]]=bypasses;
    assert.match(bypass,/^[a-zA-Z0-9_./+=-]{8,512}$/u);
    const deployment=await api(`/v13/deployments/${url.hostname}`);
    assertDeployment(deployment,settings,identity,url.hostname,startedAt);
    for (const [name,value] of Object.entries(meta)) assert.equal(deployment.meta?.[name],value);
    await assertApplication({fetch,url,bypass,identity,deployment});
    return {id:deployment.id,bypass};
  };
  const initial=await verify();
  const browserProof=await verifyBrowserAcceptance({browser,stage:{...identity,deployment:{id:initial.id,url:url.origin}},
    slug:identity.slug,bypass:initial.bypass,acceptanceKey});
  await fresh();
  const {squareSandboxCheck}=await import("../../ops/platform/staging-acceptance/square-sandbox.mjs");
  const squareProof=await squareSandboxCheck({token:square.token,locationId:square.locationId,
    merchantId:square.merchantId,launchNonce:identity.launchNonce});
  assert.equal((await verify()).id,initial.id);
  await fresh();
  return {state:"private-ec2-manual-staging-verified",releaseId:identity.releaseId,launchNonce:identity.launchNonce,
    candidateSha256:identity.candidateSha256,expiresAt:identity.expiresAt,deployment:{id:initial.id,url:url.origin},
    browser:browserProof.state,square:squareProof.state,workflowIdentityQualified:false,liveProductionAuthorized:false};
}
