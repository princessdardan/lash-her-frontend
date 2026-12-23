import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CourseCatalog } from "@/components/learning/course-catalog";

export const metadata: Metadata = {
  title: "Course catalog | Lash Her Academy",
  alternates: { canonical: "/academy/catalog" },
};

export default async function AcademyCatalogPage({ searchParams }: {
  searchParams: Promise<{ cursor?: string | string[] }>;
}) {
  const { cursor } = await searchParams;
  if (cursor !== undefined && (typeof cursor !== "string" || cursor.length > 256)) notFound();
  return <CourseCatalog cursor={cursor} />;
}
