import profile from "./ephemeral-frontend.json" with { type: "json" };
import { VERCEL_PROJECT_BINDINGS } from "./application-environment.mjs";

export const EXISTING_HOST_SYNTHETIC_PROJECT = "prj_g0158c5rJJcTIkzxLefwE4oXBp6z";

const isIPv4 = value => typeof value === "string" && /^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/u.test(value) &&
  value.split(".").every(octet => Number(octet) <= 255);

function publicDestination(value) {
  if (!isIPv4(value)) return false;
  const [first, second, third] = value.split(".").map(Number);
  return first > 0 && first < 224 && ![10, 127].includes(first) &&
    !(first === 100 && second >= 64 && second <= 127) && !(first === 169 && second === 254) &&
    !(first === 172 && second >= 16 && second <= 31) &&
    !(first === 192 && (second === 168 || (second === 0 && [0, 2].includes(third)) || (second === 88 && third === 99))) &&
    !(first === 198 && ([18, 19].includes(second) || (second === 51 && third === 100))) &&
    !(first === 203 && second === 0 && third === 113);
}

const fixtureId = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);

export function validateEphemeralFrontend(value) {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Object.keys(value).length !== (Object.hasOwn(value, "acceptance") ? 13 : 12) ||
    (Object.hasOwn(value, "acceptance") && (!value.acceptance || Object.keys(value.acceptance).length !== 2 ||
      !fixtureId(value.acceptance.courseId) || !fixtureId(value.acceptance.userId))) || ![1, 2].includes(value.version) ||
    (value.version === 2 && (!value.acceptance || value.teamId !== VERCEL_PROJECT_BINDINGS.teamId ||
      value.projectId !== EXISTING_HOST_SYNTHETIC_PROJECT || /^0+$/u.test(value.launchNonce ?? "") ||
      !publicDestination(value.gatewayIp) ||
      !/^p1-[1-9][0-9]{0,19}-1$/u.test(value.releaseId ?? ""))) ||
    !/^p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}$/u.test(value.releaseId ?? "") ||
    !/^[a-f0-9]{64}$/u.test(value.candidateSha256 ?? "") || !/^[a-f0-9]{32}$/u.test(value.launchNonce ?? "") ||
    !/^[a-f0-9]{40}$/u.test(value.frontendCommit ?? "") || !isIPv4(value.gatewayIp) ||
    !/^fixture-[a-f0-9-]{36}$/u.test(value.slug ?? "") ||
    !/^team_[A-Za-z0-9]+$/u.test(value.teamId ?? "") || !/^prj_[A-Za-z0-9]+$/u.test(value.projectId ?? "") ||
    ![value.ca, value.clientCert].every(pem => typeof pem === "string" && pem.length < 4096 &&
      /^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n?$/u.test(pem)) ||
    !Number.isFinite(Date.parse(value.expiresAt)) || new Date(value.expiresAt).toISOString() !== value.expiresAt) {
    throw new Error("Invalid synthetic frontend release profile");
  }
  return Object.freeze(value);
}

export const ephemeralFrontend = validateEphemeralFrontend(profile);

export function ephemeralVercelIdentity(env, value = ephemeralFrontend) {
  return Boolean(value && env.VERCEL_ENV === "production" && env.VERCEL_PROJECT_ID === value.projectId &&
    typeof env.VERCEL_DEPLOYMENT_ID === "string" && /^dpl_[A-Za-z0-9]+$/u.test(env.VERCEL_DEPLOYMENT_ID));
}

export function ephemeralFrontendActive(value = ephemeralFrontend, now = Date.now()) {
  return Boolean(value && Date.parse(value.expiresAt) > now);
}
