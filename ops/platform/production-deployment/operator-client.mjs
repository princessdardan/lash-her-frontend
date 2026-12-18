import { readBoundedJson } from "../release-inputs.mjs";
import { PRODUCTION_ORIGIN, sha256, stableJson, verifyOperatorEnvelope } from "./policy.mjs";

const maxResponse = 96_000;
const jwt = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;

// Only the opt-in workflow calls this client. Unit tests inject an offline
// transport while the hosted path fixes the endpoint and both OIDC audiences.
export function productionOperator(env, fetch = globalThis.fetch) {
  if (env.EPHEMERAL_PRODUCTION_DEPLOY_ENABLED !== "true" || !env.PRODUCTION_OPERATOR_PUBLIC_KEY) {
    throw new Error("Reviewed production operator disabled or unavailable");
  }
  const oidcEndpoint = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  const runnerToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  const key = env.PRODUCTION_OPERATOR_PUBLIC_KEY;
  if (oidcEndpoint.protocol !== "https:" || !oidcEndpoint.hostname.endsWith(".actions.githubusercontent.com") ||
    oidcEndpoint.username || oidcEndpoint.password || oidcEndpoint.port || oidcEndpoint.hash || !runnerToken) {
    throw new Error("GitHub-hosted OIDC endpoint required");
  }
  async function token(audience) {
    const endpoint = new URL(oidcEndpoint);
    endpoint.searchParams.set("audience", `${PRODUCTION_ORIGIN}/${audience}`);
    const reply = await readBoundedJson(await fetch(endpoint, {
      headers: { authorization: `Bearer ${runnerToken}` }, redirect: "error", signal: AbortSignal.timeout(10_000),
    }), 16_000);
    if (typeof reply.value !== "string" || reply.value.length > 12_000 || !jwt.test(reply.value)) {
      throw new Error("GitHub release identity unavailable");
    }
    return reply.value;
  }
  async function call(method, path, audience, kind, data) {
    const auth = await token(audience);
    const reply = await readBoundedJson(await fetch(`${PRODUCTION_ORIGIN}${path}`, {
      method, redirect: "error", signal: AbortSignal.timeout(audience === "preflight" ? 5 * 60_000 : 30_000),
      headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
      ...(data === undefined ? {} : { body: stableJson(data) }),
    }), maxResponse);
    return verifyOperatorEnvelope(reply, key, kind);
  }
  return {
    preflight: binding => call("POST", "/v1/production/preflight", "preflight", "production-preflight", binding),
    submit: request => call("POST", "/v1/production/executions", "execute", "production-execution", request),
    observe: request => call("GET", `/v1/production/executions/${sha256(stableJson(request))}`, "execute", "production-execution"),
  };
}
