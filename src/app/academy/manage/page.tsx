import Link from "next/link";
import { manageAcademy } from "@/lib/learning/academy-paths";
import { requireAcademyStaff } from "@/lib/learning/academy-staff";

export default async function ManageAcademyPage() {
  const actor = await requireAcademyStaff();
  const sections = [
    { title: "Course authoring", href: "courses", description: "Edit courses, preview lessons and publish updates." },
    ...(actor.user.role === "owner" ? [
      { title: "Community moderation", href: "moderation", description: "Configure course spaces and review member reports." },
      { title: "Enrollment support", href: "enrollment", description: "Grant or revoke manual course access." },
    ] : []),
  ];
  return <>
    <h1 className="mb-6 font-heading text-5xl">Manage Academy</h1>
    <ul className="grid gap-4 md:grid-cols-3">{sections.map((section) => <li key={section.href}
      className="rounded-xl border border-lh-line bg-white p-5">
      <h2 className="font-heading text-2xl"><Link href={`${manageAcademy}/${section.href}`} className="underline underline-offset-4">{section.title}</Link></h2>
      <p className="mt-3 text-sm text-lh-muted">{section.description}</p>
    </li>)}</ul>
  </>;
}
