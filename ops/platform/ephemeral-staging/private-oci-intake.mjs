import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

const owner = "ghcr.io/princessdardan";
const digestPattern = /^sha256:(?!0{64}$)[a-f0-9]{64}$/u;
const sizeLimit = 3 * 1024 ** 3;
const names = Object.freeze({
  gateway: "gateway", frontendMigration: "frontend-migration", courseRuntime: "course-runtime",
  courseMigration: "course-migration", communityRuntime: "community-runtime", communityMigration: "community-migration",
});
const historicalIdentities = ["communityRuntime", "courseRuntime", "gateway"];
const docker = "/usr/local/bin/docker";
const ctr = "/usr/local/bin/ctr";
const endpoint = "unix:///var/run/docker.sock";
const ctrScope = ["--address", "/run/containerd/containerd.sock", "--namespace", "moby"];

const isDigest = value => typeof value === "string" && digestPattern.test(value);

function exactKeys(object, keys) {
  assert.ok(object !== null && typeof object === "object" && !Array.isArray(object));
  assert.deepEqual(Object.keys(object).sort(), [...keys].sort());
}

export function validatePrivateImagePins(receipt, plan, artifacts, now = Date.now()) {
  exactKeys(receipt, ["mode","releaseId","launchNonce","candidateSha256","expiresAt","current","historical"]);
  assert.equal(receipt.mode, "private-v4-ec2-image-intake-v1");
  assert.match(receipt.releaseId,/^p1-[1-9][0-9]{0,19}-1$/u);
  assert.match(receipt.launchNonce,/^(?!0{32}$)[a-f0-9]{32}$/u);
  for (const field of ["releaseId","launchNonce","candidateSha256","expiresAt"]) assert.equal(receipt[field], plan[field]);
  assert.ok(isDigest("sha256:" + receipt.candidateSha256));
  assert.ok(Date.parse(receipt.expiresAt) > now + 60_000 && Date.parse(receipt.expiresAt) <= now + 2 * 3600_000);
  exactKeys(artifacts, Object.keys(names));
  exactKeys(receipt.current, Object.keys(names));
  exactKeys(receipt.historical, historicalIdentities);
  let totalBytes = 0;
  for (const [lane, images] of [["current",receipt.current],["historical",receipt.historical]]) {
    for (const [key,value] of Object.entries(images)) {
      exactKeys(value,["image","indexDigest","manifestDigest","configDigest","archiveSha256","size","versionId"]);
      const kind = lane === "current" && !["gateway","frontendMigration"].includes(key) ? "private" : "platform";
      const expected = `${owner}/lash-her-${kind}-${names[key]}`;
      assert.equal(value.image, `${expected}@${value.indexDigest}`);
      assert.ok([value.indexDigest,value.manifestDigest,value.configDigest,value.archiveSha256].every(isDigest));
      if (lane === "current") assert.equal(value.image, artifacts[key].image);
      assert.ok(typeof value.versionId === "string" && /^[a-zA-Z0-9._+/=-]{1,1024}$/u.test(value.versionId) && value.versionId !== "null");
      assert.ok(Number.isSafeInteger(value.size) && value.size > 0);
      totalBytes += value.size;
    }
  }
  assert.ok(totalBytes <= sizeLimit);
  return receipt;
}

export function inspectArchive(file, expected) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    assert.ok(before.isFile() && before.nlink === 1 && before.size === expected.size);
    const digest = createHash("sha256");
    const bytes = Buffer.alloc(128 * 1024);
    let length = 0;
    for (let count; (count = readSync(fd,bytes)) !== 0;) {
      length += count;
      assert.ok(length <= expected.size);
      digest.update(bytes.subarray(0,count));
    }
    assert.equal(length,expected.size);
    assert.equal("sha256:"+digest.digest("hex"),expected.archiveSha256);
    const after=fstatSync(fd);
    assert.equal(after.mtimeMs,before.mtimeMs);
    assert.equal(after.size,before.size);
  } finally { closeSync(fd); }
}

