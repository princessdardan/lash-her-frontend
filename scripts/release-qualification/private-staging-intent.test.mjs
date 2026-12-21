import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { claimUpload } from "../../ops/platform/ephemeral-staging/vercel-intent.mjs";
import { privateStagingIntentStore, privateLaunchIntentStore } from "./private-staging-intent.mjs";

test("one exclusive intent survives recovery and ambiguous storage errors cannot authorize a new upload", async t => {
  const directory = mkdtempSync(join(tmpdir(),"staging-store-"));
  t.after(() => rmSync(directory,{recursive:true,force:true}));
  const scope = { releaseId: "p1-123-1", launchNonce: "e".repeat(32) };
  const settings = { region: "us-east-1", account: "123456789012", bucket: "lash-her-ephemeral-stage-fixture" };
  let key = `vercel-intent/${scope.releaseId}/${scope.launchNonce}.json`;
  const ETag = '"' + "9".repeat(32) + '"';
  let data, meta, truncated = false, denied = false;
  const aws = async (service, op, args, tolerate) => {
    const arg = k => args[args.indexOf(k)+1];
    assert.equal(service,"s3api");
    assert.equal(arg("--expected-bucket-owner"), settings.account);
    assert.equal(arg("--bucket"),settings.bucket);
    if (op === "list-objects-v2") {
      assert.equal(arg("--prefix"),key);
      if (denied) throw new Error("unavailable");
      return { IsTruncated: truncated, KeyCount: data ? 1 : 0, Contents: data ? [{Key:key,Size:data.length,ETag}] : [] };
    }
    assert.equal(arg("--key"),key);
    if (op === "put-object") {
      assert.equal(arg("--if-none-match"),"*");
      assert.equal(tolerate("(AccessDenied)"),false);
      if (data && tolerate("(PreconditionFailed)")) return null;
      data = readFileSync(arg("--body"));
      meta = { VersionId:"version-1", ServerSideEncryption:"AES256", ChecksumSHA256:arg("--checksum-sha256") };
      return meta;
    }
    assert.equal(op, "get-object");
    assert.equal(arg("--if-match"), ETag);
    writeFileSync(args.at(-1), data);
    return {...meta, ContentLength:data.length, ETag};
  };
  const store = () => privateStagingIntentStore({aws,settings,scope,directory});
  const binding = { ...scope, version:1, teamId:"team_abc", projectId:"prj_abc", region:"iad1",
    buildReceiptSha256:"sha256:"+"a".repeat(64), runtimeSha256:"sha256:"+"b".repeat(64) };
  const record = { ...binding, startedAt:Date.now(),uploadId:"c".repeat(48) };
  assert.equal(await store().read(key),null);
  await assert.rejects(store().read(key+"1"));
  await assert.rejects(store().create(key,{oversize:"x".repeat(4097)}));
  await assert.rejects(store().create(key,{...record,extra:"unapproved"}));
  await assert.rejects(store().create(key,{...record,releaseId:"p1-456-1"}));
  assert.equal(await store().create(key,record),true);
  assert.equal(await store().create(key,record),false);
  assert.deepEqual(await store().read(key),record);
  truncated = true;
  await assert.rejects(store().read(key));
  truncated = false;
  denied = true;
  await assert.rejects(store().read(key),/unavailable/u);
  denied = false;
  meta.ChecksumSHA256 = "invalid";
  await assert.rejects(store().read(key));
  data = undefined;
  const first = await claimUpload(store(), binding, 0);
  assert.equal(first.created, true);
  assert.deepEqual(await claimUpload(store(), binding, 1), {...first,created:false});
  await assert.rejects(claimUpload(store(), {...binding, runtimeSha256:"sha256:"+"a".repeat(64)}, 1));
  key = "launch-intent/" + scope.releaseId + ".json";
  data = undefined;
  const launch = privateLaunchIntentStore({releaseId:scope.releaseId, settings, aws, directory});
  const claim = {version:1, ...scope, launchBy:"2026-12-21T18:00:00Z", tuple:"sha256:"+"a".repeat(64),
    sealedDigest:"sha256:"+"b".repeat(64),candidateSha256:"sha256:"+"c".repeat(64)};
  assert.equal(await launch.create(key,claim),true);
  assert.equal(await launch.create(key,{...claim,launchNonce:"d".repeat(32)}),false);
  assert.deepEqual(await launch.read(key),claim);
  assert.deepEqual(readdirSync(directory),[]);
});
