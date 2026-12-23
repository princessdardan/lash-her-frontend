import { ManualAccessWorkspace } from "@/components/admin/course-authoring/manual-access-workspace";
import { manageAcademy } from "@/lib/learning/academy-paths";
import { requireAcademyStaff } from "@/lib/learning/academy-staff";

export default async function AcademyRevoke({ params }: { params: Promise<{ courseId: string }> }) {
  await requireAcademyStaff(true);
  return <ManualAccessWorkspace courseId={(await params).courseId} academyBase={`${manageAcademy}/enrollment`} revoke />;
}
