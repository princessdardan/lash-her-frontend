import { communityRequest } from "@/lib/api-integration/community-discussions";

export function GET(request: Request) {
  return communityRequest(request, "academyNotifications");
}
