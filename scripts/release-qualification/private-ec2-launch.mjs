import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configureEphemeralHost, createEphemeralStack, templateHash, verifyAwsAccount,
  verifyPrivateExpiryAdmission } from "../../ops/platform/ephemeral-staging/cloud.mjs";
import { checkAcademyHostReceipt } from "../../ops/platform/ephemeral-staging/academy-browser.mjs";
import { privateEc2Template } from "../../ops/platform/ephemeral-staging/ec2-toolchain.mjs";
import { RELEASE_LIFETIME, creationPlan } from "../../ops/platform/ephemeral-staging/policy.mjs";
import { SOURCE_REPOSITORIES } from "../../ops/platform/source-policy.mjs";
import { bindPrivateControl } from "./private-ec2-control.mjs";
import { createPrivateExpiryPacket } from "./private-ec2-expiry-packet.mjs";
import { createPrivateEc2BootstrapPacket } from "./private-ec2-bootstrap.mjs";
import { readPreparedPrivateEc2Delivery, uploadPrivateEc2Archives } from "./private-ec2-delivery.mjs";
import { privateEc2WorkerRestart } from "./private-ec2-host-rollback.mjs";
import { verifyOfflinePrivateRollback } from "./private-image-evidence.mjs";
import { requireCurrentDeployableRevision } from "./release-source-authority.mjs";
import { verifyCurrentPrivateStagingDelivery, verifyRegisteredStagingCompletion } from "./private-staging-delivery.mjs";

export function privateEc2LaunchPlan({candidate, checked, nonce, reviewedTemplate, now = Date.now()}) {
  assert.match(nonce,/^(?!0{32}$)[a-f0-9]{32}$/u);
  assert.equal(candidate.qualificationWorkflow?.runId,checked.qualification.runId);
  assert.equal(candidate.qualificationWorkflow?.attempt,"1");
  assert.equal(checked.qualification.attempt,"1");
  const until=Date.parse(checked.qualification.completedAt)+3*3600_000;
  assert.ok(until-now>=RELEASE_LIFETIME,"Full two-hour private staging window required before provider writes");
  const plan=creationPlan(candidate.qualificationWorkflow,checked.candidateSha256.slice(7),templateHash(reviewedTemplate),new Date(Math.floor(now/1000)*1000));
  assert.equal(plan.releaseId,candidate.releaseId);
  return {...plan,launchNonce:nonce};
}

export function verifyPrivateEc2HostProof(receipt, plan, images) {
  assert.equal(receipt.launchNonce,plan.launchNonce);
  assert.equal(receipt.expiresAt,plan.expiresAt);
  const rollback=receipt.privateRollback;
  assert.equal(rollback?.version,1);
  assert.equal(rollback.state,"private-ec2-forward-historical-restore-passed");
  assert.match(rollback.fixtureSha256,/^sha256:(?!0{64}$)[a-f0-9]{64}$/u);
  assert.equal(rollback.historicalIngress,"closed");
  const components={"gateway":"gateway","course-api":"courseRuntime","community-api":"communityRuntime",
    "course-tls":"gateway","community-tls":"gateway"};
  const observed = new Set();
  for (const [round,lane] of [["before","current"],["historical","historical"],["restored","current"]]) {
    assert.deepEqual(Object.keys(rollback[round]).sort(),Object.keys(components).sort());
    for (const [service,component] of Object.entries(components)) {
      const item=rollback[round][service];
      assert.equal(item.image,images[lane][component].indexDigest);
      assert.equal(item.platform,images[lane][component].manifestDigest);
      assert.match(item.id,/^(?!0{64}$)[a-f0-9]{64}$/u);
      assert.ok(!observed.has(item.id) && Number.isFinite(Date.parse(item.startedAt)));
      observed.add(item.id);
    }
  }
  for (const service of Object.keys(components)) {
    assert.ok(Date.parse(rollback.before[service].startedAt)<Date.parse(rollback.historical[service].startedAt) &&
      Date.parse(rollback.historical[service].startedAt)<Date.parse(rollback.restored[service].startedAt));
  }
  assert.equal(receipt.acceptance?.workerRestartVerified,true);
  const restart=receipt.acceptance.privateWorkerRestart;
  assert.equal(restart.state,"private-ec2-worker-restart-verified");
  privateEc2WorkerRestart(restart.before,restart.after);
  for (const [service, prior] of Object.entries(restart.before)) {
    const selected=images.current[service === "community-worker" ? "communityRuntime" : "courseRuntime"];
    const current=restart.after[service];
    assert.equal(prior.image,selected.indexDigest);
    assert.equal(current.image,selected.indexDigest);
    assert.equal(prior.platform,selected.manifestDigest);
    assert.equal(current.platform,selected.manifestDigest);
    assert.ok(current.id!==prior.id && Date.parse(current.startedAt)>Date.parse(prior.startedAt));
  }
  assert.deepEqual([...receipt.acceptance.workers].sort(),["community-worker","course-export-cleanup","course-media",
    "course-publisher","course-snapshot"]);
  for (const service of ["frontend","course","community"]) {
    const migration=receipt.acceptance.migrations[service];
    assert.equal(migration.image,images.current[service+"Migration"].image);
    assert.ok(migration.native?.migrationLoginClosed===true && migration.native.runtimeRoleVerified===true &&
      migration.native.readOnlyPostflight===true && migration.native.serverMajor===18 && migration.applied>0);
  }
}

