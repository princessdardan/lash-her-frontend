import { NextResponse, type NextRequest } from "next/server";
import { observeEphemeralApplication } from "@/lib/api-integration/ephemeral-acceptance";
import { ephemeralFrontend, ephemeralFrontendActive, ephemeralVercelIdentity } from "@/lib/env/ephemeral-frontend.mjs";
import { ACCEPTANCE_COOKIE, equalAcceptanceSecret, hasAcceptanceMutationHeaders, isAcceptanceSecret, isChallenge, issueAcceptanceSession,
  readAcceptanceSession, SESSION_SECONDS } from "@/lib/env/ephemeral-acceptance-session.mjs";

export const dynamic = "force-dynamic";
const headers = { "cache-control": "private, no-store" };
const empty = (status: number) => new Response(null, { status, headers });
const origin = () => `https://${process.env.VERCEL_URL}`;

function context() {
  const key = process.env.EPHEMERAL_ACCEPTANCE_KEY;
  if (!ephemeralFrontend?.acceptance || !ephemeralFrontendActive() ||
    !ephemeralVercelIdentity(process.env) || !/^[a-z0-9-]+\.vercel\.app$/u.test(process.env.VERCEL_URL ?? "") ||
    typeof key !== "string" || !isAcceptanceSecret(key) || !process.env.VERCEL_DEPLOYMENT_ID) return null;
  return { key, deploymentId: process.env.VERCEL_DEPLOYMENT_ID, profile: ephemeralFrontend };
}

async function body(request: NextRequest) {
  const reader = request.body?.getReader();
  let result = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    if (!reader) return null;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (result.length + part.value.byteLength > 512) return null;
      result += decoder.decode(part.value, { stream: true });
    }
    return JSON.parse(result + decoder.decode());
  } catch { return null; }
  finally { await reader?.cancel().catch(() => {}); }
}

async function check(
  request: NextRequest, operation: "enroll" | "course" | "community", scope: NonNullable<ReturnType<typeof context>>, challenge: string,
) {
  const token = request.headers.get("x-vercel-oidc-token");
  if (!token) return empty(503);
  try {
    const state = await observeEphemeralApplication({ ...scope.profile.acceptance, gatewayIp: scope.profile.gatewayIp,
      launchNonce: scope.profile.launchNonce }, operation, origin(), token, process.env.EPHEMERAL_ACCEPTANCE_SIGNING ?? "");
    return NextResponse.json({ state, launchNonce: scope.profile.launchNonce, deploymentId: scope.deploymentId, challenge }, { headers });
  } catch { return empty(503); }
}

export async function GET(request: NextRequest) {
  const scope = context();
  if (!scope) return empty(404);
  const challenge = readAcceptanceSession(request.cookies.get(ACCEPTANCE_COOKIE)?.value, scope.key, scope.deploymentId, scope.profile);
  if (!challenge) return empty(401);
  const target = request.nextUrl.searchParams.get("check");
  if (target === "session") return NextResponse.json({ state: "authenticated", challenge, deploymentId: scope.deploymentId,
    launchNonce: scope.profile.launchNonce }, { headers });
  if (target !== "course" && target !== "community") return empty(400);
  return check(request, target, scope, challenge);
}

export async function POST(request: NextRequest) {
  const scope = context();
  if (!scope) return empty(404);
  if (!hasAcceptanceMutationHeaders(request.headers, origin())) return empty(403);
  const input = await body(request);
  if (!input || typeof input !== "object") return empty(400);
  if (input.operation === "sign-in") {
    if (Object.keys(input).length !== 3 || !isChallenge(input.challenge) || !equalAcceptanceSecret(scope.key, input.proof)) return empty(401);
    const response = NextResponse.json({ state: "signed-in" }, { headers });
    response.cookies.set(ACCEPTANCE_COOKIE, issueAcceptanceSession(scope.key, scope.deploymentId, scope.profile, input.challenge),
      { secure: true, sameSite: "strict", httpOnly: true, path: "/", maxAge: SESSION_SECONDS });
    return response;
  }
  if (Object.keys(input).length !== 1) return empty(400);
  const challenge = readAcceptanceSession(request.cookies.get(ACCEPTANCE_COOKIE)?.value, scope.key, scope.deploymentId, scope.profile);
  if (!challenge) return empty(401);
  if (input.operation === "enroll") return check(request, "enroll", scope, challenge);
  if (input.operation !== "sign-out") return empty(400);
  const response = new NextResponse(null, { status: 204, headers });
  response.cookies.set(ACCEPTANCE_COOKIE, "", { secure: true, sameSite: "strict", httpOnly: true, path: "/", maxAge: 0 });
  return response;
}
