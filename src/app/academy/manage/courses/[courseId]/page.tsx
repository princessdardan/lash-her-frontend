import { ManagedCourse } from "@/components/academy/managed-course";
import { manageAcademy } from "@/lib/learning/academy-paths";
import { requireAcademyStaff } from "@/lib/learning/academy-staff";

export default async function ManageCourse({ params }: {
  params: Promise<{ courseId: string }>;
}) {
  await requireAcademyStaff();
  return <ManagedCourse params={params} base={`${manageAcademy}/courses`} academy />;
}