async function uploadToolchain({ aws, settings, plan, local }) {
  const digest=createHash("sha256");
  let size=0;
  for await (const bytes of createReadStream(local.packet)) {
    size+=bytes.length;
    assert.ok(size<=512*1024**2);
    digest.update(bytes);
  }
  assert.equal(digest.digest("hex"),local.sha256);
  assert.equal(size,local.size);
  const checksum=Buffer.from(local.sha256,"hex").toString("base64");
  const put=await aws("s3api","put-object",["--bucket",settings.bucket,"--expected-bucket-owner",settings.account,
    "--key",`bootstrap/${plan.releaseId}/${plan.launchNonce}/${local.sha256}.tar`,"--body",local.packet,"--if-none-match","*",
    "--server-side-encryption","AES256","--checksum-sha256",checksum]);
  assert.equal(put.ChecksumSHA256,checksum);
  assert.equal(put.ServerSideEncryption,"AES256");
  assert.match(put.VersionId,/^[a-zA-Z0-9._+/=-]{1,1024}$/u);
  assert.notEqual(put.VersionId,"null");
  return {sha256:local.sha256,versionId:put.VersionId};
}

// The read-only Course workflow never calls this provider entry point.
// Automatic launch requires a separate scoped controller, never manual targeting.
// It returns the owned host and private handoff facts. No production action or
// staging alias changes can be performed by this module.
export async function launchPrivateEc2Staging({
  aws, api, evidence, automatic, preparedBytes, expectedUploadManifestSha256, preparedDirectory, baseTemplate, installer, localToolchain, settings, expiryCodeSha256,
  approvedOperatorRoot, approvedOperatorRevision, approvedNonce, approvedLaunchBy, directory, now = Date.now, control, academy,
  checkpoint = () => {},
}) {
  if (automatic) {
    assert.ok(control?.controller && typeof control.aws === "function" && control.aws !== aws,
      "Independent automatic control authority required");
    assert.ok([approvedNonce, approvedLaunchBy, expiryCodeSha256].every(value => value === undefined),
      "Manual launch targeting refused");
  } else {
    assert.equal(control, undefined, "Manual qualification cannot retarget automatic staging");
    assert.equal(academy, undefined, "Academy acceptance requires automatic private staging custody");
  }
  mkdirSync(directory,{mode:0o700});
  const candidateBytes=readFileSync(evidence.current.file);
  assert.ok(candidateBytes.length > 0 && candidateBytes.length <= 262_144);
  const candidate=JSON.parse(candidateBytes);
  const requireEvidence = async () => {
    const delivery=await verifyCurrentPrivateStagingDelivery({manifest:{...evidence.current,trust:evidence.trust},
      layouts:evidence.layouts,api,automatic,now});
    return {qualification:delivery.qualification,candidateSha256:delivery.candidateSha256,custody:delivery.custody};
  };
  const prepared=readPreparedPrivateEc2Delivery(preparedBytes,expectedUploadManifestSha256);
  const checked=await requireEvidence();
  const rollback=verifyOfflinePrivateRollback(evidence);
  assert.equal(rollback.currentManifestSha256,checked.candidateSha256);
  assert.equal(prepared.releaseId,candidate.releaseId);
  assert.equal(prepared.candidateSha256,checked.candidateSha256);
  assert.deepEqual(prepared.qualification,checked.qualification);
  assert.deepEqual(prepared.sources,candidate.sources);
  assert.deepEqual(prepared.custody,checked.custody);
  for (const [name,value] of Object.entries(candidate.artifacts)) assert.equal(prepared.current[name].image,value.image);
  for (const [name,value] of Object.entries(rollback.rollbackImages)) assert.equal(prepared.historical[name].image,value);
  const template=privateEc2Template(baseTemplate,installer);
  if (automatic) {
    assert.equal(approvedOperatorRevision, candidate.sources.frontend.commit);
    const packet = createPrivateExpiryPacket({ checkout: approvedOperatorRoot, approvedRevision: approvedOperatorRevision,
      directory: join(directory, "expiry") });
    const bound = await bindPrivateControl({ aws: control.aws, controller: control.controller, settings, directory,
      candidate, qualification: checked.qualification, custody: checked.custody, candidateSha256: checked.candidateSha256, packet, now,
      checkpoint, fresh: async () => assert.deepEqual(await requireEvidence(), checked) });
    ({ approvedNonce, approvedLaunchBy, expiryCodeSha256 } = bound);
  }
  checkpoint("admit-private-ec2-launch");
  const plan=privateEc2LaunchPlan({candidate,checked,nonce:approvedNonce,reviewedTemplate:template,now:now()});
  const expiry={codeSha256:expiryCodeSha256,launchBy:approvedLaunchBy,qualificationExpiresAt:new Date(Date.parse(checked.qualification.completedAt)+3*3600_000).toISOString()};
  const templatePath=join(directory,"private-release-stack.json");
  writeFileSync(templatePath,JSON.stringify(template),{mode:0o600,flag:"wx"});
  const refs = async () => {
    assert.ok(Date.parse(plan.expiresAt)>now()+115*60_000,"Launch preparation exceeded five minutes");
    const heads=await Promise.all(Object.keys(SOURCE_REPOSITORIES).map(kind =>
      requireCurrentDeployableRevision(api,kind,candidate.sources[kind].commit)));
    assert.ok(heads.every(head=>head.protected===true), "Protected main required throughout launch");
    if (automatic) await verifyRegisteredStagingCompletion(candidate,automatic);
  };
  await verifyAwsAccount(aws,settings,"provision",true);
  await verifyPrivateExpiryAdmission({aws,settings,plan,directory,expiry});
  await refs();
  const toolchain=await uploadToolchain({aws,settings,plan,local:localToolchain});
  const receipt=await uploadPrivateEc2Archives({aws,settings,plan,preparedBytes,expectedSha256:expectedUploadManifestSha256,
    artifacts:candidate.artifacts,directory:preparedDirectory,now,assertFresh:refs});
  const fresh=async()=>{
    await refs();
    assert.deepEqual(await requireEvidence(),checked);
  };
  const host=await createEphemeralStack({aws,settings,plan,template:templatePath,directory,fresh,toolchain,expiry});
  checkpoint("verify-owned-ec2-host");
  const key=join(directory,"client-key.pem"), csr=join(directory,"client.csr");
  execFileSync("openssl",["req","-new","-newkey","rsa:2048","-nodes","-subj",`/CN=${plan.launchNonce}`,
    "-keyout",key,"-out",csr],{timeout:15_000,stdio:"ignore"});
  const bootstrap=createPrivateEc2BootstrapPacket({approvedOperatorRoot,approvedOperatorRevision,settings,plan,host,receipt,
    candidateBytes,clientRequest:readFileSync(csr,"utf8"),directory:join(directory,"bootstrap"),academy,now:now()});
  const hosted=await configureEphemeralHost({aws,settings,plan,host,packet:bootstrap.packet,toolchain,directory});
  verifyPrivateEc2HostProof(hosted,plan,receipt);
  if (academy) checkAcademyHostReceipt(hosted.academyBrowser, academy.pin);
  else assert.equal(hosted.academyBrowser, undefined);
  assert.deepEqual(await requireEvidence(),checked);
  return {state:"owned-private-ec2-host-verified",host,plan,hosted,clientKeyFile:key,
    acceptanceSigning:bootstrap.input.acceptanceSigning, ...(academy ? { academyBrowserPin: academy.pin } : {}), liveProductionAuthorized:false};
}
