import { ManagedCourseList } from "@/components/academy/managed-course-list";
import { manageAcademy } from "@/lib/learning/academy-paths";
import { requireAcademyStaff } from "@/lib/learning/academy-staff";

export default async function AcademyEnrollment({ searchParams }: {
  searchParams: Promise<{ cursor?: string }>;
}) {
  await requireAcademyStaff(true);
  return <ManagedCourseList searchParams={searchParams} base={`${manageAcademy}/enrollment`} support />;
}
