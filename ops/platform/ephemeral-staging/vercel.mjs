import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readBoundedJson } from "../release-inputs.mjs";
import { assertNextBuild } from "./frontend-build.mjs";
import { approvedVercelTarget } from "./policy.mjs";

const exec = promisify(execFile);
const deploymentHost = /^[a-z0-9-]+\.vercel\.app$/u;
const protectedUrls = new Set(["all", "all_except_custom_domains", "prod_deployment_urls_and_all_previews"]);
const acceptanceEnv = ["EPHEMERAL_ACCEPTANCE_KEY", "EPHEMERAL_ACCEPTANCE_SIGNING"];
export class VercelProfileError extends Error {}

function completeEmptyPage(value, field, requirePagination) {
  const allowedKeys = field === "envs" ? ["envs", "pagination", "hiddenProductionEnvCount"] : [field, "pagination"];
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).some(name => !allowedKeys.includes(name)) ||
    (Object.hasOwn(value, "hiddenProductionEnvCount") && value.hiddenProductionEnvCount !== 0) ||
    !Array.isArray(value[field]) || value[field].length !== 0) return false;
  if (!Object.hasOwn(value, "pagination")) return !requirePagination;
  const page = value.pagination;
  return page && Object.getPrototypeOf(page) === Object.prototype &&
    Object.keys(page).every(name => ["count", "next", "prev"].includes(name)) &&
    page.count === 0 && page.next === null && page.prev == null;
}

export function vercelApi(settings, token, fetch) {
  if (!token) throw new Error("Protected Vercel automation credential required");
  return async (path, params = {}) => readBoundedJson(await fetch(
    `https://api.vercel.com${path}?${new URLSearchParams({ ...params, teamId: settings.vercelTeamId })}`, {
      signal: AbortSignal.timeout(10_000), redirect: "error", headers: { authorization: `Bearer ${token}` },
    }));
}

export async function verifyVercelProject({ settings, token, fetch = globalThis.fetch }) {
  if (!approvedVercelTarget(settings)) throw new VercelProfileError("An approved Vercel staging identity is required.");
  const api = vercelApi(settings, token, fetch);
  const path = `/v9/projects/${settings.vercelProjectId}`;
  const project = await api(path);
  if (project.id !== settings.vercelProjectId || project.accountId !== settings.vercelTeamId ||
    project.name !== settings.vercelProjectSlug || (settings.vercelTarget === "dedicated-synthetic" && project.link != null) ||
    (project.rootDirectory != null && project.rootDirectory !== ".") ||
    project.autoAssignCustomDomains !== false || project.autoExposeSystemEnvs !== true ||
    project.oidcTokenConfig?.enabled !== true || project.oidcTokenConfig.issuerMode !== "team" ||
    ![project.ssoProtection, project.passwordProtection].some(entry => protectedUrls.has(entry?.deploymentType))) {
    throw new VercelProfileError("The Vercel target must match the reviewed identity and affirmatively enable team OIDC and deployment URL protection with automatic domain assignment disabled.");
  }
  // CLI-created production-target deployments inherit project variables. Verify
  // the inventory without decryption, and keep existing projects fail-closed.
  const [inventory, shared] = await Promise.all([
    api(`/v10/projects/${settings.vercelProjectId}/env`, { decrypt: "false" }),
    api("/v1/env", { projectId: settings.vercelProjectId }),
  ]);
  const projectIsEmpty = Array.isArray(inventory) ? inventory.length === 0 : completeEmptyPage(inventory, "envs", false);
  if (!projectIsEmpty || !completeEmptyPage(shared, "data", true) ||
    (project.env != null && (!Array.isArray(project.env) || project.env.length !== 0))) {
    throw new VercelProfileError("The Vercel target has inherited environment values or an incomplete variable inventory.");
  }
  return api;
}

export function assertDeployment(deployment, settings, identity, host, startedAt) {
  if (!approvedVercelTarget(settings) || !deploymentHost.test(host) || deployment?.url !== host || !/^dpl_[A-Za-z0-9]+$/u.test(deployment.id ?? "") ||
    deployment.projectId !== settings.vercelProjectId || deployment.ownerId !== settings.vercelTeamId ||
    deployment.name !== settings.vercelProjectSlug || deployment.target !== "production" ||
    deployment.readyState !== "READY" || deployment.readySubstate !== "STAGED" ||
    deployment.source !== "cli" || deployment.public !== false || deployment.deletedAt != null ||
    deployment.regions?.length !== 1 || deployment.regions[0] !== settings.vercelFunctionRegion ||
    !Array.isArray(deployment.alias) || deployment.alias.length !== 0 || deployment.aliasAssigned !== false ||
    (deployment.userAliases?.length ?? 0) !== 0 ||
    !Array.isArray(deployment.env) || !deployment.env.includes("EPHEMERAL_TLS_CLIENT_KEY") ||
    acceptanceEnv.some(name => deployment.env.includes(name) !== (identity.acceptance === true)) ||
    deployment.env.some(name => !acceptanceEnv.includes(name) &&
      !/^(?:EPHEMERAL_TLS_CLIENT_KEY|NODE_ENV|(?:NEXT_PUBLIC_)?VERCEL(?:_[A-Z0-9_]+)?)$/u.test(name)) ||
    !Number.isSafeInteger(deployment.createdAt) || deployment.createdAt < startedAt - 30_000 ||
    deployment.createdAt > Date.now() + 30_000 ||
    deployment.meta?.ephemeralRelease !== identity.releaseId || deployment.meta?.ephemeralLaunch !== identity.launchNonce ||
    deployment.meta?.candidateSha256 !== identity.candidateSha256 || deployment.meta?.frontendCommit !== identity.frontendCommit) {
    throw new Error("Exact protected, staged and unaliased Vercel deployment required");
  }
}

