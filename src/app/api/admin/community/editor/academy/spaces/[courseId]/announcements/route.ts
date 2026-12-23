import { communityRequest } from "@/lib/api-integration/community-discussions";

export async function POST(request: Request, { params }: { params: Promise<{ courseId: string }> }) {
  return communityRequest(request, "announceCourseUpdate", (await params).courseId);
}