function content(execute, digest) {
  const bytes = execute(ctr,[...ctrScope,"content","get",digest],{encoding:"buffer",maxBuffer:1_000_000});
  assert.ok(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= 1_000_000);
  assert.equal("sha256:"+createHash("sha256").update(bytes).digest("hex"),digest);
  return JSON.parse(bytes);
}

export function verifyPrivateImageLoaded(execute, pin) {
  const index = content(execute,pin.indexDigest);
  assert.equal(index.schemaVersion,2);
  assert.equal(index.manifests?.length,2);
  const native = index.manifests.filter(row => row.platform?.os==="linux" && row.platform?.architecture==="amd64");
  assert.equal(native.length,1);
  assert.equal(native[0].digest,pin.manifestDigest);
  const manifest=content(execute,pin.manifestDigest);
  assert.equal(manifest.schemaVersion,2);
  assert.equal(manifest.config.digest,pin.configDigest);
  const config=content(execute,pin.configDigest);
  assert.equal(config.os,"linux");
  assert.equal(config.architecture,"amd64");
  for (const [args,digest] of [[[],pin.indexDigest],[["--platform","linux/amd64"],pin.manifestDigest]]) {
    const results=JSON.parse(execute(docker,["--host",endpoint,"image","inspect",...args,pin.image]));
    assert.equal(results.length,1);
    const [result]=results;
    assert.ok(result.Id===digest && result.Descriptor?.digest===digest && result.Os==="linux" &&
      result.Architecture==="amd64" && result.RepoDigests?.includes(pin.image));
  }
}

// Only invoked by the owned SSM bootstrap after the launch and independently
// fixed bootstrap packet have been validated. Registry credentials are absent.
export function importPrivateImagePins({ receipt, plan, settings, directory, artifacts, execute, now = Date.now }) {
  validatePrivateImagePins(receipt,plan,artifacts,now());
  const {account,region,bucket}=settings;
  assert.match(account,/^[0-9]{12}$/u);
  assert.match(region,/^[a-z]{2}-[a-z]+-[1-9][0-9]*$/u);
  assert.match(bucket,/^lash-her-ephemeral-stage-[a-z0-9-]{6,38}$/u);
  const runAws = (operation,args) => JSON.parse(execute("/usr/bin/aws",["--region",region,"--no-cli-pager",
    "--output","json","s3api",operation,"--bucket",bucket,"--expected-bucket-owner",account,...args],
    {timeout:180_000}));
  const refs = new Map();
  for (const [lane,images] of [["current",receipt.current],["historical",receipt.historical]]) {
    for (const [component,pin] of Object.entries(images)) {
      validateFresh(receipt,now());
      if (refs.has(pin.image)) {
        assert.deepEqual(refs.get(pin.image),pin);
        continue;
      }
      const archive=join(directory,`${lane}-${names[component]}.oci.tar`);
      const repository=pin.image.split("@")[0];
      const key=`bootstrap/${receipt.releaseId}/${receipt.launchNonce}/${pin.archiveSha256.slice(7)}.tar`;
      const identity=["--key",key,"--version-id",pin.versionId];
      const existing = execute(ctr,[...ctrScope,"images","ls","-q"]).trim().split("\n");
      assert.ok(!existing.includes(pin.image));
      const head=runAws("head-object",identity);
      assert.equal(head.VersionId,pin.versionId);
      assert.equal(head.ContentLength,pin.size);
      assert.equal(head.ServerSideEncryption,"AES256");
      const downloaded=runAws("get-object",[...identity,archive]);
      assert.equal(downloaded.VersionId,pin.versionId);
      assert.equal(downloaded.ContentLength,pin.size);
      assert.equal(downloaded.ServerSideEncryption,"AES256");
      inspectArchive(archive,pin);
      validateFresh(receipt,now());
      execute(ctr,[...ctrScope,"images","import","--local","--all-platforms","--digests","--no-unpack","--base-name",
        repository,archive],{timeout:180_000});
      verifyPrivateImageLoaded(execute,pin);
      refs.set(pin.image,pin);
    }
  }
  validateFresh(receipt,now());
}

function validateFresh(receipt, now) {
  assert.ok(Date.parse(receipt.expiresAt) > now + 60_000,"Private EC2 launch expired during intake");
}
