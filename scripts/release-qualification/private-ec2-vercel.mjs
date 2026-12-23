import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes, X509Certificate } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { promisify } from "node:util";
import { deployOperatorPrebuilt, verifyVercelProject } from "../../ops/platform/ephemeral-staging/vercel.mjs";
import { writeFrontendProfile } from "../../ops/platform/ephemeral-staging/frontend-build.mjs";
import { fileIntentStore } from "../../ops/platform/ephemeral-staging/vercel-intent.mjs";
import { checkTarget, sha } from "../../ops/platform/ephemeral-staging/vercel-package.mjs";
export { materializePrivateEc2Build, prebuiltEc2Digest } from "../../ops/platform/ephemeral-staging/vercel-package.mjs";
import { verifyBrowserAcceptance } from "../../ops/platform/staging-acceptance/browser.mjs";

const exec = promisify(execFile);
const hostPattern = /^[a-z0-9-]+\.vercel\.app$/u;
function cliEnvironment() {
  return {PATH:process.env.PATH,HOME:process.env.HOME,CI:"true",VERCEL_TELEMETRY_DISABLED:"1",
    __VERCEL_NATIVE_DOWNLOAD:"0"};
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
  // Git and tar must not inherit runner credentials, replacement objects,
  // global Git filters or caller-controlled archive options.
  const env = { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1", COPYFILE_DISABLE: "1" };
  const revision=execFileSync("git",["-C",checkout,"rev-parse","HEAD"],{env,stdio:["ignore","pipe","ignore"]});
  assert.equal(revision.toString().trim(),identity.frontendCommit);
  mkdirSync(source,{mode:0o700});
  const fd=openSync(archive,"wx",0o600);
  try {
    // The adapter can trace the developer environment example into functions.
    execFileSync("git",["-C",checkout,"archive","--format=tar",identity.frontendCommit,
      "--",".",":(top,exclude,literal).env.local.example"],
      {env,stdio:["ignore",fd,"ignore"],timeout:60_000});
  } finally { closeSync(fd); }
  execFileSync("tar",["-xf",archive,"-C",source],{env,stdio:"ignore",timeout:60_000});
  return writeFrontendProfile(source,identity,settings);
}

export async function vercelReadOnly({ cli, directory, settings, deploymentHost, launchNonce, execute = exec }) {
  checkTarget(settings);
  assert.ok(isAbsolute(cli) && isAbsolute(directory));
  let match;
  const reader = async input => {
    const url=new URL(input);
    assert.equal(url.origin,"https://api.vercel.com");
    assert.equal(url.searchParams.get("teamId"),settings.vercelTeamId);
    assert.ok(!url.username && !url.password && !url.hash);
    let keys;
    if (url.pathname===`/v9/projects/${settings.vercelProjectId}`) keys=["teamId"];
    else if (url.pathname===`/v10/projects/${settings.vercelProjectId}/env` && url.searchParams.get("decrypt")==="false") keys=["decrypt","teamId"];
    else if (["/v1/env", "/v4/aliases"].includes(url.pathname) && url.searchParams.get("projectId") === settings.vercelProjectId) {
      keys = ["projectId", "teamId"];
    } else if (url.pathname === "/v6/deployments" && url.searchParams.get("projectId") === settings.vercelProjectId &&
      /^[a-f0-9]{32}$/u.test(launchNonce ?? "") && url.searchParams.get("limit") === "100") {
      keys = ["limit", "projectId", "teamId"];
    } else {
      const allowed = [];
      if (hostPattern.test(deploymentHost ?? "")) allowed.push("/v13/deployments/" + deploymentHost);
      if (/^dpl_[A-Za-z0-9]+$/u.test(match?.uid ?? "") && hostPattern.test(match.url)) {
        allowed.push("/v13/deployments/" + match.uid, "/v13/deployments/" + match.url, "/v2/deployments/" + match.uid + "/aliases");
      }
      assert.ok(allowed.includes(url.pathname));
      keys = ["teamId"];
    }
    assert.deepEqual([...url.searchParams.keys()].sort(), keys);
    try {
      const { stdout } = await execute(cli, ["api", url.pathname + url.search, "-X", "GET", "--scope", settings.vercelTeamSlug],
        { cwd: directory, timeout: 15_000, maxBuffer: 1_000_000, encoding: "utf8", env: cliEnvironment() });
      const data = JSON.parse(stdout);
      if (url.pathname === "/v6/deployments") {
        const matches = data.deployments.filter(item => item.meta?.ephemeralLaunch === launchNonce);
        match = matches.length === 1 ? matches[0] : undefined;
      }
      return Response.json(data);
    } catch { throw new Error("Vercel operator inventory read failed"); }
  };
  return verifyVercelProject({settings,token:"operator-cli-read-only",fetch:reader});
}

export async function deployVerifiedEc2Prebuilt({
  hostResult, candidateBytes, directory, settings, cli, buildReceipt, expectedBuildReceiptSha256,
  verifyCurrent, browser, square, execute = exec, fetch = globalThis.fetch,
  acceptanceKey = randomBytes(32).toString("hex"), intentStore = fileIntentStore(dirname(directory)),
}) {
  checkTarget(settings);
  const identity=stageIdentity(hostResult,candidateBytes);
  const fresh=async()=>{
    assert.ok(Date.parse(identity.expiresAt)>Date.now()+7*60_000);
    const current=await verifyCurrent();
    assert.equal(current.candidateSha256,"sha256:"+identity.candidateSha256);
    assert.equal(current.stackId,hostResult.host.stackId);
    assert.equal(current.instanceId,hostResult.host.instanceId);
    assert.equal(current.launchNonce,identity.launchNonce);
  };
  const read = () => vercelReadOnly({ cli, directory, settings, execute, launchNonce: identity.launchNonce });
  let bypass;
  const operator = {
    read,
    async bypass() {
      const api = await read();
      const project = await api("/v9/projects/" + settings.vercelProjectId);
      const keys = Object.entries(project.protectionBypass ?? {}).filter(([, rule]) => rule?.scope === "automation-bypass");
      if (project.id !== settings.vercelProjectId || project.accountId !== settings.vercelTeamId ||
        keys.length !== 1 || !/^[a-zA-Z0-9_./+=-]{8,512}$/u.test(keys[0][0])) throw new Error("Exact project automation bypass required");
      bypass = keys[0][0];
      return bypass;
    },
  };
  const options = { directory, settings, identity, cli, buildReceipt, expectedBuildReceiptSha256, fresh,
    clientKey: readFileSync(hostResult.clientKeyFile).toString("base64"), acceptanceKey,
    acceptanceSigning: hostResult.acceptanceSigning, intentStore, execute, fetch };
  const initial = await deployOperatorPrebuilt(options, operator);
  // Do not replay browser or payment actions after a partial acceptance.
  const acceptancePath = "vercel-acceptance/" + identity.releaseId + "/" + identity.launchNonce + ".json";
  if (await intentStore.create(acceptancePath, { deploymentId: initial.id }) !== true) {
    throw new Error("Manual acceptance already attempted, separate recovery required");
  }
  const browserProof = await verifyBrowserAcceptance({ browser, stage: { ...identity, deployment: { id: initial.id, url: initial.url } },
    slug: identity.slug, bypass, acceptanceKey });
  await fresh();
  const {squareSandboxCheck}=await import("../../ops/platform/staging-acceptance/square-sandbox.mjs");
  const squareProof=await squareSandboxCheck({token:square.token,locationId:square.locationId,
    merchantId:square.merchantId,launchNonce:identity.launchNonce});
  assert.equal((await deployOperatorPrebuilt(options, { ...operator, expectedId: initial.id })).id, initial.id);
  await fresh();
  return {state:"private-ec2-manual-staging-verified",releaseId:identity.releaseId,launchNonce:identity.launchNonce,
    candidateSha256:identity.candidateSha256,expiresAt:identity.expiresAt,deployment:{id:initial.id,url:initial.url},
    browser:browserProof.state,square:squareProof.state,workflowIdentityQualified:false,liveProductionAuthorized:false};
}
