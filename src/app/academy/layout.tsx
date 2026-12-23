import type { ReactNode } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { communityPagesEnabled } from "@/lib/community/session";
import { learningRoutesEnabled } from "@/lib/learning/rollout";
import { academyCatalog, academyGlobal, academyNotifications } from "@/lib/learning/academy-paths";
import { customerSignInHref } from "@/lib/learning/presentation";
import { getCustomerActor } from "@/lib/customer-auth/session";
import { AcademyNavigation } from "@/components/academy/navigation";

export default async function AcademyLayout({ children }: { children: ReactNode }) {
  if (!learningRoutesEnabled()) notFound();
  const customer = await getCustomerActor();
  const items = [
    { label: "Home", href: "/academy" },
    { label: "Courses", href: academyCatalog },
    ...(communityPagesEnabled() ? [
      { label: "Global chat", href: academyGlobal },
      { label: "Notifications", href: academyNotifications },
    ] : []),
    customer
      ? { label: "Account", href: "/account" }
      : { label: "Sign in", href: customerSignInHref("/academy") },
  ];
  return (
    <div className="min-h-dvh bg-lh-neutral-2 text-lh-shadow">
      <a className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-white focus:p-3" href="#academy-content">Skip to Academy content</a>
      <header className="border-b border-lh-line bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-5 py-4 sm:px-8">
          <Link href="/academy" className="font-heading text-2xl tracking-wide text-lh-primary sm:text-3xl">
            Lash Her Academy
          </Link>
          <Link href="/" className="text-sm underline underline-offset-4">Back to Lash Her</Link>
        </div>
        <AcademyNavigation items={items} />
      </header>
      <main id="academy-content">{children}</main>
    </div>
  );
}
