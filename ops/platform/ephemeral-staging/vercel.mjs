import { createPrivateKey, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkTarget, materializeBuild, sha, verifyPackage } from "./vercel-package.mjs";
import { claimUpload, fileIntentStore } from "./vercel-intent.mjs";
import { readBoundedJson } from "../release-inputs.mjs";
import { buildStagingFrontend, withStagingCli } from "./frontend-build.mjs";
import { runtimeNames, matchesReviewedBuildInventory } from "./vercel-system-names.mjs";
import { EXISTING_HOST_SYNTHETIC_PROJECT } from "../../../src/lib/env/ephemeral-frontend.mjs";
import { approvedVercelTarget } from "./policy.mjs";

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
  if (typeof token !== "string" || !token.trim()) throw new Error("Protected Vercel automation credential required");
  return async (path, params = {}) => readBoundedJson(await fetch(
    `https://api.vercel.com${path}?${new URLSearchParams({ ...params, teamId: settings.vercelTeamId })}`, {
      signal: AbortSignal.timeout(10_000), redirect: "error", headers: { authorization: `Bearer ${token}` },
    }));
}

async function currentProject(api, settings) {
  const path = `/v9/projects/${settings.vercelProjectId}`;
  const project = await api(path);
  validateProject(project, settings);
  return project;
}

function validateProject(project, settings) {
  if (!project || project.id !== settings.vercelProjectId || project.accountId !== settings.vercelTeamId ||
    project.name !== settings.vercelProjectSlug || (settings.vercelTarget === "dedicated-synthetic" && project.link != null) ||
    (project.rootDirectory != null && project.rootDirectory !== ".") ||
    project.autoAssignCustomDomains !== false || project.autoExposeSystemEnvs !== true ||
    project.oidcTokenConfig?.enabled !== true || project.oidcTokenConfig.issuerMode !== "team" ||
    project.public === true || project.deletedAt != null || project.ssoProtection?.enabled === false ||
    !protectedUrls.has(project.ssoProtection?.deploymentType)) {
    throw new VercelProfileError("The Vercel target must match the reviewed identity and affirmatively enable team OIDC and deployment URL protection with automatic domain assignment disabled.");
  }
}

