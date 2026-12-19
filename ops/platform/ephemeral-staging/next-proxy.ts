import { NextResponse, type NextRequest } from "next/server";
import { ephemeralFrontend, ephemeralFrontendActive, ephemeralVercelIdentity } from "@/lib/env/ephemeral-frontend.mjs";
import { ACCEPTANCE_COOKIE, ACCEPTANCE_PATH } from "@/lib/env/ephemeral-acceptance-session.mjs";

const inactive = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Staging inactive</title></head><body><main><h1>Staging inactive</h1><p>This temporary release has expired.</p></main></body></html>`;
const noStore = { "cache-control": "private, no-store", "x-robots-tag": "noindex, nofollow" };

export default function proxy(request: NextRequest) {
  if (!ephemeralFrontend || !ephemeralVercelIdentity(process.env)) return new Response(null, { status: 404, headers: noStore });
  if (!ephemeralFrontendActive()) return new Response(inactive, { status: 503,
    headers: { ...noStore, "content-type": "text/html; charset=utf-8" } });
  const path = request.nextUrl.pathname;
  const acceptance = Boolean(ephemeralFrontend.acceptance) && path === ACCEPTANCE_PATH && ["GET", "POST"].includes(request.method);
  if (!acceptance && (!["GET", "HEAD"].includes(request.method) || (path !== "/" && path !== `/courses/${ephemeralFrontend.slug}` &&
    path !== "/api/internal/ephemeral-staging" && path !== "/api/internal/ephemeral-staging/probe"))) {
    return new Response(null, { status: 404, headers: noStore });
  }
  const requestHeaders = new Headers(request.headers);
  requestHeaders.delete("cookie");
  const session = acceptance ? request.cookies.get(ACCEPTANCE_COOKIE)?.value : undefined;
  if (session && /^[a-f0-9.]{1,128}$/u.test(session)) requestHeaders.set("cookie", `${ACCEPTANCE_COOKIE}=${session}`);
  requestHeaders.delete("authorization");
  for (const name of [...requestHeaders.keys()]) {
    if (name.startsWith("x-lash-") && !(acceptance && name === "x-lash-csrf")) requestHeaders.delete(name);
  }
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  for (const [name, value] of Object.entries(noStore)) response.headers.set(name, value);
  // The synthetic read pages can use only first-party assets and endpoints.
  response.headers.set("content-security-policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'");
  return response;
}

export const config = { matcher: ["/((?!_next/static|favicon.ico).*)"] };
