import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACT_COMPONENTS, isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { validatePrivateImagePins } from "../../ops/platform/ephemeral-staging/private-oci-intake.mjs";
import { verifyOfflinePrivateRollback } from "./private-image-evidence.mjs";
import { verifyCompletedPrivateQualification } from "./private-candidate-qualification.mjs";
import { verifyCurrentPrivateStagingDelivery, verifyPrivateOciLayout } from "./private-staging-delivery.mjs";

const digest = /^sha256:[a-f0-9]{64}$/u;
const maxBytes = 3 * 1024 ** 3;

function smallJson(path, limit = 1_000_000) {
  const info = lstatSync(path);
  assert.ok(info.isFile() && info.size > 0 && info.size <= limit && info.nlink === 1);
  return JSON.parse(readFileSync(path));
}

async function filePin(path) {
  const info=lstatSync(path);
  assert.ok(info.isFile() && info.size>0 && info.size<=maxBytes && info.nlink===1);
  const hasher=createHash("sha256");
  let size=0;
  for await (const bytes of createReadStream(path)) {
    size+=bytes.length;
    assert.ok(size<=info.size);
    hasher.update(bytes);
  }
  assert.equal(size,info.size);
  return {archiveSha256:"sha256:"+hasher.digest("hex"),size};
}

export async function preparePrivateEc2Archive({ layout, image, output, scratch }) {
  const indexDigest=image.split("@")[1];
  verifyPrivateOciLayout(layout,indexDigest);
  const top=smallJson(join(layout,"index.json"),32768);
  const selected=top.manifests.find(row=>row.digest===indexDigest);
  const index=smallJson(join(layout,"blobs","sha256",indexDigest.slice(7)));
  const native=index.manifests.filter(row=>row.platform?.os==="linux" && row.platform?.architecture==="amd64");
  assert.equal(native.length,1);
  const manifestDigest=native[0].digest;
  const manifest=smallJson(join(layout,"blobs","sha256",manifestDigest.slice(7)));
  const configDigest=manifest.config.digest;
  assert.ok([indexDigest,manifestDigest,configDigest].every(isArtifactDigest));
  const config=smallJson(join(layout,"blobs","sha256",configDigest.slice(7)));
  assert.equal(config.os,"linux");
  assert.equal(config.architecture,"amd64");
  mkdirSync(scratch,{mode:0o700});
  writeFileSync(join(scratch,"oci-layout"),JSON.stringify({imageLayoutVersion:"1.0.0"}),{mode:0o600,flag:"wx"});
  writeFileSync(join(scratch,"index.json"),JSON.stringify({schemaVersion:2,manifests:[
    {mediaType:selected.mediaType,digest:indexDigest,size:selected.size},
  ]}),{mode:0o600,flag:"wx"});
  const blobs=readdirSync(join(layout,"blobs","sha256")).sort();
  assert.ok(blobs.every(blob=>/^[a-f0-9]{64}$/u.test(blob)));
  const mac=process.platform==="darwin" ? ["--no-mac-metadata","--no-xattrs"] : [];
  writeFileSync(output,"",{mode:0o600,flag:"wx"});
  execFileSync("tar",["--format=ustar",...mac,"-cf",output,"-C",scratch,"oci-layout","index.json",
    "-C",layout,...blobs.map(blob=>"blobs/sha256/"+blob)],{env:{PATH:process.env.PATH,COPYFILE_DISABLE:"1"},
    timeout:90_000,stdio:"ignore"});
  verifyPrivateOciLayout(layout,indexDigest);
  return {image,indexDigest,manifestDigest,configDigest,...await filePin(output)};
}

