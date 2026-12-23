import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AcademyLanding } from "@/components/academy/landing";
import { RecentCommunity } from "@/components/academy/recent-community";
import { LearningFailure, LearningShell, learningAction } from "@/components/learning/shared";
import { getCourseClient } from "@/lib/api-integration/course-client";
import { communityPagesEnabled } from "@/lib/community/session";
import { getCustomerActor } from "@/lib/customer-auth/session";
import { academyCatalog, academyCourse, academyOffer, manageAcademy } from "@/lib/learning/academy-paths";
import { getAcademyStaff } from "@/lib/learning/academy-staff";
import { readLearningPage } from "@/lib/learning/page-result";
import { lessonHref, formatPosition } from "@/lib/learning/presentation";

export const metadata: Metadata = { title: "My academy | Lash Her", robots: { index: false, follow: false } };

export default async function AcademyPage({ searchParams }: {
  searchParams: Promise<{ view?: string }>;
}) {
  const { view } = await searchParams;
  if (view !== "learner" && await getAcademyStaff()) redirect(manageAcademy);
  const customer = await getCustomerActor();
  if (!customer) redirect(academyCatalog);
  const client = getCourseClient();
  const result = await readLearningPage(() => client.listMyCourses());
  if (result.error) return <LearningShell><LearningFailure error={result.error} retryHref="/academy" /></LearningShell>;
  const courses = result.data.courses.filter((course) => course.status === "published");
  if (courses.length === 0) {
    const catalog = await readLearningPage(() => client.listCatalog({ limit: 2 }));
    if (catalog.data?.courses.length === 1 && !catalog.data.nextCursor) {
      redirect(academyOffer(catalog.data.courses[0].slug));
    }
    redirect(academyCatalog);
  }

  const [current, ...others] = courses.sort((left, right) =>
    (right.progress.lastActivityAt ?? "").localeCompare(left.progress.lastActivityAt ?? ""));
  const history = current.progress.lastActivityAt
    ? await readLearningPage(() => client.listProgress({ courseId: current.id }))
    : null;
  const lastLesson = history?.data?.progress
    .filter((lesson) => lesson.lastWatchedAt)
    .sort((left, right) => (right.lastWatchedAt ?? "").localeCompare(left.lastWatchedAt ?? ""))[0];
  const resume = lastLesson && !lastLesson.completedAt ? lastLesson : null;
  const lessonId = resume?.lessonId ?? current.progress.continueLessonId;
  const resumePosition = resume?.resumePositionSeconds ?? current.progress.continuePositionSeconds;

  return <LearningShell>
    <AcademyLanding>
      <h1 className="mb-8 font-heading text-5xl sm:text-6xl">My Academy</h1>
      <section aria-labelledby="academy-continue" className="rounded-xl border border-lh-line bg-white p-6 sm:p-8">
        <h2 id="academy-continue" className="font-heading text-3xl text-lh-primary">Continue learning</h2>
        <p className="mt-3 text-xl">{current.title}</p>
        <p className="mt-2 text-sm text-lh-muted">{current.progress.completedLessons} of {current.progress.totalLessons} lessons complete</p>
        <Link className={`${learningAction} mt-5`} href={lessonId ? lessonHref(current.id, lessonId) : academyCourse(current.id)}>
          {lessonId ? resumePosition ? `Resume lesson at ${formatPosition(resumePosition)}` : "Continue lesson" : "Open course"}
        </Link>
      </section>
      {others.length > 0 && <section className="mt-10" aria-labelledby="academy-other-courses">
        <h2 id="academy-other-courses" className="font-heading text-3xl">Other courses</h2>
        <ul className="mt-4 grid gap-3 sm:grid-cols-2">
          {others.map((course) => <li key={course.id} className="rounded-lg border border-lh-line bg-white p-4">
            <Link className="underline underline-offset-4" href={academyCourse(course.id)}>{course.title}</Link>
          </li>)}
        </ul>
      </section>}
      {communityPagesEnabled() && <RecentCommunity />}
    </AcademyLanding>
  </LearningShell>;
}
