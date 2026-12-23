import { CommunityModeration } from "@/components/community/community-moderation";
import { communityReadsEnabled, communityWritesEnabled } from "@/lib/api-integration/community-discussions";
import { requireAcademyStaff } from "@/lib/learning/academy-staff";

export default async function AcademyModeration() {
  await requireAcademyStaff(true);
  if (!communityReadsEnabled()) return <p role="status">Community moderation is unavailable.</p>;
  return <CommunityModeration writes={communityWritesEnabled()} />;
}
