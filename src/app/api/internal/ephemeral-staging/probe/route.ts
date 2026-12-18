import { headers as requestHeaders } from "next/headers";
import { selectedEphemeralGateway } from "@/lib/api-integration/ephemeral-gateway.mjs";
import { ephemeralFrontend, ephemeralFrontendActive, ephemeralVercelIdentity } from "@/lib/env/ephemeral-frontend.mjs";

export const dynamic = "force-dynamic";
const headers = { "cache-control": "no-store" };

export async function GET() {
  if (!ephemeralFrontend || !ephemeralFrontendActive() || !ephemeralVercelIdentity(process.env)) {
    return new Response(null, { status: 404, headers });
  }
  const { gatewayIp, slug, launchNonce, releaseId } = ephemeralFrontend;
  const url = `https://${gatewayIp}/course/v1/courses/${slug}`;
  try {
    const token = (await requestHeaders()).get("x-vercel-oidc-token");
    if (!token) return new Response(null, { status: 503, headers });
    const send = selectedEphemeralGateway();
    const denied = await send(url);
    if (denied.status !== 401) return new Response(null, { status: 503, headers });
    const accepted = await send(url, { headers: { "x-lash-workload-token": token } });
    if (!accepted.ok || (await accepted.json())?.course?.slug !== slug) return new Response(null, { status: 503, headers });
    return Response.json({ status: "gateway-probe-passed", launchNonce, releaseId }, { headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}
