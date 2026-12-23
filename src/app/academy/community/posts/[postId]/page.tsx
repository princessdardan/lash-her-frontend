import { notFound } from "next/navigation";
import { AcademyPostLink } from "@/components/academy/post-link";
import { LearningShell } from "@/components/learning/shared";
import { requireCommunitySession } from "@/lib/community/session";
import { academyDiscussion } from "@/lib/learning/academy-paths";
import { validLearningId } from "@/lib/learning/presentation";

export default async function AcademyPostPage({ params }: { params: Promise<{ postId: string }> }) {
  const { postId } = await params;
  if (!validLearningId(postId)) notFound();
  await requireCommunitySession(academyDiscussion(postId));
  return <LearningShell><AcademyPostLink postId={postId} /></LearningShell>;
}
