import { ManagedCourse } from "@/components/academy/managed-course";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default function CourseAdminPage({ params }: {
  params: Promise<{ courseId: string }>;
}) {
  return <ManagedCourse params={params} />;
}
