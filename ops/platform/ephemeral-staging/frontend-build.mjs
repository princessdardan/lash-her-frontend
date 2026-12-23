import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { execFile, execFileSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, rmSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { EXISTING_HOST_SYNTHETIC_PROJECT, validateEphemeralFrontend } from "../../../src/lib/env/ephemeral-frontend.mjs";
import { isRevision } from "../source-policy.mjs";

export function frontendProfile(identity, settings) {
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
  return profile;
}

export function writeFrontendProfile(directory, identity, settings) {
  const profile = frontendProfile(identity, settings);
  const write = (file, data) => writeFileSync(join(directory, file), JSON.stringify(data) + "\n", { mode: 0o600 });
  write("src/lib/env/ephemeral-frontend.json", profile);
  writeFileSync(join(directory, "src/proxy.ts"), readFileSync(join(directory, "ops/platform/ephemeral-staging/next-proxy.ts")));
  const link = stagingProjectLink(settings);
  const { buildCommand, installCommand } = link.settings;
  write("vercel.json", { framework: "nextjs", buildCommand, installCommand, git: { deploymentEnabled: false },
    regions: [settings.vercelFunctionRegion] });
  mkdirSync(join(directory, ".vercel"), { mode: 0o700 });
  write(".vercel/project.json", link);
  writeFileSync(join(directory, ".vercel/.env.production.local"), "", { mode: 0o600 });
  return profile;
}

export function stagingProjectLink(settings) {
  return { projectId: settings.vercelProjectId, orgId: settings.vercelTeamId, projectName: settings.vercelProjectSlug,
    settings: { framework: "nextjs", buildCommand: "node scripts/build-ephemeral-frontend.mjs",
      installCommand: "npm ci --ignore-scripts --no-audit --no-fund", rootDirectory: null, outputDirectory: null,
      nodeVersion: "24.x" } };
}

export const stagingRootConfigs = Object.freeze(["vercel.json", "vercel.ts", "vercel.js", "vercel.mjs",
  "vercel.cjs", "vercel.mts", "vercel.cts", "now.json", ".vercelignore", ".nowignore"]);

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

export const stagingTools = Object.freeze({ node: "24.18.0", vercel: "66.2.0" });

// Build and upload run in separate jobs. Never inherit a developer's Vercel
// login, CI credentials or npm config from either job's environment.
export async function withStagingCli({ directory, cli, settings, execute = promisify(execFile) }, run) {
  if (!isAbsolute(cli) || !isAbsolute(directory)) throw new Error("Absolute staging CLI and directory required");
  const home = mkdtempSync(join(tmpdir(), "staging-cli-"));
  const env = { PATH: dirname(process.execPath) + ":/usr/bin:/bin", HOME: home, CI: "true",
    __VERCEL_NATIVE_DOWNLOAD: "0", VERCEL_TELEMETRY_DISABLED: "1",
    VERCEL_ORG_ID: settings.vercelTeamId, VERCEL_PROJECT_ID: settings.vercelProjectId };
  const options = { cwd: directory, timeout: 5000, encoding: "utf8", maxBuffer: 1024, env };
  try {
    const node = await execute("node", ["--version"], options);
    if (node.stdout.trim() !== "v" + stagingTools.node) throw new Error("Reviewed staging Node version required");
    const version = await execute(cli, ["--version"], options);
    if (version.stdout.trim() !== stagingTools.vercel) throw new Error("Reviewed protected deployment CLI version required");
    return await run((args, overrides) => execute(cli, args, { ...options, ...overrides, env: { ...env, ...overrides.env } }));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

export async function buildStagingFrontend(options) {
  const { directory } = options;
  if (readdirSync(directory).some(name => name !== "vercel.json" && stagingRootConfigs.includes(name.toLowerCase()))) {
    throw new Error("Unexpected root staging configuration");
  }
  await withStagingCli(options, async execute => {
    try {
      await execute(["build", "--prod"], { timeout: 1_200_000, maxBuffer: 4_000_000 });
    } catch { throw new Error("Synthetic Next.js build failed"); }
    assertNextBuild(directory);
    writeFileSync(join(directory, ".vercel/staging-tools.json"), JSON.stringify(stagingTools), { flag: "wx", mode: 0o600 });
  });
}
