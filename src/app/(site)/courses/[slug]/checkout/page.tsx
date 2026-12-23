import type { Metadata } from "next";
import { CourseCheckout, type CheckoutPageProps } from "@/components/academy/course-checkout";

export const metadata: Metadata = { title: "Course checkout", robots: { index: false, follow: false } };

export default function CourseCheckoutPage(props: CheckoutPageProps) {
  return <CourseCheckout {...props} />;
}
