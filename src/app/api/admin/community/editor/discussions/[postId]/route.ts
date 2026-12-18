import { communityRequest } from "@/lib/api-integration/community-discussions";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: { params: Promise<{ postId: string }> },
) {
  return communityRequest(
    request,
    "editorThread",
    (await context.params).postId,
  );
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ postId: string }> },
) {
  return communityRequest(request, "configure", (await context.params).postId);
}
