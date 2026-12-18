import { createHmac, timingSafeEqual } from "node:crypto";

export const ACCEPTANCE_COOKIE = "__Host-lash-ephemeral-acceptance";
export const SESSION_SECONDS = 5 * 60;
export const ACCEPTANCE_PATH = "/api/internal/ephemeral-staging/acceptance";
export const isAcceptanceSecret = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
export const isChallenge = value => typeof value === "string" && /^[a-f0-9]{32}$/u.test(value);

export function hasAcceptanceMutationHeaders(headers, origin) {
  const fetchSite = headers.get("sec-fetch-site");
  return headers.get("origin") === origin && headers.get("x-lash-csrf") === "1" &&
    (fetchSite === null || fetchSite === "same-origin") && headers.get("content-type") === "application/json";
}

export function equalAcceptanceSecret(expected, supplied) {
  return isAcceptanceSecret(expected) && isAcceptanceSecret(supplied) &&
    timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(supplied, "hex"));
}

function mac(secret, deploymentId, profile, bytes) {
  return createHmac("sha256", Buffer.from(secret, "hex")).update(JSON.stringify([
    "ephemeral-acceptance-v1", deploymentId, profile.releaseId, profile.launchNonce, profile.candidateSha256, bytes,
  ])).digest("hex");
}

export function issueAcceptanceSession(secret, deploymentId, profile, challenge, now = Date.now()) {
  if (!isAcceptanceSecret(secret) || !isChallenge(challenge) || !(Date.parse(profile.expiresAt) > now)) throw new Error("Acceptance session refused");
  const exp = Math.min(now + SESSION_SECONDS * 1000, Date.parse(profile.expiresAt));
  const bytes = `${challenge}.${exp}`;
  return `${bytes}.${mac(secret, deploymentId, profile, bytes)}`;
}

export function readAcceptanceSession(token, secret, deploymentId, profile, now = Date.now()) {
  if (typeof token !== "string" || token.length > 128 || !isAcceptanceSecret(secret)) return null;
  const [challenge, timestamp, signature, extra] = token.split(".");
  if (extra !== undefined || !isChallenge(challenge) || !/^\d{13}$/u.test(timestamp ?? "") ||
    !(Number(timestamp) > now && Number(timestamp) <= now + SESSION_SECONDS * 1000 && Number(timestamp) <= Date.parse(profile.expiresAt)) ||
    !equalAcceptanceSecret(mac(secret, deploymentId, profile, `${challenge}.${timestamp}`), signature)) return null;
  return challenge;
}
