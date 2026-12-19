import "server-only";

import { randomUUID } from "node:crypto";
import { getVercelOidcToken } from "@vercel/oidc";
import { ephemeralFrontend } from "@/lib/env/ephemeral-frontend.mjs";
import { selectedEphemeralGateway } from "./ephemeral-gateway.mjs";
import { OWNER_AUTHORING_HEADER } from "../../../ops/gateway/staging-owner-authoring.mjs";
import { REVIEW_NOTIFICATIONS_HEADER } from "../../../ops/gateway/staging-review-notifications.mjs";
import routes from "../../../ops/gateway/routes.json";
import { getApplicationEnvironment } from "@/lib/env/application-environment.server";
import { INTERACTIVE_GATEWAY_PROOF_HEADER, interactiveCourseGatewayProof } from "@/lib/writer-admission/interactive-proof";
import { p406LearnerReadProof } from "@/lib/writer-admission/p406-learner-read";

export type GatewayRequest = {
  service?: "course" | "community";
  communityApplication?: boolean;
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  applicationToken?: string;
  idempotencyKey?: string;
  stagingReviewMediaProof?: string;
  stagingReviewCourseProof?: string;
  stagingOwnerAuthoringProof?: string;
  stagingReviewDiscussionsProof?: string;
  stagingReviewNotificationsProof?: string;
  p407CourseProof?: string;
  body?: string;
  signal?: AbortSignal;
};

export class GatewayTransportError extends Error {
  constructor(readonly code: "configuration" | "route" | "authorization" | "unavailable" | "response") {
    super(`Gateway transport ${code}`);
    this.name = "GatewayTransportError";
  }
}

