import assert from "node:assert/strict";
import { appendFileSync, mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { stagingRead, stagingRunContext, verifyBuildInput } from "./private-staging-handoff.mjs";

try {
  const env = process.env;
  const context = stagingRunContext(env, "build");
  assert.ok(!["ACTIONS_ID_TOKEN_REQUEST_TOKEN", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
    "VERCEL_TOKEN", "PRIVATE_EC2_STAGING_VERCEL_BYPASS", "PRIVATE_EC2_STAGING_HANDOFF_KEY", "GH_TOKEN",
    "PRIVATE_QUALIFICATION_SOURCE_TOKEN"].some(name => env[name]), "Credential-free staging build required");
  const { RUNNER_TEMP: temp, STAGING_VERCEL_CLI: cli, GITHUB_WORKSPACE: workspace } = env;
  assert.ok([temp, cli, workspace].every(path => typeof path === "string" && isAbsolute(path)));
  const { identity, settings } = verifyBuildInput(stagingRead(join(temp, "private-staging-build-input/build-input.json"), 32_768),
    env.STAGING_BUILD_INPUT_SHA, env.STAGING_FRONTEND_REVISION, context);
  process.umask(0o077);
  const directory = join(temp, "private-staging-build");
  mkdirSync(directory, { mode: 0o700 });
  const { buildPrivateVercel } = await import("./private-staging-vercel.mjs");
  const { archiveSha256, receiptSha256 } = await buildPrivateVercel({ identity, settings, directory, cli,
    checkout: join(workspace, "lash-her-frontend"), archive: join(directory, "prebuilt.tar") });
  assert.ok([archiveSha256, receiptSha256].every(isArtifactDigest));
  appendFileSync(env.GITHUB_OUTPUT, `archiveSha=${archiveSha256}\nreceiptSha=${receiptSha256}\n`);
  console.log("Credential-free synthetic frontend build verified");
} catch {
  process.stderr.write("Credential-free synthetic frontend build refused\n");
  process.exitCode = 1;
}
