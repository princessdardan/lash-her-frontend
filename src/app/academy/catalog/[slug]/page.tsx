import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ApiCourseDetail, readCourseCatalogDetail } from "@/components/learning/course-detail";
import { academyOffer } from "@/lib/learning/academy-paths";
import { validCourseSlug } from "@/lib/learning/presentation";
import { readLearningPage } from "@/lib/learning/page-result";

type Props = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  if (!validCourseSlug(slug)) return {};
  const result = await readLearningPage(() => readCourseCatalogDetail(slug));
  const course = result.data?.course;
  if (!course) return { title: "Course unavailable", robots: { index: false } };
  return {
    title: course.seo?.title || course.title,
    description: course.seo?.description || course.introduction || course.description || undefined,
    alternates: { canonical: academyOffer(course.slug) },
    robots: { index: !course.seo?.noIndex },
  };
}

export default async function AcademyOfferPage({ params }: Props) {
  const { slug } = await params;
  if (!validCourseSlug(slug)) notFound();
  return <ApiCourseDetail slug={slug} academy />;
}
