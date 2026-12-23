import { CommunityNotifications } from "@/components/community/community-notifications";
import { LearningShell } from "@/components/learning/shared";
import { communityWritesEnabled } from "@/lib/api-integration/community-discussions";
import { requireCommunitySession } from "@/lib/community/session";
import { academyNotifications } from "@/lib/learning/academy-paths";

export const metadata = { title: "Notifications | Lash Her Academy", robots: { index: false, follow: false } };

export default async function AcademyNotificationsPage() {
  await requireCommunitySession(academyNotifications);
  return <LearningShell><CommunityNotifications academy writes={communityWritesEnabled()} /></LearningShell>;
}
