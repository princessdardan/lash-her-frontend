import { getCourseClient } from "@/lib/api-integration/course-client";
import { ephemeralFrontend, ephemeralFrontendActive, ephemeralVercelIdentity } from "@/lib/env/ephemeral-frontend.mjs";

export const dynamic = "force-dynamic";
const headers = { "cache-control": "no-store" };

export async function GET() {
  if (!ephemeralFrontend || !ephemeralFrontendActive() || !ephemeralVercelIdentity(process.env)) {
    return new Response(null, { status: 404, headers });
  }
  const { releaseId, launchNonce, candidateSha256, frontendCommit, slug } = ephemeralFrontend;
  try {
    const { course } = await getCourseClient().getCatalogCourse(slug);
    if (course.slug !== slug || course.title !== `Ephemeral course ${releaseId}`) return new Response(null, { status: 503, headers });
    return Response.json({ status: "app-read-passed", releaseId, launchNonce, candidateSha256, frontendCommit, slug,
      deploymentId: process.env.VERCEL_DEPLOYMENT_ID }, { headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}
