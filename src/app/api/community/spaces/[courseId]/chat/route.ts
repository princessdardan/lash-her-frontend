import { communityRequest } from "@/lib/api-integration/community-discussions";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: { params: Promise<{ courseId: string }> },
) {
  return communityRequest(request, "chat", (await context.params).courseId);
}

export async function POST(
  request: Request,
  context: { params: Promise<{ courseId: string }> },
) {
  return communityRequest(request, "message", (await context.params).courseId);
}