export function createGatewayTransport(config: {
  origin: string;
  getWorkloadToken?: () => Promise<string>;
  fetch?: typeof globalThis.fetch;
}) {
  let origin: URL;
  try { origin = new URL(config.origin); }
  catch { throw new GatewayTransportError("configuration"); }
  if (origin.protocol !== "https:" || origin.username || origin.password ||
      origin.pathname !== "/" || origin.search || origin.hash) throw new GatewayTransportError("configuration");
  const getToken = config.getWorkloadToken ?? getVercelOidcToken;
  const fetch = config.fetch ?? globalThis.fetch;

  return async (input: GatewayRequest): Promise<Response> => {
    const service = input.service ?? "course";
    if (service !== "course" && service !== "community") throw new GatewayTransportError("route");
    if (!/^\/v1\/[A-Za-z0-9/_-]+(?:\?[^#\s\\]*)?$/u.test(input.path) ||
        input.path.length > 4089 || input.path.split("?", 1)[0].includes("//")) throw new GatewayTransportError("route");
    const pathname = input.path.split("?", 1)[0];
    const communityApplication = input.communityApplication === true;
    const route = routes.find((route) => ("service" in route ? route.service : "course") === service && route.auth !== "webhook" && route.method === input.method &&
      ("communityApplication" in route && route.communityApplication === true) === communityApplication &&
      new RegExp(`^${route.path.replace(/\{[^}]+\}/gu, "[A-Za-z0-9_-]+")}$`, "u").test(pathname));
    if (!route) throw new GatewayTransportError("route");
    const learnerReadProof = service === "course" && input.method === "GET" &&
      origin.origin === "https://api-p407.lashher.com" ? p406LearnerReadProof(input.path) : undefined;
    const isolatedCourseProof = input.p407CourseProof ?? learnerReadProof;
    if (input.p407CourseProof && (
      origin.origin !== "https://api-p407.lashher.com" || service !== "course" ||
      !/^[a-f0-9]{64}$/u.test(input.p407CourseProof) ||
      !["GET /v1/internal/checkout-offer", "POST /v1/internal/entitlements/grants",
        "POST /v1/internal/entitlements/revocations"].includes(`${input.method} ${pathname}`)
    )) throw new GatewayTransportError("authorization");
    const scopedMedia = "stagingReviewMedia" in route && route.stagingReviewMedia === true;
    if (scopedMedia !== Boolean(input.stagingReviewMediaProof) ||
        (scopedMedia && getApplicationEnvironment() !== "staging")) throw new GatewayTransportError("authorization");
    const scopedDiscussions = "stagingReviewDiscussions" in route && route.stagingReviewDiscussions === true;
    const scopedNotifications = "stagingReviewNotifications" in route && route.stagingReviewNotifications === true;
    const notificationProof = Boolean(input.stagingReviewNotificationsProof);
    if (scopedDiscussions !== Boolean(input.stagingReviewDiscussionsProof || (notificationProof && scopedDiscussions)) ||
        (scopedNotifications && !notificationProof) ||
        (notificationProof && (input.stagingReviewDiscussionsProof || service !== "community" || route.auth !== "application" ||
          (!scopedNotifications && !(scopedDiscussions && input.method === "POST" && pathname.endsWith("/comments"))))) ||
        ((scopedDiscussions || scopedNotifications) && getApplicationEnvironment() !== "staging"))
      throw new GatewayTransportError("authorization");
    if (input.stagingReviewCourseProof && (service !== "course" || getApplicationEnvironment() !== "staging"))
      throw new GatewayTransportError("authorization");
    if (input.stagingOwnerAuthoringProof && (service !== "course" || route.auth !== "application" ||
        (input.method !== "POST" && input.method !== "PATCH") || !input.body ||
        getApplicationEnvironment() !== "staging")) throw new GatewayTransportError("authorization");
    if (route.auth === "application" && !input.applicationToken) throw new GatewayTransportError("authorization");
    if (input.applicationToken && (input.applicationToken.length > 8192 || !/^[A-Za-z0-9._~-]+$/u.test(input.applicationToken))) throw new GatewayTransportError("authorization");
    if (input.idempotencyKey && !/^[A-Za-z0-9._:-]{1,255}$/u.test(input.idempotencyKey)) throw new GatewayTransportError("authorization");
    if (input.body !== undefined && (input.method === "GET" || Buffer.byteLength(input.body) > 1024 * 1024)) throw new GatewayTransportError("route");
    const deadline = AbortSignal.timeout(10_000);
    const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
    try {
      signal.throwIfAborted();
      // Called in the current function context for every outbound request.
      const token = await abortableToken(getToken, signal);
      signal.throwIfAborted();
      if (!token || token.length > 16_384 || !/^[A-Za-z0-9._-]+$/u.test(token)) throw new Error("Missing workload proof");
      const requestId = randomUUID();
      const url = new URL(`/${service}${input.path}`, origin);
      const headers: Record<string, string> = {
        accept: "application/json", "x-lash-workload-token": token, "x-request-id": requestId,
      };
      if (communityApplication) headers["x-lash-community-application"] = "1";
      if (input.stagingReviewMediaProof) headers["x-lash-staging-review-media"] = input.stagingReviewMediaProof;
      if (input.stagingOwnerAuthoringProof) headers[OWNER_AUTHORING_HEADER] = input.stagingOwnerAuthoringProof;
      if (input.stagingReviewCourseProof) headers["x-lash-staging-review-course"] = input.stagingReviewCourseProof;
      if (input.stagingReviewNotificationsProof) headers[REVIEW_NOTIFICATIONS_HEADER] = input.stagingReviewNotificationsProof;
      if (isolatedCourseProof) headers["x-lash-p407-course-proof"] = isolatedCourseProof;
      if (input.stagingReviewDiscussionsProof) headers["x-lash-staging-review-discussions"] = input.stagingReviewDiscussionsProof;
      if (input.applicationToken) headers.authorization = `Bearer ${input.applicationToken}`;
      if (input.idempotencyKey) headers["x-idempotency-key"] = input.idempotencyKey;
      if (input.body !== undefined) headers["content-type"] = "application/json";
      if (service === "course" && !input.stagingReviewCourseProof && !input.stagingOwnerAuthoringProof && !pathname.startsWith("/v1/internal/")) {
        const proof = await interactiveCourseGatewayProof({ url, requestId, method: input.method, body: input.body,
          applicationToken: input.applicationToken, idempotencyKey: input.idempotencyKey });
        if (proof) headers[INTERACTIVE_GATEWAY_PROOF_HEADER] = proof;
      }
      signal.throwIfAborted();
      const response = await fetch(url, {
        method: input.method, headers, body: input.body, signal,
        redirect: "manual", cache: "no-store",
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new GatewayTransportError("response");
      }
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        if (reader) while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.byteLength;
          if (length > 8 * 1024 * 1024) {
            await reader.cancel();
            throw new GatewayTransportError("response");
          }
          chunks.push(chunk.value);
        }
      } finally { reader?.releaseLock(); }
      const resultHeaders = new Headers({ "cache-control": "no-store" });
      for (const name of ["content-type", "retry-after", "x-request-id"]) {
        const value = response.headers.get(name);
        if (value !== null && (name !== "x-request-id" || /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value)) &&
          (name !== "retry-after" || /^[0-9]{1,5}$/u.test(value))) resultHeaders.set(name, value);
      }
      return new Response(response.status === 204 ? null : Buffer.concat(chunks), {
        status: response.status, headers: resultHeaders,
      });
    } catch (error) {
      if (error instanceof GatewayTransportError) throw error;
      // SDK and network errors can include credentials/URLs; never propagate them.
      throw new GatewayTransportError("unavailable");
    }
  };
}

async function abortableToken(getToken: () => Promise<string>, signal: AbortSignal) {
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      getToken(),
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(new GatewayTransportError("unavailable"));
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export function getGatewayTransport() {
  if (ephemeralFrontend) {
    return createGatewayTransport({
      origin: `https://${ephemeralFrontend.gatewayIp}`,
      fetch: selectedEphemeralGateway(),
      getWorkloadToken: async () => {
        const { headers } = await import("next/headers");
        return (await headers()).get("x-vercel-oidc-token") ?? "";
      },
    });
  }
  const environment = getApplicationEnvironment();
  const origin = process.env[environment === "production" ? "API_GATEWAY_PRODUCTION_ORIGIN" : "API_GATEWAY_STAGING_ORIGIN"];
  if (!origin || environment === "local") throw new GatewayTransportError("configuration");
  return createGatewayTransport({ origin });
}
