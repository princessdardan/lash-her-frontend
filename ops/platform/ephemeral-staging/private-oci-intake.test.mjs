import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import { join } from "node:path";
import { importPrivateImagePins, validatePrivateImagePins } from "./private-oci-intake.mjs";

const names={gateway:"gateway",frontendMigration:"frontend-migration",courseRuntime:"course-runtime",
  courseMigration:"course-migration",communityRuntime:"community-runtime",communityMigration:"community-migration"};
const hash=bytes=>"sha256:"+createHash("sha256").update(bytes).digest("hex");
const now=Date.parse("2030-01-01T00:00:00.000Z");
const settings={account:"123456789012",region:"us-east-1",bucket:"lash-her-ephemeral-stage-synthetic"};
function fixture() {
  const blobs=new Map(), archives=new Map();
  function add(data) {
    const bytes=Buffer.from(JSON.stringify(data));
    const digest=hash(bytes);
    blobs.set(digest,bytes);
    return digest;
  }
  function row(key,lane) {
    const kind=lane==="historical" || ["gateway","frontendMigration"].includes(key) ? "platform" : "private";
    const configDigest=add({os:"linux",architecture:"amd64",fixture:`${key}/${lane}`});
    const manifestDigest=add({schemaVersion:2,config:{digest:configDigest}});
    const indexDigest=add({schemaVersion:2,manifests:[{ digest:manifestDigest,platform:{os:"linux",architecture:"amd64"} },
      {digest:"sha256:"+"b".repeat(64),platform:{os:"unknown",architecture:"unknown"}}]});
    const bytes=Buffer.from(`Archive fixture ${key}/${lane}`);
    const archiveSha256=hash(bytes);
    const versionId=`fixture.${key}.${lane}`;
    archives.set(versionId,bytes);
    return {image:`ghcr.io/princessdardan/lash-her-${kind}-${names[key]}@${indexDigest}`,
      indexDigest,manifestDigest,configDigest,archiveSha256,size:bytes.length,versionId};
  }
  const current=Object.fromEntries(Object.keys(names).map(key=>[key,row(key,"current")]));
  const historical=Object.fromEntries(["gateway","courseRuntime","communityRuntime"].map(key=>[key,row(key,"historical")]));
  const plan={releaseId:"p1-123-1",launchNonce:"a".repeat(32),candidateSha256:"c".repeat(64),
    expiresAt:new Date(now+3_600_000).toISOString()};
  return {plan,receipt:{mode:"private-v4-ec2-image-intake-v1",...plan,current,historical},
    artifacts:Object.fromEntries(Object.entries(current).map(([key,pin])=>[key,{image:pin.image}])),blobs,archives};
}

function executor(fixtures, calls, options={}) {
  const all=[...Object.values(fixtures.receipt.current),...Object.values(fixtures.receipt.historical)];
  return (program,args) => {
    calls.push([program,...args]);
    if (program.endsWith("/aws")) {
      const version=args[args.indexOf("--version-id")+1];
      const pin=all.find(item=>item.versionId===version);
      assert.ok(pin);
      assert.equal(args[args.indexOf("--expected-bucket-owner")+1],settings.account);
      assert.equal(args[args.indexOf("--key")+1],`bootstrap/${fixtures.plan.releaseId}/${fixtures.plan.launchNonce}/${pin.archiveSha256.slice(7)}.tar`);
      assert.ok(!args.includes("put-object"));
      if (args.includes("get-object")) writeFileSync(args.at(-1),options.archive ?? fixtures.archives.get(version));
      return JSON.stringify({VersionId:options.version ?? version,ContentLength:pin.size,ServerSideEncryption:"AES256"});
    }
    if (args.includes("get")) return fixtures.blobs.get(args.at(-1));
    if (args.includes("ls")) return options.existing ?? "";
    if (args.includes("import")) return "";
    assert.equal(program,"/usr/local/bin/docker");
    const pin=all.find(item=>item.image===args.at(-1));
    assert.ok(pin);
    const digest=args.includes("--platform") ? pin.manifestDigest : pin.indexDigest;
    return JSON.stringify([{Id:digest,Descriptor:{digest:options.descriptor ?? digest},Os:"linux",Architecture:"amd64",
      RepoDigests:[pin.image]}]);
  };
}

test("versioned nine-image transfer uses immutable owner-scoped S3 and digest-only Docker imports", t => {
  const directory=mkdtempSync(join(tmpdir(),"ec2-intake-"));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const fixtures=fixture(), calls=[];
  importPrivateImagePins({...fixtures,directory,settings,execute:executor(fixtures,calls),now:()=>now});
  assert.equal(calls.filter(row=>row.includes("get-object")).length,9);
  assert.equal(calls.filter(row=>row.includes("import")).length,9);
  assert.ok(calls.filter(row=>row.includes("import")).every(row=>row.includes("--no-unpack")));
  assert.ok(!calls.some(row=>row.includes("pull") || row.includes("tag")));
});

test("wrong launch, namespace, digest, version, archive or selected platform fail closed", t => {
  const fixtures=fixture();
  for (const edit of [
    input=>input.launchNonce="d".repeat(32),
    input=>input.current.courseRuntime.image=input.historical.courseRuntime.image,
    input=>delete input.current.courseRuntime,
    input=>input.current.courseRuntime.versionId="null",
    input=>input.historical.gateway.size=10*1024**3,
  ]) {
    const receipt=structuredClone(fixtures.receipt);
    edit(receipt);
    assert.throws(()=>validatePrivateImagePins(receipt,fixtures.plan,fixtures.artifacts,now));
  }
  for (const options of [{version:"another"},{archive:Buffer.alloc(fixtures.receipt.current.gateway.size,0)},
    {descriptor:"sha256:"+"e".repeat(64)},{existing:fixtures.receipt.current.gateway.image}]) {
    const directory=mkdtempSync(join(tmpdir(),"ec2-intake-negative-"));
    t.after(()=>rmSync(directory,{recursive:true,force:true}));
    const calls=[];
    assert.throws(()=>importPrivateImagePins({...fixtures,directory,settings,execute:executor(fixtures,calls,options),now:()=>now}));
    assert.equal(calls.filter(row=>row.includes("import")).length,options.descriptor ? 1 : 0);
  }
});
