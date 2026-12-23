import { communityRequest } from "@/lib/api-integration/community-discussions";

type Context = { params: Promise<{ postId: string }> };

export async function GET(request: Request, { params }: Context) {
  return communityRequest(request, "globalThreadMute", (await params).postId);
}

export async function PUT(request: Request, { params }: Context) {
  return communityRequest(request, "setGlobalThreadMute", (await params).postId);
}
