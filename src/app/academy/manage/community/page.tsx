import { notFound } from "next/navigation";
import { CommunityView } from "@/components/community/community-view";
import { communityMediaEnabled, communityReadsEnabled, communityWritesEnabled } from "@/lib/api-integration/community-discussions";
import { chatReadKey } from "@/lib/community/session";
import { manageAcademy } from "@/lib/learning/academy-paths";
import { requireAcademyStaff } from "@/lib/learning/academy-staff";
import { validLearningId } from "@/lib/learning/presentation";

export default async function ManageAcademyCommunity({ searchParams }: {
  searchParams: Promise<{ courseId?: string; postId?: string; global?: string }>;
}) {
  const actor = await requireAcademyStaff();
  if (!communityReadsEnabled()) notFound();
  const { courseId, postId, global } = await searchParams;
  if (
    (courseId !== undefined && (typeof courseId !== "string" || !validLearningId(courseId))) ||
    (postId !== undefined && (typeof postId !== "string" || !validLearningId(postId))) ||
    (global !== undefined && (global !== "1" || courseId || postId)) ||
    (courseId && postId)
  ) notFound();
  return <CommunityView
    key={courseId ?? postId ?? global}
    scope={courseId ? { courseId } : postId ? { postId } : {}}
    editor editorHome={`${manageAcademy}/community`} announcements
    globalChat={global === "1"}
    academyEnabled={false}
    writes={communityWritesEnabled()}
    mediaEnabled={communityMediaEnabled()}
    readKey={courseId ? chatReadKey("staff", actor.user.id, courseId) : undefined}
  />;
}
