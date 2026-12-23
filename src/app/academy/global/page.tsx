import { CommunityView } from "@/components/community/community-view";
import { LearningShell } from "@/components/learning/shared";
import { requireCommunitySession } from "@/lib/community/session";
import { academyGlobal } from "@/lib/learning/academy-paths";

export const metadata = { title: "Global chat | Lash Her Academy", robots: { index: false, follow: false } };

export default async function GlobalChatPage() {
  await requireCommunitySession(academyGlobal);
  return <LearningShell><CommunityView scope={{}} academy={{}} academyEnabled={false} globalChat
    writes={false} /></LearningShell>;
}
