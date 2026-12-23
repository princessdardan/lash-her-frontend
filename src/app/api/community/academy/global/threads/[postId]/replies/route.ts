import { communityRequest } from "@/lib/api-integration/community-discussions";

export async function POST(request: Request, { params }: { params: Promise<{ postId: string }> }) {
  return communityRequest(request, "academyGlobalReply", (await params).postId);
}
