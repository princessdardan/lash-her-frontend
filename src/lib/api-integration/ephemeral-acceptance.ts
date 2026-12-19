import "server-only";

import { createAcademyHandler } from "./academy-handler";
import { createApplicationTokenIssuer } from "./application-jwt";
import { validateCandidateResponse } from "./candidate-validation";
import { createCourseClient } from "./course-client";
import { selectedEphemeralGateway } from "./ephemeral-gateway.mjs";
import type { GatewayRequest } from "./gateway-transport";
import { IntegrationServiceError } from "./service-errors";
import { isAcceptanceSecret } from "@/lib/env/ephemeral-acceptance-session.mjs";

type Scope = { userId: string; courseId: string; gatewayIp: string; launchNonce: string };
type Operation = "enroll" | "course" | "community";

/** A single isolated principal and transport for the ordinary Course handler and API clients. */
export async function observeEphemeralApplication(scope: Scope, operation: Operation, origin: string, workloadToken: string,
  rawSigning: string, send = selectedEphemeralGateway()) {
  const { learner, member } = JSON.parse(rawSigning) as { learner?: string; member?: string };
  if (!isAcceptanceSecret(learner) || !isAcceptanceSecret(member) || learner === member) throw new Error("Acceptance signing keys unavailable");
  const sign = createApplicationTokenIssuer({ getEnvironment: () => ({
    COURSE_LEARNER_JWT_CURRENT_SECRET: learner, COMMUNITY_MEMBER_JWT_CURRENT_SECRET: member,
  }) });
  const course = `/v1/student/courses/${scope.courseId}`, enrollment = `${course}/enrollments`;
  const idempotencyKey = `acceptance-${scope.launchNonce}`;
  const transport = async (input: GatewayRequest) => {
    if (!input.applicationToken) throw new Error("Acceptance application token required");
    const target = input.service === "course" && input.method === "POST" && input.path === enrollment &&
      input.idempotencyKey === idempotencyKey && input.body === JSON.stringify({ idempotencyKey }) ? "enroll" :
      input.method === "GET" && input.body === undefined && input.idempotencyKey === undefined ?
        (input.service === "course" && input.path === course ? "course" :
          input.service === "community" && input.path === "/v1/spaces" ? "community" : null) : null;
    if (!target) throw new Error("Request outside the synthetic course and space");
    const response = await send(`https://${scope.gatewayIp}/ephemeral/acceptance/${target}`, {
      method: input.method, headers: { authorization: `Bearer ${input.applicationToken}`, "x-lash-workload-token": workloadToken },
    });
    if (response.headers.get("x-lash-ephemeral-launch") !== scope.launchNonce) throw new Error("Acceptance launch identity differs");
    if (target === "enroll" && response.status === 200) throw new Error("Enrollment replay refused");
    return response;
  };
  if (operation === "community") {
    const response = await transport({ service: "community", method: "GET", path: "/v1/spaces",
      applicationToken: sign({ profile: "community-member", customerId: scope.userId }) });
    if (response.status !== 200) throw new Error("Community member read refused");
    const result = await response.json() as { spaces: { courseId: string }[]; next: string | null };
    validateCandidateResponse("community", "/v1/spaces", "get", response.status, result);
    if (result.next !== null || result.spaces.length > 1 || result.spaces.some(space => space.courseId !== scope.courseId)) {
      throw new Error("Unexpected Community projection");
    }
    return result.spaces.length === 1 ? "community-visible" : "not-projected";
  }
  const customer = { id: scope.userId, email: "ephemeral@example.invalid", name: null };
  const client = createCourseClient({ enabled: () => true, getCustomer: async () => customer,
    mintToken: sign, getTransport: () => transport, run: async (_kind, work) => work() });
  if (operation === "course") {
    try {
      if ((await client.getMyCourse(scope.courseId)).course.id !== scope.courseId) throw new Error("Unexpected Course identity");
      return "course-visible";
    } catch (error) {
      if (error instanceof IntegrationServiceError && error.status === 403 && error.code === "access_required") return "not-enrolled";
      throw error;
    }
  }
  const handler = createAcademyHandler("free-enrollment", { origin: () => origin, client: () => client, getCustomer: async () => customer });
  const response = await handler(new Request(`${origin}/api/academy/courses/${scope.courseId}/enrollments`, {
    method: "POST", headers: { origin, "content-type": "application/json", "x-lash-csrf": "1", "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ idempotencyKey }),
  }), { courseId: scope.courseId });
  if (!response.ok) throw new Error("Course enrollment handler refused");
  const result = await response.json();
  if (result.courseId !== scope.courseId || result.status !== "active" || result.source !== "free" || result.idempotentReplay !== false) {
    throw new Error("Fresh Course enrollment proof required");
  }
  return "enrolled";
}
