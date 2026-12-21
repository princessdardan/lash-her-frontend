import { VERCEL_PROJECT_BINDINGS } from "../../../src/lib/env/application-environment.mjs";
import { readBoundedJson } from "../release-inputs.mjs";
import { isRevision, SOURCE_OPERATOR_ID, SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS } from "../source-policy.mjs";
import { approvedVercelTarget } from "./policy.mjs";

const ref = "refs/heads/main";
const frontend = Object.freeze({ repository: SOURCE_REPOSITORIES.frontend, repositoryId: SOURCE_REPOSITORY_IDS.frontend,
  workflowRef: SOURCE_REPOSITORIES.frontend + "/.github/workflows/ephemeral-staging.yml@" + ref });
const course = Object.freeze({ repository: SOURCE_REPOSITORIES.course, repositoryId: SOURCE_REPOSITORY_IDS.course,
  workflowRef: SOURCE_REPOSITORIES.course + "/.github/workflows/private-ephemeral-staging.yml@" + ref });
const audience = "https://github.com/princessdardan";
const client = "cl_HYyOPBNtFMfHhaUn9L4QPfTZz6TP47bp";
const exchangeUrl = "https://api.vercel.com/login/oauth/token";
const tokenPrefix = "urn:ietf:params:oauth:token-type:";
const environments = { deploy: "ephemeral-staging-vercel", acceptance: "ephemeral-staging-acceptance" };
const jwtFormat = /^(?:[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+$/u;
const bearerFormat = /^[A-Za-z0-9._~+/-]{12,8192}={0,2}$/u;

function demand(condition) {
  if (!condition) throw new Error("Vercel workload identity refused");
}

function requestUrl(value) {
  const url = new URL(value);
  demand(url.protocol === "https:" && /^[a-z0-9-]+\.actions\.githubusercontent\.com$/u.test(url.hostname) &&
    !url.username && !url.password && !url.port && !url.hash);
  url.searchParams.set("audience", audience);
  return url;
}

function requireJobClaims(jwt, env, environment, now, profile) {
  const { repository, repositoryId, workflowRef } = profile;
  demand(typeof jwt === "string" && jwt.length <= 16_384 && jwtFormat.test(jwt));
  const claims = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url"));
  if (profile === course) {
    demand(claims.event_name === "workflow_run" && claims.ref_type === "branch" &&
      claims.repository_visibility === "private" && claims.runner_environment === "github-hosted" &&
      claims.workflow_sha === env.GITHUB_SHA &&
      ((claims.job_workflow_ref === undefined && claims.job_workflow_sha === undefined) ||
        (claims.job_workflow_ref === workflowRef && claims.job_workflow_sha === env.GITHUB_SHA)));
  }
  demand(claims.iss === "https://token.actions.githubusercontent.com" && claims.aud === audience &&
    claims.repository === repository && claims.repository_id === repositoryId && claims.repository_owner_id === SOURCE_OPERATOR_ID &&
    claims.ref === ref && claims.workflow_ref === workflowRef && claims.environment === environment &&
    claims.sub === `repo:${repository}:environment:${environment}` && claims.sha === env.GITHUB_SHA &&
    claims.run_id === env.GITHUB_RUN_ID && claims.run_attempt === env.GITHUB_RUN_ATTEMPT &&
    Number.isSafeInteger(claims.exp) && claims.exp > Math.floor(now / 1000) + 15);
}

export async function exchangeVercelToken(options) {
  const { purpose } = options;
  demand(typeof purpose === "string" && Object.hasOwn(environments, purpose));
  return exchange(options, frontend, environments[purpose]);
}

// The private Course workflow has no acceptance or legacy frontend authority.
export async function exchangePrivateVercelToken(options) {
  return exchange(options, course, "private-ephemeral-staging");
}

async function exchange({ settings, env = process.env, fetch = globalThis.fetch,
  now = Date.now, mask = token => process.stdout.write(`::add-mask::${token}\n`) }, profile, environment) {
  const { repository, repositoryId, workflowRef } = profile;
  try {
    if (profile === course) {
      demand(env.GITHUB_JOB === "publish" && env.GITHUB_RUN_ATTEMPT === "1" &&
        env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA && env.RUNNER_ENVIRONMENT === "github-hosted");
    }
    demand(settings?.vercelTarget === "dedicated-synthetic" &&
      settings.vercelTeamId === VERCEL_PROJECT_BINDINGS.teamId && approvedVercelTarget(settings));
    demand(env.GITHUB_ACTIONS === "true" && env.GITHUB_REPOSITORY === repository && env.GITHUB_REPOSITORY_ID === repositoryId &&
      env.GITHUB_REPOSITORY_OWNER_ID === SOURCE_OPERATOR_ID && env.GITHUB_EVENT_NAME === "workflow_run" &&
      env.GITHUB_REF === ref && env.GITHUB_WORKFLOW_REF === workflowRef && isRevision(env.GITHUB_SHA) &&
      /^[1-9][0-9]*$/u.test(env.GITHUB_RUN_ID ?? "") && /^[1-9][0-9]*$/u.test(env.GITHUB_RUN_ATTEMPT ?? "") &&
      bearerFormat.test(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? ""));
    const oidc = await readBoundedJson(await fetch(requestUrl(env.ACTIONS_ID_TOKEN_REQUEST_URL), {
      headers: { authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
      redirect: "error", signal: AbortSignal.timeout(10_000),
    }), 24_000);
    // Vercel validates this token's signature and its project policy. The local
    // claim checks also prevent a job from exchanging the other environment's token.
    requireJobClaims(oidc.value, env, environment, now(), profile);
    mask(oidc.value);
    const result = await readBoundedJson(await fetch(exchangeUrl, {
      method: "POST", body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        client_id: client,
        subject_token_type: tokenPrefix + "id_token",
        requested_token_type: tokenPrefix + "access_token",
        team_id_or_slug: settings.vercelTeamId,
        subject_token: oidc.value,
      }),
      redirect: "error", signal: AbortSignal.timeout(10_000),
    }), 24_000);
    demand(typeof result.access_token === "string" && bearerFormat.test(result.access_token) &&
      /^bearer$/iu.test(result.token_type ?? "") && Number.isSafeInteger(result.expires_in) &&
      result.expires_in >= 330 && result.expires_in <= 600 &&
      (result.issued_token_type == null || result.issued_token_type === tokenPrefix + "access_token"));
    mask(result.access_token);
    return result.access_token;
  } catch {
    // Remote bodies and URLs may carry credentials. Only the normalized error escapes.
    throw new Error("Vercel staging workload identity exchange refused");
  }
}
