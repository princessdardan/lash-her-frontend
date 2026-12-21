import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { isReleaseId } from "../../ops/platform/ephemeral-staging/policy.mjs";

const checksum = bytes => createHash("sha256").update(bytes).digest("base64");
const safeVersion = value => typeof value === "string" && value !== "null" && /^[a-zA-Z0-9._+/=-]{1,1024}$/u.test(value);

// Both stores use conditional creation. Launch identity is independent of
// the random nonce, while the later upload belongs only to that launch.
export function privateLaunchIntentStore({ releaseId, ...options }) {
  assert.match(releaseId, /^p1-[1-9][0-9]{0,19}-1$/u);
  const key = `launch-intent/${releaseId}.json`;
  function validate(record) {
    assert.deepEqual(Object.keys(record).sort(), ["candidateSha256","launchBy","launchNonce","releaseId","sealedDigest","tuple","version"]);
    assert.equal(record.version, 1);
    assert.equal(record.releaseId, releaseId);
    assert.match(record.launchNonce, /^(?!0{32}$)[a-f0-9]{32}$/u);
    assert.match(record.launchBy, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u);
    for (const value of [record.candidateSha256, record.tuple, record.sealedDigest]) {
      assert.match(value, /^sha256:[a-f0-9]{64}$/u);
    }
  }
  return scopedStore(options, key, validate);
}

export function privateStagingIntentStore({ scope, ...options }) {
  assert.ok(isReleaseId(scope.releaseId) && scope.releaseId.endsWith("-1"));
  assert.match(scope.launchNonce, /^(?!0{32}$)[a-f0-9]{32}$/u);
  const key = `vercel-intent/${scope.releaseId}/${scope.launchNonce}.json`;
  function validate(record) {
    assert.equal(Object.getPrototypeOf(record), Object.prototype);
    assert.deepEqual(Object.keys(record).sort(), ["buildReceiptSha256", "launchNonce", "projectId", "region", "releaseId",
      "runtimeSha256", "startedAt", "teamId", "uploadId", "version"], "Only an upload intent may be stored");
    assert.equal(record.version, 1);
    assert.equal(record.releaseId, scope.releaseId);
    assert.equal(record.launchNonce, scope.launchNonce);
    assert.match(record.teamId, /^team_[A-Za-z0-9]+$/u);
    assert.match(record.projectId, /^prj_[A-Za-z0-9]+$/u);
    assert.match(record.region, /^[a-z]{3}[1-9][0-9]?$/u);
    assert.match(record.buildReceiptSha256, /^sha256:[a-f0-9]{64}$/u);
    assert.match(record.runtimeSha256, /^sha256:[a-f0-9]{64}$/u);
    assert.match(record.uploadId, /^[0-9a-f]{48}$/u);
    assert.ok(Number.isSafeInteger(record.startedAt) && record.startedAt > 0);
  }
  return scopedStore(options, key, validate);
}

function scopedStore({ aws, settings, directory }, key, validate) {
  assert.equal(settings.region, "us-east-1");
  assert.match(settings.account, /^[0-9]{12}$/u);
  assert.match(settings.bucket, /^lash-her-ephemeral-stage-[a-z0-9-]{6,38}$/u);
  const common = ["--bucket", settings.bucket, "--expected-bucket-owner", settings.account];
  async function withFile(name, work) {
    assert.equal(name, key, "Staging intent scope mismatch");
    const root = mkdtempSync(join(directory, "intent-"));
    try { return await work(join(root, "intent.json")); }
    finally { rmSync(root, {recursive: true, force: true}); }
  }
  return {
    read: name => withFile(name, async file => {
      // A 403, truncated listing, prefix collision or read error is never absence.
      const listing = await aws("s3api", "list-objects-v2", [...common, "--prefix", key, "--max-keys", "1", "--no-paginate"]);
      assert.equal(listing.IsTruncated, false);
      if (listing.KeyCount === 0 && !listing.Contents?.length) return null;
      assert.ok(listing.KeyCount === 1 && listing.Contents?.length === 1 && listing.Contents[0].Key === key);
      const { ETag, Size } = listing.Contents[0];
      assert.match(ETag, /^"[a-f0-9]{32}"$/u);
      assert.ok(Number.isSafeInteger(Size) && Size > 0 && Size <= 4096);
      const result = await aws("s3api", "get-object", [...common, "--key", key, "--if-match", ETag,
        "--checksum-mode", "ENABLED", file]);
      assert.ok(safeVersion(result.VersionId) && result.ETag === ETag && result.ContentLength === Size &&
        result.ServerSideEncryption === "AES256" && lstatSync(file).isFile());
      const bytes = readFileSync(file);
      assert.ok(bytes.length === Size && checksum(bytes) === result.ChecksumSHA256);
      const record = JSON.parse(bytes);
      validate(record);
      return record;
    }),
    create: (name, record) => withFile(name, async file => {
      validate(record);
      const bytes = Buffer.from(JSON.stringify(record));
      assert.ok(bytes.length <= 4096);
      assert.deepEqual(JSON.parse(bytes), record);
      writeFileSync(file, bytes, {mode: 0o600, flag: "wx"});
      const result = await aws("s3api", "put-object", [...common, "--key", key, "--body", file,
        "--checksum-sha256", checksum(bytes), "--server-side-encryption", "AES256", "--if-none-match", "*"],
      stderr => /\(PreconditionFailed\)/u.test(stderr));
      if (result === null) return false;
      assert.ok(safeVersion(result.VersionId) && result.ChecksumSHA256 === checksum(bytes) &&
        result.ServerSideEncryption === "AES256");
      return true;
    }),
  };
}
