import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXISTING_HOST_SYNTHETIC_PROJECT, validateEphemeralFrontend } from "../../../src/lib/env/ephemeral-frontend.mjs";
import { isRevision } from "../source-policy.mjs";

export function writeFrontendProfile(directory, identity, settings) {
  if ((identity.existingHost !== undefined && identity.existingHost !== true) ||
    ((settings.existingHostGatewayIp !== undefined) !== (identity.existingHost === true)) ||
    (identity.existingHost === true && (identity.gatewayIp !== settings.existingHostGatewayIp ||
    settings.vercelTarget !== "dedicated-synthetic" ||
    settings.vercelProjectId !== EXISTING_HOST_SYNTHETIC_PROJECT || settings.vercelProjectSlug !== "lash-her-ephemeral-synthetic" ||
    settings.vercelTeamSlug !== "dardan-demiris-projects"))) throw new Error("Exact existing-host synthetic deployment required");
  const profile = validateEphemeralFrontend({ version: identity.existingHost === true ? 2 : 1,
    releaseId: identity.releaseId, launchNonce: identity.launchNonce,
    candidateSha256: identity.candidateSha256, frontendCommit: identity.frontendCommit, expiresAt: identity.expiresAt,
    gatewayIp: identity.gatewayIp, slug: identity.slug, ca: identity.ca, clientCert: identity.clientCert,
    teamId: settings.vercelTeamId, projectId: settings.vercelProjectId,
    ...(identity.acceptance === true ? { acceptance: { courseId: identity.acceptanceFixture.courseId,
      userId: identity.acceptanceFixture.userId } } : {}) });
  const write = (file, data) => writeFileSync(join(directory, file), JSON.stringify(data) + "\n", { mode: 0o600 });
  write("src/lib/env/ephemeral-frontend.json", profile);
  writeFileSync(join(directory, "src/proxy.ts"), readFileSync(join(directory, "ops/platform/ephemeral-staging/next-proxy.ts")));
  const buildCommand = "node scripts/build-ephemeral-frontend.mjs";
  const installCommand = "npm ci --ignore-scripts --no-audit --no-fund";
  write("vercel.json", { framework: "nextjs", buildCommand, installCommand, git: { deploymentEnabled: false },
    regions: [settings.vercelFunctionRegion] });
  mkdirSync(join(directory, ".vercel"), { mode: 0o700 });
  write(".vercel/project.json", { projectId: settings.vercelProjectId, orgId: settings.vercelTeamId,
    projectName: settings.vercelProjectSlug, settings: { framework: "nextjs", buildCommand, installCommand,
      rootDirectory: null, outputDirectory: null, nodeVersion: "24.x" } });
  writeFileSync(join(directory, ".vercel/.env.production.local"), "", { mode: 0o600 });
  return profile;
}

export function archiveFrontend(directory, archive, identity, settings) {
  if (!isRevision(identity.frontendCommit)) throw new Error("Exact frontend revision required");
  mkdirSync(directory, { mode: 0o700 });
  const fd = openSync(archive, "wx", 0o600);
  try {
    execFileSync("git", ["archive", "--format=tar", identity.frontendCommit], { stdio: ["ignore", fd, "ignore"], timeout: 90_000 });
  } finally { closeSync(fd); }
  execFileSync("tar", ["-xf", archive, "-C", directory], { stdio: "ignore", timeout: 90_000 });
  return writeFrontendProfile(directory, identity, settings);
}

export function assertNextBuild(directory) {
  const read = file => JSON.parse(readFileSync(join(directory, file), "utf8"));
  const output = read(".vercel/output/config.json");
  const app = read(".next/server/app-paths-manifest.json");
  if (output.version !== 3 || !Object.keys(app).some(path => path.endsWith("/courses/[slug]/page")) ||
    !Object.keys(app).some(path => path.endsWith("/api/internal/ephemeral-staging/route")) ||
    !Object.keys(app).some(path => path.endsWith("/api/internal/ephemeral-staging/probe/route")) ||
    (output.crons?.length ?? 0) !== 0) throw new Error("Expected the Next.js application and its read checks in the build");
}
