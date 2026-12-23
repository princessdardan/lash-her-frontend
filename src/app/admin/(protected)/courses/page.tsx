import { ManagedCourseList } from "@/components/academy/managed-course-list";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default function CoursesAdminPage({ searchParams }: {
  searchParams: Promise<{ cursor?: string }>;
}) {
  return <ManagedCourseList searchParams={searchParams} />;
}
