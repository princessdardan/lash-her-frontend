import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { dirname, join } from "node:path";
import { ARTIFACT_COMPONENTS } from "../../ops/platform/artifact-build-inputs.mjs";
import { validatePrivateImagePins } from "../../ops/platform/ephemeral-staging/private-oci-intake.mjs";
import { academyArchive, academySourcePins, checkAcademyArchivePin } from "../../ops/platform/ephemeral-staging/academy-browser.mjs";

const hostFiles = [
  "ops/gateway/routes.json",
  "ops/platform/compose.yaml",
  "ops/platform/configuration.mjs",
  "ops/platform/phase2-harness-profile.mjs",
  "ops/platform/harness/owned-image-migrate.mjs",
  "ops/platform/ephemeral-staging/host.mjs",
  "ops/platform/ephemeral-staging/private-oci-intake.mjs",
  "scripts/release-qualification/private-ec2-host-rollback.mjs",
  "ops/platform/ephemeral-staging/frontend-fixture.mjs",
  "ops/platform/ephemeral-staging/native-migration.mjs",
  "ops/platform/ephemeral-staging/native-operator-custody.mjs",
  "ops/platform/ephemeral-staging/native-operator-storage.mjs",
];

function git(root, args) {
  return execFileSync("git", ["-C",root,...args],{stdio:["ignore","pipe","ignore"],timeout:10_000,maxBuffer:524_288});
}

export function createPrivateEc2BootstrapPacket({
  approvedOperatorRoot, approvedOperatorRevision, candidateBytes, settings, plan, host, receipt, clientRequest, directory, academy, now = Date.now(),
}) {
  assert.match(approvedOperatorRevision,/^[a-f0-9]{40}$/u);
  assert.equal(git(approvedOperatorRoot,["rev-parse","HEAD"]).toString().trim(),approvedOperatorRevision);
  assert.equal(git(approvedOperatorRoot,["status","--porcelain"]).length,0);
  assert.ok(Buffer.isBuffer(candidateBytes) && candidateBytes.length > 0 && candidateBytes.length <= 262_144);
  assert.equal(createHash("sha256").update(candidateBytes).digest("hex"),plan.candidateSha256);
  const candidate=JSON.parse(candidateBytes);
  assert.equal(candidate.version,4);
  assert.equal(candidate.artifactRegistryProfile,"private-api-v1");
  assert.equal(candidate.releaseId,plan.releaseId);
  assert.equal(candidate.approval?.state,"pending");
  assert.equal(candidate.approval?.environment,"staging");
  assert.equal(candidate.approval?.releaseId,plan.releaseId);
  assert.equal(candidate.integration?.state,"passed");
  assert.match(host.instanceId,/^i-[a-f0-9]{17}$/u);
  assert.ok(isIPv4(host.gatewayIp));
  assert.ok(typeof clientRequest==="string" && clientRequest.length<=4096 &&
    /^-----BEGIN CERTIFICATE REQUEST-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE REQUEST-----\n?$/u.test(clientRequest));
  const artifacts=Object.fromEntries(ARTIFACT_COMPONENTS.map(({key,source})=>[key,{
    image:candidate.artifacts[key].image,source:candidate.artifacts[key].producer.sourceCommit,
    sourceRepository:candidate.sources[source].repository,
  }]));
  validatePrivateImagePins(receipt,plan,artifacts,now);
  const {frontendMigration}=candidate;
  for (const hash of [frontendMigration.sqlArtifactSha256,frontendMigration.schemaBaselines[18]]) {
    assert.match(hash,/^(?!0{64}$)[a-f0-9]{64}$/u);
  }
  const input={...plan,frontendCommit:candidate.sources.frontend.commit,gatewayIp:host.gatewayIp,artifacts,clientRequest,
    acceptance:true,nativeMigrations:true,nativeOperators:false,privateOci:receipt,
    privateNativeFrontend:{sqlArtifactSha256:frontendMigration.sqlArtifactSha256,schemaBaselineSha256:frontendMigration.schemaBaselines[18]},
    acceptanceSigning:{learner:randomBytes(32).toString("hex"),member:randomBytes(32).toString("hex")},
    settings:Object.fromEntries(["vercelTeamSlug","vercelProjectSlug","vercelTeamId","vercelProjectId"].map(name=>[name,settings[name]]))};
  const root=join(directory,"source");
  mkdirSync(directory,{mode:0o700});
  const files = [...hostFiles];
  if (academy) {
    checkAcademyArchivePin(academy.pin, plan.candidateSha256, academySourcePins(candidate));
    files.push("ops/platform/ephemeral-staging/academy-browser.mjs");
    copyFileSync(academy.path, join(directory, academyArchive), constants.COPYFILE_EXCL);
    input.academyBrowser = academy.pin;
  }
  for (const file of files) {
    const path=join(root,file);
    mkdirSync(dirname(path),{recursive:true,mode:0o700});
    writeFileSync(path,git(approvedOperatorRoot,["show",`${approvedOperatorRevision}:${file}`]),{flag:"wx",mode:0o644});
  }
  writeFileSync(join(directory,"host-input.json"),JSON.stringify(input),{flag:"wx",mode:0o600});
  const packet=join(directory,"bootstrap.tar");
  writeFileSync(packet,"",{flag:"wx",mode:0o600});
  const mac=process.platform==="darwin" ? ["--no-mac-metadata","--no-xattrs"] : [];
  execFileSync("tar",["--format=ustar",...mac,"-cf",packet,"-C",directory,"source","host-input.json", ...(academy ? [academyArchive] : [])],
    {env:{PATH:process.env.PATH,COPYFILE_DISABLE:"1"},stdio:"ignore",timeout:academy ? 180_000 : 20_000});
  return {packet,input};
}
