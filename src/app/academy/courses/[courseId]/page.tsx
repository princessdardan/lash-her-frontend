import Link from "next/link";
import { notFound } from "next/navigation";
import { CourseTabs } from "@/components/academy/course-tabs";
import { CommunityView } from "@/components/community/community-view";
import { CommunityMembers } from "@/components/community/community-members";
import { communityMediaEnabled, communityWritesEnabled } from "@/lib/api-integration/community-discussions";
import { chatReadKey, communityPagesEnabled } from "@/lib/community/session";
import { getCustomerActor } from "@/lib/customer-auth/session";
import { academyOffer } from "@/lib/learning/academy-paths";
import { getCourseClient } from "@/lib/api-integration/course-client";
import { readLearningPage } from "@/lib/learning/page-result";
import { learningRoutesEnabled } from "@/lib/learning/rollout";
import { lessonHref, validLearningId } from "@/lib/learning/presentation";
import { readInteractiveBrowserRequest } from "@/lib/writer-admission/interactive-proof";
import {
  LearningFailure,
  LearningShell,
} from "@/components/learning/shared";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "My course | LASH HER Academy",
  robots: { index: false, follow: false },
};
export default async function AcademyCoursePage({
  params,
  searchParams,
}: {
  params: Promise<{ courseId: string }>;
  searchParams: Promise<{ tab?: string; lesson?: string; post?: string; member?: string; ask?: string }>;
}) {
  if (!learningRoutesEnabled()) notFound();
  const { courseId } = await params;
  if (!validLearningId(courseId)) notFound();
  const { tab = "lessons", lesson, post, member, ask } = await searchParams;
  if (
    (tab !== "lessons" && tab !== "posts" && tab !== "chat" && tab !== "members") ||
    (lesson !== undefined && (typeof lesson !== "string" || !validLearningId(lesson))) ||
    (post !== undefined && (tab !== "posts" || typeof post !== "string" || !validLearningId(post))) ||
    (member !== undefined && (tab !== "members" || typeof member !== "string" || !validLearningId(member))) ||
    (ask !== undefined && (tab !== "chat" || ask !== "1" || !lesson))
  ) notFound();
  const path = `/academy/courses/${courseId}`;
  const scope = await readInteractiveBrowserRequest();
  const prefetch =
    scope?.lessonEntry || scope?.lessonExitSave ? false : undefined;
  const result = await readLearningPage(async () => {
    const client = getCourseClient();
    const [{ course }, { progress }] = await Promise.all([
      client.getMyCourse(courseId),
      tab === "lessons" ? client.listProgress({ courseId }) : { progress: [] },
    ]);
    return { course, progress };
  });
  if (result.error)
    return (
      <LearningShell>
        <LearningFailure
          error={result.error}
          returnTo={path}
          retryHref={path}
        />
      </LearningShell>
    );
  const { course, progress } = result.data;
  if (lesson && !course.modules.some((module) => module.lessons.some((row) => row.id === lesson))) notFound();
  const communityEnabled = communityPagesEnabled();
  const communityActor = tab !== "lessons" && communityEnabled ? await getCustomerActor() : null;
  const completed = new Set(
    progress.filter((row) => row.completedAt).map((row) => row.lessonId),
  );
  return (
    <LearningShell>
      <Link
        href={academyOffer(course.slug)}
        prefetch={prefetch}
        className="text-sm underline underline-offset-4"
      >
        Course overview
      </Link>
      <h1 className="mt-5 max-w-4xl font-heading text-5xl sm:text-6xl">
        {course.title}
      </h1>
      {communityEnabled && <CourseTabs courseId={courseId} selected={tab} lessonId={lesson} />}
      {tab !== "lessons" && (!communityActor
        ? <p role="status">The course community is unavailable.</p>
        : tab === "members"
          ? <CommunityMembers key={member ?? courseId} courseId={courseId} memberId={member} academyLesson={lesson ?? null} />
          : <CommunityView key={post ?? tab} scope={post ? { postId: post } : { courseId }}
              academyEnabled={false} writes={communityWritesEnabled()} mediaEnabled={communityMediaEnabled()}
              readKey={chatReadKey("member", communityActor.id, courseId)}
              academy={{ courseId, lesson, tab, ask: Boolean(ask) }} />)}
      {tab === "lessons" && <>
      <ol className="mt-10 divide-y divide-lh-primary/20">
        {course.modules.map((module, index) => (
          <li key={module.id} className="py-7">
            <h2 className="font-heading text-3xl">
              <span className="mr-4 text-lh-primary">
                {String(index + 1).padStart(2, "0")}
              </span>
              {module.title}
            </h2>
            {module.description ? (
              <p className="mt-3 max-w-3xl text-lh-muted">
                {module.description}
              </p>
            ) : null}
            <ol className="mt-5 space-y-2">
              {module.lessons.map((lesson) => (
                <li key={lesson.id}>
                  <Link
                    className="flex min-h-12 items-center justify-between gap-4 border border-lh-primary/15 px-4 py-3 hover:bg-lh-primary/5"
                    href={lessonHref(courseId, lesson.id)}
                    prefetch={prefetch}
                  >
                    <span>{lesson.title}</span>
                    <span className="text-sm text-lh-primary">
                      {completed.has(lesson.id) ? "Complete" : "Open lesson"}
                    </span>
                  </Link>
                </li>
              ))}
            </ol>
          </li>
        ))}
      </ol>
      {!course.modules.some((module) => module.lessons.length) ? (
        <p role="status" className="mt-10">
          Lessons are being prepared. Check back shortly.
        </p>
      ) : null}
      </>}
    </LearningShell>
  );
}
