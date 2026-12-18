import { chatReadKey } from "@/lib/community/session";
import { notFound } from "next/navigation";
import { CommunityModeration } from "@/components/community/community-moderation";
import { CommunityView } from "@/components/community/community-view";
import {
  communityReadsEnabled,
  communityWritesEnabled,
  communityMediaEnabled,
} from "@/lib/api-integration/community-discussions";
import { requireAdminActor } from "@/lib/admin/auth";
import { AdminAuthError } from "@/lib/admin/types";
import {
  canPublishCommunity,
  communityCapabilitiesForActor,
} from "@/lib/api-integration/staff-capabilities";
import { validLearningId } from "@/lib/learning/presentation";

export default async function CommunityPage({
  searchParams,
}: {
  searchParams: Promise<{
    courseId?: string;
    postId?: string;
    global?: string;
  }>;
}) {
  if (!communityReadsEnabled()) notFound();
  const actor = await requireAdminActor().catch((error) => {
    if (error instanceof AdminAuthError) notFound();
    throw error;
  });
  const editor = canPublishCommunity(actor);
  const moderator = communityCapabilitiesForActor(actor).includes(
    "community-moderator",
  );
  if (actor.developerMode || (!editor && !moderator)) notFound();
  const { courseId, postId, global } = await searchParams;
  if (
    (courseId !== undefined && !validLearningId(courseId)) ||
    (postId !== undefined && !validLearningId(postId)) ||
    (global !== undefined &&
      (global !== "1" || !editor || courseId || postId)) ||
    (courseId && postId)
  )
    notFound();
  const writes = communityWritesEnabled();
  return (
    <div className="space-y-12">
      {editor && (
        <CommunityView
          readKey={
            courseId ? chatReadKey("staff", actor.user.id, courseId) : undefined
          }
          key={courseId ?? postId ?? (global ? "global" : "spaces")}
          globalChat={global === "1"}
          editor
          scope={courseId ? { courseId } : postId ? { postId } : {}}
          writes={writes}
          mediaEnabled={communityMediaEnabled()}
          academyEnabled={false}
        />
      )}
      {moderator && !global && !courseId && !postId && (
        <CommunityModeration writes={writes} />
      )}
    </div>
  );
}