export async function preparePrivateEc2Delivery({ current, previous, compatibilityFile, compatibilityBundle, compatibilityHash,
  trust, layouts, historicalLayouts, api, output, now = Date.now }) {
  const recheck = async () => {
    const delivery=await verifyCurrentPrivateStagingDelivery({manifest:{...current,trust},layouts,api});
    const source=smallJson(current.file,262_144);
    const qualification=await verifyCompletedPrivateQualification(api,source.qualificationWorkflow);
    const expiresAt=new Date(Date.parse(qualification.completedAt)+3*3600_000).toISOString();
    assert.ok(Date.parse(expiresAt)>now()+10*60_000,"Fresh private qualification required");
    return {delivery,qualification,expiresAt};
  };
  const original=await recheck();
  const rollback=verifyOfflinePrivateRollback({current,previous,compatibilityFile,compatibilityBundle,compatibilityHash,trust});
  assert.equal(rollback.currentManifestSha256,original.delivery.candidateSha256);
  const candidate=smallJson(current.file,262_144);
  assert.equal(candidate.version,4);
  assert.equal(candidate.qualificationWorkflow.runId,original.qualification.runId);
  const releases={
    current:Object.fromEntries(ARTIFACT_COMPONENTS.map(({key,local})=>[key,
      {local,layout:join(layouts,local),image:candidate.artifacts[key].image}])),
    historical:Object.fromEntries(ARTIFACT_COMPONENTS.filter(row=>Object.hasOwn(rollback.rollbackImages,row.key))
      .map(({key,local})=>[key,{local,layout:historicalLayouts[key],image:rollback.rollbackImages[key]}])),
  };
  assert.equal(Object.keys(releases.historical).length,3);
  const packed={current:{},historical:{}};
  mkdirSync(output,{mode:0o700});
  for (const [lane,rows] of Object.entries(releases)) {
    for (const [key,{local,layout,image}] of Object.entries(rows)) {
      const name=`${lane}-${local}.oci.tar`;
      packed[lane][key]={archive:name,...await preparePrivateEc2Archive({layout,image,
        output:join(output,name),scratch:join(output,`${lane}-${local}.index`)})};
    }
  }
  const total=Object.values(packed).flatMap(Object.values).reduce((sum,row)=>sum+row.size,0);
  assert.ok(total>0 && total<=maxBytes);
  assert.deepEqual(await recheck(),original);
  const packet={mode:"prepared-private-v4-ec2-oci",liveAuthorized:false,releaseId:candidate.releaseId,
    candidateSha256:original.delivery.candidateSha256,qualification:original.qualification,
    sources:candidate.sources,expiresAt:original.expiresAt,...packed};
  writeFileSync(join(output,"prepared-ec2-oci.json"),JSON.stringify(packet)+"\n",{mode:0o600,flag:"wx"});
  return packet;
}

// The caller must have reverified the exact current evidence and be in an
// approved release scope before invoking this function. No registry access.
export async function uploadPrivateEc2Archives({ aws, settings, plan, preparedBytes, expectedSha256, artifacts, directory,
  assertFresh, now = Date.now }) {
  const prepared = readPreparedPrivateEc2Delivery(preparedBytes,expectedSha256);
  assert.equal(prepared.releaseId,plan.releaseId);
  assert.equal(prepared.candidateSha256,"sha256:"+plan.candidateSha256);
  assert.ok(Date.parse(plan.expiresAt)>now()+60_000 && Date.parse(plan.expiresAt)<=Date.parse(prepared.expiresAt));
  const receipt={mode:"private-v4-ec2-image-intake-v1",releaseId:plan.releaseId,launchNonce:plan.launchNonce,
    candidateSha256:plan.candidateSha256,expiresAt:plan.expiresAt,current:{},historical:{}};
  const prospective={...receipt};
  for (const lane of ["current","historical"]) {
    prospective[lane]=Object.fromEntries(Object.entries(prepared[lane]).map(([key,{archive,...pin}])=>
      [key,{...pin,versionId:"pending-upload"}]));
  }
  validatePrivateImagePins(prospective,plan,artifacts,now());
  const versions=new Map();
  for (const lane of ["current","historical"]) {
    for (const [key,{archive,...pin}] of Object.entries(prepared[lane])) {
      assert.match(archive,new RegExp(`^${lane}-[a-z-]+\\.oci\\.tar$`,"u"));
      assert.match(pin.archiveSha256,digest);
      const path=join(directory,archive);
      assert.deepEqual(await filePin(path),{archiveSha256:pin.archiveSha256,size:pin.size});
      let versionId=versions.get(pin.archiveSha256);
      if (versionId===undefined) {
        await assertFresh();
        const checksum=Buffer.from(pin.archiveSha256.slice(7),"hex").toString("base64");
        const put=await aws("s3api","put-object",["--bucket",settings.bucket,"--expected-bucket-owner",settings.account,
          "--key",`bootstrap/${plan.releaseId}/${plan.launchNonce}/${pin.archiveSha256.slice(7)}.tar`,"--body",path,"--if-none-match","*",
          "--server-side-encryption","AES256","--checksum-sha256",checksum]);
        assert.ok(typeof put.VersionId==="string" && put.VersionId!=="null" && put.VersionId.length<=1024);
        assert.equal(put.ServerSideEncryption,"AES256");
        assert.equal(put.ChecksumSHA256,checksum);
        versionId=put.VersionId;
        versions.set(pin.archiveSha256,versionId);
      }
      receipt[lane][key]={...pin,versionId};
    }
  }
  await assertFresh();
  return receipt;
}


export function readPreparedPrivateEc2Delivery(bytes, expectedSha256) {
  assert.ok(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= 64_000);
  assert.match(expectedSha256,digest);
  assert.equal("sha256:"+createHash("sha256").update(bytes).digest("hex"),expectedSha256);
  const record=JSON.parse(bytes);
  assert.equal(record.mode,"prepared-private-v4-ec2-oci");
  assert.equal(record.liveAuthorized,false);
  return record;
}
