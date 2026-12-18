import { request } from "node:https";
import { jwtVerify } from "jose";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const secret = /^[0-9a-f]{64}$/u;

export function validEphemeralAcceptance(config) {
  const value = config.ephemeralAcceptance;
  return value === undefined || (config.ephemeralClientCaFile && config.ephemeralCourseSlug &&
    config.appEnv === "staging" && value && Object.keys(value).length === 6 &&
    uuid.test(value.courseId) && uuid.test(value.userId) && secret.test(value.learnerKey) && secret.test(value.memberKey) &&
    value.learnerKey !== value.memberKey && /^[a-f0-9]{32}$/u.test(value.launchNonce) &&
    Number.isFinite(Date.parse(value.expiresAt)) && new Date(value.expiresAt).toISOString() === value.expiresAt);
}

export async function verifyEphemeralPrincipal(scope, operation, authorization) {
  if (typeof authorization !== "string" || authorization.length > 2048 ||
    !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(authorization)) return false;
  const community = operation === "community";
  try {
    const { payload } = await jwtVerify(authorization.slice(7), Buffer.from(community ? scope.memberKey : scope.learnerKey), {
      algorithms: ["HS256"], issuer: "lash-her-frontend", subject: scope.userId,
      audience: community ? "lash-her-community-api:member" : "lash-her-course-api:learner",
      maxTokenAge: "300s", requiredClaims: ["exp", "iat", "jti"],
    });
    return payload.version === 1 && Number.isSafeInteger(payload.iat) && Number.isSafeInteger(payload.exp) &&
      payload.exp - payload.iat <= 300;
  } catch { return false; }
}

/** Three operations on one owned fixture, separate from ordinary admission. */
export function ephemeralAcceptanceOperation(config, method, target, now = Date.now()) {
  const scope = config.ephemeralAcceptance;
  if (!scope || now >= Date.parse(scope.expiresAt)) return null;
  if (method === "POST" && target === "/ephemeral/acceptance/enroll") return "enroll";
  if (method === "GET" && target === "/ephemeral/acceptance/course") return "course";
  if (method === "GET" && target === "/ephemeral/acceptance/community") return "community";
  return null;
}

function upstreamRequest(origin, options, body, send) {
  return new Promise((resolve, reject) => {
    const upstream = send(new URL(origin), options, response => {
      const chunks = [];
      let size = 0;
      response.on("data", chunk => {
        size += chunk.length;
        if (size > 131_072) response.destroy(new Error("Ephemeral acceptance response exceeded limit"));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        try { resolve({ status: response.statusCode, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch { reject(new Error("Invalid ephemeral acceptance response")); }
      });
    });
    upstream.on("error", reject);
    upstream.end(body || undefined);
  });
}

export async function requestEphemeralAcceptance(config, operation, authorization, agent, send = request) {
  const { courseId, launchNonce } = config.ephemeralAcceptance;
  const community = operation === "community";
  const enroll = operation === "enroll";
  if (!["community", "enroll", "course"].includes(operation)) throw new Error("Unknown ephemeral acceptance operation");
  const method = enroll ? "POST" : "GET";
  const target = community ? "/v1/spaces" : `/v1/student/courses/${courseId}${enroll ? "/enrollments" : ""}`;
  const now = Date.now();
  if (now >= Date.parse(config.ephemeralAcceptance.expiresAt)) throw new Error("Ephemeral acceptance deadline expired");
  const idempotencyKey = `acceptance-${launchNonce}`;
  const body = enroll ? JSON.stringify({ idempotencyKey }) : "";
  const headers = { authorization, accept: "application/json",
    ...(enroll ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), "x-idempotency-key": idempotencyKey } : {}) };
  return upstreamRequest(community ? config.communityOrigin : config.courseOrigin, {
    agent, method, path: target, headers, signal: AbortSignal.timeout(5000),
  }, body, send);
}
