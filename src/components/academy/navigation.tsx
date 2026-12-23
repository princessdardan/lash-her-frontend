"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

export function AcademyNavigation({ items }: { items: { label: string; href: string }[] }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Academy" className="mx-auto flex max-w-7xl flex-wrap gap-x-6 px-5 sm:px-8">
      {items.map(({ label, href }) => {
        const current = pathname === href ||
          (href !== "/academy" && pathname.startsWith(`${href}/`)) ||
          (href === "/academy/catalog" && pathname.startsWith("/academy/courses/"));
        return <Link key={href} href={href} aria-current={current ? "page" : undefined}
          className="flex min-h-11 items-center border-b-2 border-transparent text-sm hover:text-lh-primary aria-[current=page]:border-lh-primary aria-[current=page]:font-medium">
          {label}
        </Link>;
      })}
    </nav>
  );
}