export async function assertAnonymousDenied(url, fetch = globalThis.fetch) {
  if (!/^https:\/\/[a-z0-9-]+\.vercel\.app$/u.test(url)) throw new Error("Exact protected deployment URL required");
  const anonymous = await fetch(new URL("/", url), { signal: AbortSignal.timeout(15_000), redirect: "error" });
  await anonymous.body?.cancel();
  if (![401, 403].includes(anonymous.status)) throw new Error("Anonymous deployment URL was not rejected");
}

export async function assertApplication({ fetch, url, bypass, identity, deployment }) {
  await assertAnonymousDenied(url.origin, fetch);
  const get = path => fetch(new URL(path, url), {
    signal: AbortSignal.timeout(30_000), redirect: "error", headers: { "x-vercel-protection-bypass": bypass },
  });
  const home = await get("/");
  if (!home.ok || !(await home.text()).includes("Skip to main content")) throw new Error("Next.js storefront did not render");
  const course = await get(`/courses/${identity.slug}`);
  const title = new RegExp(`<h1(?:\\s[^>]+)?>Ephemeral course ${identity.releaseId}</h1>`, "u");
  if (!course.ok || !title.test(await course.text())) throw new Error("Next.js course page did not render the isolated course");
  const app = await readBoundedJson(await get("/api/internal/ephemeral-staging"), 4096);
  if (app.status !== "app-read-passed" || app.releaseId !== identity.releaseId || app.launchNonce !== identity.launchNonce ||
    app.candidateSha256 !== identity.candidateSha256 || app.frontendCommit !== identity.frontendCommit ||
    app.slug !== identity.slug || app.deploymentId !== deployment.id) throw new Error("Next.js read returned another release or deployment");
  const probe = await readBoundedJson(await get("/api/internal/ephemeral-staging/probe"), 4096);
  if (probe.status !== "gateway-probe-passed" || probe.releaseId !== identity.releaseId || probe.launchNonce !== identity.launchNonce) {
    throw new Error("Gateway authentication probe returned another release");
  }
}

export async function deployFrontend({ directory, settings, identity, accessToken, bypass, clientKey, acceptanceKey, acceptanceSigning, cli, fresh,
  fetch = globalThis.fetch, execute = exec, checkBuild = assertNextBuild }) {
  if (typeof accessToken !== "function" || !bypass || !clientKey || !cli?.startsWith("/")) throw new Error("Protected Vercel automation credentials required");
  if (identity.acceptance === true && (![acceptanceKey, acceptanceSigning?.learner, acceptanceSigning?.member]
    .every(key => typeof key === "string" && /^[a-f0-9]{64}$/u.test(key)) ||
    new Set([acceptanceKey, acceptanceSigning.learner, acceptanceSigning.member]).size !== 3)) {
    throw new Error("Dedicated acceptance credentials required");
  }
  await verifyVercelProject({ settings, token: await accessToken(), fetch });
  const environment = { PATH: process.env.PATH, HOME: process.env.HOME, CI: "true", VERCEL_TELEMETRY_DISABLED: "1",
    VERCEL_ORG_ID: settings.vercelTeamId, VERCEL_PROJECT_ID: settings.vercelProjectId };
  try {
    await execute(cli, ["build", "--prod"], { cwd: directory, timeout: 1_200_000, maxBuffer: 4_000_000, env: environment });
  } catch { throw new Error("Synthetic Next.js build failed"); }
  checkBuild(directory);
  await fresh();
  const token = await accessToken();
  await verifyVercelProject({ settings, token, fetch });
  if (!(Date.parse(identity.expiresAt) > Date.now() + 300_000)) throw new Error("Ephemeral Vercel deployment deadline is too close");
  const startedAt = Date.now(), metadata = { ephemeralRelease: identity.releaseId, ephemeralLaunch: identity.launchNonce,
    candidateSha256: identity.candidateSha256, frontendCommit: identity.frontendCommit };
  let stdout;
  try {
    ({ stdout } = await execute(cli, ["deploy", "--prebuilt", "--prod", "--skip-domain", "--yes",
      "--scope", settings.vercelTeamSlug, "--regions", settings.vercelFunctionRegion, "--env", "EPHEMERAL_TLS_CLIENT_KEY",
      ...(identity.acceptance === true ? acceptanceEnv.flatMap(name => ["--env", name]) : []),
      ...Object.entries(metadata).flatMap(([key, value]) => ["--meta", `${key}=${value}`])], {
      cwd: directory, timeout: 300_000, maxBuffer: 1_000_000, env: { ...environment, VERCEL_TOKEN: token, EPHEMERAL_TLS_CLIENT_KEY: clientKey,
        ...(identity.acceptance === true ? { EPHEMERAL_ACCEPTANCE_KEY: acceptanceKey,
          EPHEMERAL_ACCEPTANCE_SIGNING: JSON.stringify(acceptanceSigning) } : {}) },
    }));
  } catch { throw new Error("Synthetic Next.js deployment failed"); }
  const url = new URL(stdout.trim());
  if (url.href !== `https://${url.hostname}/` || !deploymentHost.test(url.hostname)) throw new Error("Unexpected Vercel deployment URL");
  const api = vercelApi(settings, await accessToken(), fetch);
  const deployment = await api(`/v13/deployments/${url.hostname}`);
  assertDeployment(deployment, settings, identity, url.hostname, startedAt);
  await assertApplication({ fetch, url, bypass, identity, deployment });
  return { id: deployment.id, teamId: deployment.ownerId, projectId: deployment.projectId, url: url.origin };
}