export async function verifyVercelProject({ settings, token, fetch = globalThis.fetch }) {
  if (!approvedVercelTarget(settings)) throw new VercelProfileError("An approved Vercel staging identity is required.");
  const api = vercelApi(settings, token, fetch);
  const project = await currentProject(api, settings);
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

// Only system names evidenced by the synthetic profile and its fixtures.
// A provider-looking prefix alone cannot establish origin.
const systemNames = new Set(["VERCEL", "VERCEL_ENV", "NEXT_PUBLIC_VERCEL", "VERCEL_PROJECT_ID",
  "VERCEL_DEPLOYMENT_ID", "VERCEL_REGION", "NODE_ENV"]);

function dedicated(settings) {
  return settings.vercelTarget === "dedicated-synthetic" && settings.vercelProjectId === EXISTING_HOST_SYNTHETIC_PROJECT;
}

function exactNames(names, expected) {
  if (!Array.isArray(names) || names.length !== expected.length) return false;
  const actual = new Set(names);
  return actual.size === names.length && expected.every(name => actual.has(name));
}

function validEnvironment(deployment, identity, settings) {
  const required = ["EPHEMERAL_TLS_CLIENT_KEY", ...(identity.acceptance === true ? acceptanceEnv : [])];
  const { env } = deployment;
  if (dedicated(settings) && identity.acceptance === true) {
    // Provider-reported deployment claims are metadata, not a workload token.
    // These checks supplement the independent project and shared env inventories.
    const claims = deployment.oidcTokenClaims;
    return claims?.owner_id === settings.vercelTeamId && claims.owner === settings.vercelTeamSlug &&
      claims.project_id === settings.vercelProjectId && claims.project === settings.vercelProjectSlug &&
      claims.deployment_id === deployment.id && claims.environment === "production" &&
      claims.iss === "https://oidc.vercel.com/" + settings.vercelTeamSlug &&
      claims.aud === "https://vercel.com/" + settings.vercelTeamSlug &&
      claims.sub === "owner:" + settings.vercelTeamSlug + ":project:" + settings.vercelProjectSlug + ":environment:production" &&
      exactNames(env, [...required, ...runtimeNames]) && matchesReviewedBuildInventory(deployment.build?.env);
  }
  return Array.isArray(env) && new Set(env).size === env.length && required.every(name => env.includes(name)) &&
    env.every(name => required.includes(name) || systemNames.has(name)) &&
    (deployment.build?.env === undefined || (Array.isArray(deployment.build.env) &&
      new Set(deployment.build.env).size === deployment.build.env.length &&
      deployment.build.env.every(name => systemNames.has(name))));
}

function validateDeployment(deployment, settings, identity, host, startedAt) {
  if (!approvedVercelTarget(settings) || typeof host !== "string" || !deploymentHost.test(host) || deployment?.url !== host || !/^dpl_[A-Za-z0-9]+$/u.test(deployment.id ?? "") ||
    deployment.projectId !== settings.vercelProjectId || deployment.ownerId !== settings.vercelTeamId ||
    deployment.name !== settings.vercelProjectSlug || deployment.target !== "production" ||
    deployment.readyState !== "READY" || deployment.readySubstate !== "STAGED" ||
    deployment.source !== "cli" || deployment.public !== false || deployment.deletedAt != null ||
    !Array.isArray(deployment.regions) || deployment.regions.length !== 1 || deployment.regions[0] !== settings.vercelFunctionRegion ||
    !Array.isArray(deployment.alias) || deployment.alias.length !== 0 || typeof deployment.aliasAssigned !== "boolean" ||
    (deployment.userAliases !== undefined && (!Array.isArray(deployment.userAliases) || deployment.userAliases.length !== 0)) ||
    (deployment.team !== undefined && deployment.team?.id !== settings.vercelTeamId) ||
    (deployment.project !== undefined && deployment.project?.id !== settings.vercelProjectId) ||
    (deployment.projectSettings?.env !== undefined &&
      (!Array.isArray(deployment.projectSettings.env) || deployment.projectSettings.env.length > 0)) ||
    (deployment.ssoProtection !== undefined && (!protectedUrls.has(deployment.ssoProtection?.deploymentType) ||
      deployment.ssoProtection.enabled === false)) ||
    !validEnvironment(deployment, identity, settings) || !Number.isSafeInteger(startedAt) || startedAt <= 0 ||
    !(Date.parse(identity.expiresAt) > Date.now()) ||
    !Number.isSafeInteger(deployment.createdAt) || deployment.createdAt < startedAt - 30_000 ||
    deployment.createdAt > Date.now() + 30_000 ||
    deployment.meta?.ephemeralRelease !== identity.releaseId || deployment.meta?.ephemeralLaunch !== identity.launchNonce ||
    deployment.meta?.candidateSha256 !== identity.candidateSha256 || deployment.meta?.frontendCommit !== identity.frontendCommit) {
    throw new Error("Exact protected, staged and unaliased Vercel deployment required");
  }
}

export function assertDeployment(deployment, settings, identity, host, startedAt) {
  validateDeployment(deployment, settings, identity, host, startedAt);
  if (deployment.aliasAssigned !== false) throw new Error("Independent unaliased deployment proof required");
}

async function isolatedTarget(api, settings) {
  const [project, all] = await Promise.all([
    currentProject(api, settings),
    api("/v4/aliases", { projectId: settings.vercelProjectId }),
  ]);
  const production = project.targets?.production;
  // The never-promoted synthetic project explicitly reports targets: {}.
  // Missing, null, partial or ambiguous targets prove nothing.
  const empty = dedicated(settings) && isDeepStrictEqual(project.targets, {});
  if ((!empty && !/^dpl_[A-Za-z0-9]+$/u.test(production?.id ?? "")) || !completeEmptyPage(all, "aliases", true)) {
    throw new Error("A separate project target and empty alias inventory are required");
  }
  return production;
}

export async function assertUnaliasedDeployment(api, deployment, settings, identity, host, startedAt) {
  validateDeployment(deployment, settings, identity, host, startedAt);
  const [production, assigned] = await Promise.all([
    isolatedTarget(api, settings),
    api("/v2/deployments/" + deployment.id + "/aliases"),
  ]);
  if (production?.id === deployment.id || production?.url === host || !completeEmptyPage(assigned, "aliases", false)) {
    throw new Error("Independent unaliased deployment proof required");
  }
}

function exactSso(location, url) {
  if (typeof location !== "string" || !location.startsWith("https://vercel.com/sso-api?") ||
    location.length > 2048 || location.includes("#")) return false;
  const params = new URL(location).searchParams;
  const nonce = params.get("nonce");
  if (nonce !== null && !/^[A-Za-z0-9_-]{16,256}$/u.test(nonce)) return false;
  const expected = new URLSearchParams({ url: url + "/" });
  if (nonce !== null) expected.append("nonce", nonce);
  return location === "https://vercel.com/sso-api?" + expected;
}

export async function assertAnonymousDenied(url, fetch = globalThis.fetch) {
  if (!/^https:\/\/[a-z0-9-]+\.vercel\.app$/u.test(url)) throw new Error("Exact protected deployment URL required");
  const anonymous = await fetch(new URL("/", url), { signal: AbortSignal.timeout(15_000), redirect: "manual" });
  await anonymous.body?.cancel();
  if (anonymous.redirected || (![401, 403].includes(anonymous.status) &&
    !([302, 307].includes(anonymous.status) && exactSso(anonymous.headers.get("location"), url)))) throw new Error("Anonymous deployment URL was not rejected");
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

function runtimeEnvironment({ identity, clientKey, acceptanceKey, acceptanceSigning }) {
  const ca = new X509Certificate(identity.ca);
  const client = new X509Certificate(identity.clientCert);
  const key = Buffer.from(clientKey, "base64");
  if (!ca.ca || !ca.verify(ca.publicKey) || client.ca || !client.checkIssued(ca) || !client.verify(ca.publicKey) ||
    Date.parse(client.validFrom) > Date.now() || Date.parse(client.validTo) !== Date.parse(identity.expiresAt) ||
    Date.parse(ca.validFrom) > Date.now() || Date.parse(ca.validTo) <= Date.now() ||
    key.length > 8192 || key.toString("base64") !== clientKey || !client.checkPrivateKey(createPrivateKey(key))) {
    throw new Error("Exact launch client key and certificate required");
  }
  const env = { EPHEMERAL_TLS_CLIENT_KEY: clientKey };
  if (identity.acceptance === true) {
    const { learner, member } = acceptanceSigning ?? {};
    const keys = [acceptanceKey, learner, member];
    if (keys.some(value => typeof value !== "string" || !/^(?!0{64}$)[a-f0-9]{64}$/u.test(value)) ||
      new Set(keys).size !== 3 || !isDeepStrictEqual(acceptanceSigning, { learner, member })) {
      throw new Error("Dedicated acceptance credentials required");
    }
    env.EPHEMERAL_ACCEPTANCE_KEY = acceptanceKey;
    env.EPHEMERAL_ACCEPTANCE_SIGNING = JSON.stringify({ learner, member });
  }
  return env;
}

async function matchingDeployments(api, settings, identity) {
  // The provider ignored the launch filter on the reviewed project. Request a
  // bounded complete page and match locally. Never infer absence on truncation.
  const result = await api("/v6/deployments", { projectId: settings.vercelProjectId, limit: "100" });
  const { deployments, pagination } = result;
  if (!Array.isArray(deployments) || deployments.length >= 100 || pagination?.count !== deployments.length ||
    pagination.next !== null || pagination.prev !== (deployments[0]?.createdAt ?? null) ||
    Object.keys(result).some(k => !["deployments", "pagination"].includes(k)) ||
    Object.keys(pagination).some(k => !["count", "next", "prev"].includes(k)) ||
    new Set(deployments.map(item => item?.uid)).size !== deployments.length ||
    deployments.some(item => !/^dpl_[A-Za-z0-9]+$/u.test(item?.uid ?? "") || !deploymentHost.test(item.url) ||
      item.projectId !== settings.vercelProjectId || item.ownerId !== settings.vercelTeamId ||
      !Number.isSafeInteger(item.createdAt) || item.createdAt <= 0 ||
      !/^[a-f0-9]{32}$/u.test(item.meta?.ephemeralLaunch ?? ""))) {
    throw new Error("Ambiguous or incomplete deployment inventory");
  }
  const matches = deployments.filter(item => item.meta.ephemeralLaunch === identity.launchNonce);
  if (matches.length > 1) throw new Error("Multiple deployments for one launch");
  return matches;
}

async function verifyRemote(api, settings, identity, meta, startedAt, expected) {
  const [match] = await matchingDeployments(api, settings, identity);
  if (!/^dpl_[A-Za-z0-9]+$/u.test(match?.uid ?? "") || typeof match.url !== "string" || !deploymentHost.test(match.url) ||
    (expected && (expected.id !== match.uid || expected.url !== match.url))) {
    throw new Error("Upload requires reconciliation before retry");
  }
  const byId = await api("/v13/deployments/" + match.uid);
  const byHost = await api("/v13/deployments/" + match.url);
  for (const deployment of [byId, byHost]) {
    validateDeployment(deployment, settings, identity, match.url, startedAt);
    if (deployment.id !== match.uid || deployment.createdAt !== match.createdAt ||
      Object.entries(meta).some(([name, value]) => deployment.meta?.[name] !== value)) {
      throw new Error("Deployment does not match the exact upload intent");
    }
  }
  const sameReadback = previous => byId.aliasAssigned === previous.aliasAssigned &&
    byId.ssoProtection?.deploymentType === previous.ssoProtection?.deploymentType &&
    exactNames(byId.env, previous.env) &&
    (previous.build?.env === undefined ? byId.build?.env === undefined : exactNames(byId.build?.env, previous.build.env));
  if (!sameReadback(byHost) || (expected && !sameReadback(expected))) {
    throw new Error("Deployment readbacks disagree");
  }
  await assertUnaliasedDeployment(api, byId, settings, identity, match.url, startedAt);
  return byId;
}

function deadline(identity) {
  if (!(Date.parse(identity.expiresAt) > Date.now() + 300_000)) throw new Error("Ephemeral Vercel deployment deadline is too close");
}

async function stage(options, operator) {
  const { settings, identity, fresh, bypass, accessToken, intentStore, fetch = globalThis.fetch,
    scopeWithTeamSlug = true, checkpoint = () => {} } = options;
  if (!approvedVercelTarget(settings) || typeof fresh !== "function" ||
    typeof intentStore?.read !== "function" || typeof intentStore.create !== "function" ||
    (!operator && (typeof accessToken !== "function" || typeof bypass !== "string" || !bypass))) {
    throw new Error("Protected Vercel automation credentials and durable intent store required");
  }
  deadline(identity);
  const { outputSha256, traceSha256 } = verifyPackage(options);
  const runtime = runtimeEnvironment(options);
  const binding = { version: 1, releaseId: identity.releaseId, launchNonce: identity.launchNonce,
    teamId: settings.vercelTeamId, projectId: settings.vercelProjectId, region: settings.vercelFunctionRegion,
    buildReceiptSha256: options.expectedBuildReceiptSha256, runtimeSha256: sha(JSON.stringify(runtime)) };
  const connect = async () => {
    await fresh();
    deadline(identity);
    if (operator) return { api: await operator.read() };
    const token = await accessToken();
    return { token, api: await verifyVercelProject({ settings, token, fetch }) };
  };
  return withStagingCli(options, async execute => {
    checkpoint("verify-vercel-project");
    const initial = await connect();
    const prior = await matchingDeployments(initial.api, settings, identity);
    if (operator?.expectedId && (prior.length !== 1 || prior[0]?.uid !== operator.expectedId)) {
      throw new Error("Manual acceptance deployment changed");
    }
    await isolatedTarget(initial.api, settings);
    checkpoint("claim-vercel-upload");
    const { created, startedAt, uploadId } = await claimUpload(intentStore, binding, prior.length);
    const meta = { ephemeralRelease: identity.releaseId, ephemeralLaunch: identity.launchNonce,
      candidateSha256: identity.candidateSha256, frontendCommit: identity.frontendCommit,
      prebuiltSha256: outputSha256, traceSha256, ephemeralUpload: uploadId };
    let reported;
    if (created) {
      checkpoint("recheck-vercel-upload-authority");
      const { api, token } = await connect();
      if ((await matchingDeployments(api, settings, identity)).length) throw new Error("Unexpected pre-existing deployment");
      await isolatedTarget(api, settings);
      verifyPackage(options);
      deadline(identity);
      const teamScope = scopeWithTeamSlug ? ["--scope", settings.vercelTeamSlug] : [];
      const args = ["deploy", "--prebuilt", "--prod", "--skip-domain", "--yes", ...teamScope,
        "--regions", settings.vercelFunctionRegion, ...Object.keys(runtime).flatMap(name => ["--env", name]),
        ...Object.entries(meta).flatMap(([key, value]) => ["--meta", key + "=" + value])];
      let result;
      checkpoint("submit-vercel-deployment");
      try {
        result = await execute(args, { timeout: 300_000, maxBuffer: 1_000_000,
          env: { ...runtime, ...(operator ? { HOME: process.env.HOME } : { VERCEL_TOKEN: token }) } });
      } catch {
        // The provider may have committed before the CLI lost its response.
        // Never emit the CLI error (it may contain credentials) or resubmit.
      }
      if (result !== undefined) {
        reported = result.stdout?.trim();
        if (!/^https:\/\/[a-z0-9-]+\.vercel\.app\/?$/u.test(reported)) throw new Error("Unexpected Vercel deployment URL");
      }
    }
    const verify = async expected => verifyRemote((await connect()).api, settings, identity, meta, startedAt, expected);
    checkpoint(reported ? "verify-vercel-deployment" : "reconcile-vercel-upload");
    const deployment = await verify();
    const url = new URL("https://" + deployment.url);
    if (reported && new URL(reported).origin !== url.origin) throw new Error("Vercel upload URL differs from inventory");
    const probeBypass = operator ? await operator.bypass() : bypass;
    checkpoint("verify-protected-application");
    await assertApplication({ fetch, url, bypass: probeBypass, identity, deployment });
    await verify(deployment);
    await fresh();
    deadline(identity);
    return { id: deployment.id, teamId: deployment.ownerId, projectId: deployment.projectId, url: url.origin };
  });
}

export async function deployStagedPrebuilt(options) {
  checkTarget(options.settings);
  return stage(options);
}

export async function deployOperatorPrebuilt(options, operator) {
  checkTarget(options.settings);
  return stage(options, operator);
}

export async function deployFrontend(options) {
  const { directory: compiler, settings, identity, accessToken, fetch } = options;
  if (!approvedVercelTarget(settings) || !options.bypass || !options.clientKey || typeof accessToken !== "function") {
    throw new Error("Protected Vercel automation credentials required");
  }
  await verifyVercelProject({ settings, token: await accessToken(), fetch });
  await buildStagingFrontend(options);
  const upload = compiler + "-upload", receiptFile = compiler + "-receipt.json";
  const { receiptSha256 } = materializeBuild({ compiler, upload, identity, settings, receiptFile });
  return stage({ ...options, directory: upload, buildReceipt: readFileSync(receiptFile),
    expectedBuildReceiptSha256: receiptSha256, intentStore: options.intentStore ?? fileIntentStore(dirname(compiler)) });
}
