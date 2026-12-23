import type { ReactNode } from "react";
import Link from "next/link";
import { LearningShell } from "@/components/learning/shared";
import { manageAcademy } from "@/lib/learning/academy-paths";
import { requireAcademyStaff } from "@/lib/learning/academy-staff";

export const metadata = { title: "Manage Academy | Lash Her", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

export default async function ManageAcademyLayout({ children }: { children: ReactNode }) {
  const actor = await requireAcademyStaff();
  return <LearningShell>
    <div className="mb-8 border-b border-lh-line pb-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link className="font-heading text-3xl text-lh-primary" href={manageAcademy}>Manage Academy</Link>
        <Link href="/academy?view=learner" className="text-sm underline underline-offset-4">Back to learner Academy</Link>
      </div>
      <nav aria-label="Manage Academy" className="mt-4 flex flex-wrap gap-x-6 gap-y-3 text-sm">
        <Link href={`${manageAcademy}/courses`}>Course authoring</Link>
        {actor.user.role === "owner" && <>
          <Link href={`${manageAcademy}/moderation`}>Community moderation</Link>
          <Link href={`${manageAcademy}/enrollment`}>Enrollment support</Link>
        </>}
      </nav>
    </div>
    {children}
  </LearningShell>;
}
