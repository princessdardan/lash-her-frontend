import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildStagingFrontend, frontendProfile } from "../../ops/platform/ephemeral-staging/frontend-build.mjs";
import { stackName } from "../../ops/platform/ephemeral-staging/policy.mjs";
import { deployStagedPrebuilt } from "../../ops/platform/ephemeral-staging/vercel.mjs";
import { exchangePrivateVercelToken } from "../../ops/platform/ephemeral-staging/vercel-oidc.mjs";
import { checkTarget, materializePrivateEc2Build } from "../../ops/platform/ephemeral-staging/vercel-package.mjs";
import { prepareEc2VercelSource } from "./private-ec2-vercel.mjs";
import { privateStagingIntentStore } from "./private-staging-intent.mjs";

const transport = fileURLToPath(new URL("./private-staging-vercel.py", import.meta.url));
const digest = /^sha256:[a-f0-9]{64}$/u;

function transfer(action, root, archive, ...args) {
  assert.ok(isAbsolute(archive));
  return execFileSync("python3", ["-I", "-B", transport, action, root, archive, ...args], {
    env: { PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8",
    maxBuffer: 256, timeout: 300_000,
  }).trim();
}

function launchProfile(identity, settings) {
  checkTarget(settings);
  frontendProfile(identity, settings);
  assert.ok(identity.acceptance === true && identity.existingHost === undefined &&
    /^p1-[1-9][0-9]{0,19}-1$/u.test(identity.releaseId) && !/^0+$/u.test(identity.launchNonce));
  const client = new X509Certificate(identity.clientCert), ca = new X509Certificate(identity.ca);
  assert.ok(ca.ca && ca.subject === "CN=" + identity.releaseId && ca.verify(ca.publicKey) &&
    client.subject === "CN=" + identity.launchNonce && client.checkIssued(ca) && client.verify(ca.publicKey) &&
    client.keyUsage?.length === 1 && client.keyUsage[0] === "1.3.6.1.5.5.7.3.2" &&
    Date.parse(client.validTo) === Date.parse(identity.expiresAt));
}

function scratch(directory) {
  assert.ok(isAbsolute(directory) && realpathSync(directory) === directory);
  return mkdtempSync(join(directory, "vercel-"));
}

// Runs only in the isolated build job. The public profile is verified against
// the provision job's digest before entry. Never import or open the host envelope.
export async function buildPrivateVercel({ identity, settings, checkout, directory, cli, archive, execute }) {
  launchProfile(identity, settings);
  assert.ok(isAbsolute(checkout) && realpathSync(checkout) === checkout);
  const root = scratch(directory);
  try {
    const compiler = join(root, "compiler");
    prepareEc2VercelSource({ identity, settings, checkout, source: compiler, archive: join(root, "source.tar") });
    await buildStagingFrontend({ directory: compiler, settings, cli, execute });
    const { receiptSha256 } = materializePrivateEc2Build({ compiler, upload: join(root, "upload"),
      receiptFile: join(root, "receipt.json"), identity, settings });
    const archiveSha256 = transfer("pack", root, archive);
    assert.match(archiveSha256, digest);
    return { archiveSha256, receiptSha256 };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Only the protected publisher receives the opened handoff. AWS is scoped to
// a single conditional intent. No fallback to the operator or frontend login.
export async function publishPrivateVercel({ identity, settings, host, clientKey, acceptanceKey, acceptanceSigning,
  directory, cli, aws, verifyCurrent, env, bypass, archive, archiveSha256, receiptSha256, execute, fetch, mask, checkpoint }) {
  launchProfile(identity, settings);
  assert.ok(typeof aws === "function" && typeof verifyCurrent === "function" && env?.GITHUB_JOB === "publish" &&
    typeof bypass === "string" && /^[a-zA-Z0-9_./+=-]{8,512}$/u.test(bypass));
  assert.match(archiveSha256, digest);
  assert.match(receiptSha256, digest);
  const { releaseId, launchNonce, candidateSha256, expiresAt } = identity;
  const { stackId, instanceId, gatewayIp } = host;
  const name = stackName(releaseId, launchNonce);
  const prefix = "arn:aws:cloudformation:" + settings.region + ":" + settings.account + ":stack/" + name + "/";
  assert.ok(gatewayIp === identity.gatewayIp && /^i-[a-f0-9]{17}$/u.test(instanceId) && stackId.startsWith(prefix) &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(stackId.slice(prefix.length)));
  const fresh = async () => {
    const current = await verifyCurrent();
    assert.ok(current.candidateSha256 === "sha256:" + candidateSha256 && current.stackId === stackId &&
      current.instanceId === instanceId && current.launchNonce === launchNonce &&
      Date.parse(expiresAt) > Date.now() + 7 * 60_000, "Private Vercel launch no longer current");
  };
  const root = scratch(directory);
  try {
    transfer("unpack", root, archive, archiveSha256);
    const receipt = join(root, "receipt.json");
    assert.ok(lstatSync(receipt).isFile() && lstatSync(receipt).size <= 4096);
    const intentStore = privateStagingIntentStore({ aws, settings, scope: { releaseId, launchNonce }, directory: root });
    return await deployStagedPrebuilt({
      identity, settings, directory: join(root, "upload"), cli, fresh, bypass, clientKey, acceptanceKey, acceptanceSigning,
      buildReceipt: readFileSync(receipt), expectedBuildReceiptSha256: receiptSha256, intentStore, execute, fetch,
      // An explicit scope forces a native CLI user lookup. Use the exact project and team IDs supplied to the CLI.
      scopeWithTeamSlug: false, checkpoint,
      accessToken: () => exchangePrivateVercelToken({ settings, env, fetch, mask }),
    });
  } catch {
    // Provider bodies, subprocess failures and assertions can include protected inputs.
    throw new Error("Private Vercel handoff or protected deployment refused");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
