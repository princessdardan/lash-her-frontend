import { notFound } from "next/navigation";
import { CommunityView } from "@/components/community/community-view";
import { LearningShell } from "@/components/learning/shared";
import { communityWritesEnabled } from "@/lib/api-integration/community-discussions";
import { getCourseClient } from "@/lib/api-integration/course-client";
import { requireCommunitySession } from "@/lib/community/session";
import { academyGlobal } from "@/lib/learning/academy-paths";
import { readLearningPage } from "@/lib/learning/page-result";
import { validLearningId } from "@/lib/learning/presentation";

export const metadata = { title: "Global chat | Lash Her Academy", robots: { index: false, follow: false } };

export default async function GlobalThreadPage({ params }: { params: Promise<{ postId: string }> }) {
  const { postId } = await params;
  if (!validLearningId(postId)) notFound();
  await requireCommunitySession(`${academyGlobal}/${postId}`);
  const result = await readLearningPage(() => getCourseClient().listMyCourses());
  const enrollmentCourseId = result.data?.courses.find((course) => course.status === "published")?.id;
  return <LearningShell><CommunityView key={postId} scope={{ postId }} academy={{}}
    academyEnabled={false} writes={communityWritesEnabled()} canReply={Boolean(enrollmentCourseId)}
    enrollmentCourseId={enrollmentCourseId} expectedGlobal /></LearningShell>;
}
