import Link from "next/link";
import { ManagedCourseList } from "@/components/academy/managed-course-list";
import { communityReadsEnabled } from "@/lib/api-integration/community-discussions";
import { manageAcademy } from "@/lib/learning/academy-paths";
import { requireAcademyStaff } from "@/lib/learning/academy-staff";

export default async function ManageCourses({ searchParams }: {
  searchParams: Promise<{ cursor?: string }>;
}) {
  await requireAcademyStaff();
  return <>
    {communityReadsEnabled() && <Link className="mb-5 inline-block text-sm underline underline-offset-4" href={`${manageAcademy}/community?global=1`}>Manage Global chat threads</Link>}
    <ManagedCourseList searchParams={searchParams} base={`${manageAcademy}/courses`} />
  </>;
}
