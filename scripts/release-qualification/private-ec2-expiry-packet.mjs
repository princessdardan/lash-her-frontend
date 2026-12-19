import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

const sources = [
  "scripts/release-qualification/private-ec2-expiry.mjs",
  "ops/platform/ephemeral-staging/cloud.mjs",
  "ops/platform/ephemeral-staging/ec2-toolchain.mjs",
  "ops/platform/ephemeral-staging/policy.mjs",
  "ops/platform/source-policy.mjs",
  "src/lib/env/application-environment.mjs",
];

export function createPrivateExpiryPacket({ checkout, approvedRevision, directory }) {
  assert.match(approvedRevision,/^[a-f0-9]{40}$/u);
  assert.ok(isAbsolute(directory));
  const git = args=>execFileSync("git",["-C",checkout,...args],{
    timeout:10_000,maxBuffer:524_288,stdio:["ignore","pipe","ignore"],
  });
  assert.equal(git(["rev-parse","HEAD"]).toString("utf8").trim(),approvedRevision);
  assert.equal(git(["status","--porcelain"]).length,0);
  mkdirSync(directory,{mode:0o700});
  const source=join(directory,"source");
  for (const path of sources) {
    const output=join(source,path);
    mkdirSync(dirname(output),{recursive:true,mode:0o700});
    writeFileSync(output,git(["show",`${approvedRevision}:${path}`]),{mode:0o600,flag:"wx"});
    chmodSync(output,0o644);
  }
  const packet=join(directory,"private-ec2-expiry.zip");
  execFileSync("zip",["-X","-q",packet,...sources],{cwd:source,timeout:15_000,stdio:"ignore"});
  const bytes=readFileSync(packet);
  assert.ok(bytes.length>0 && bytes.length<1_000_000);
  return { packet, size:bytes.length, codeSha256:createHash("sha256").update(bytes).digest("hex") };
}
