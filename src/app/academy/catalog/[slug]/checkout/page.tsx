import type { Metadata } from "next";
import { CourseCheckout, type CheckoutPageProps } from "@/components/academy/course-checkout";
import { LearningShell } from "@/components/learning/shared";

export const metadata: Metadata = { title: "Course checkout", robots: { index: false, follow: false } };

export default function AcademyCheckoutPage(props: CheckoutPageProps) {
  return <LearningShell><CourseCheckout {...props} academy /></LearningShell>;
}
