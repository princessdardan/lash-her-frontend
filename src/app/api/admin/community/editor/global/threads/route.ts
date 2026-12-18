import { communityRequest } from "@/lib/api-integration/community-discussions";

export const runtime = "nodejs";

export async function GET(request: Request) {
  return communityRequest(request, "editorGlobalThreads");
}

export async function POST(request: Request) {
  return communityRequest(request, "broadcast");
}
