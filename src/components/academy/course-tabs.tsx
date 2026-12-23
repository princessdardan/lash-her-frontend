"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { createContext, useContext, useMemo, useRef, type ReactNode } from "react";
import { courseTabHref, type CourseTab } from "@/lib/learning/academy-paths";
import { lessonHref } from "@/lib/learning/presentation";

const tabs: { id: CourseTab; title: string }[] = [
  { id: "lessons", title: "Lessons" },
  { id: "posts", title: "Posts" },
  { id: "chat", title: "Course chat" },
  { id: "members", title: "Members" },
];

const DepartureContext = createContext<{
  register: (prepare: () => Promise<boolean>) => () => void;
  prepare: () => Promise<boolean> | undefined;
} | null>(null);

export function LessonWorkspace({ children }: { children: ReactNode }) {
  const beforeDeparture = useRef<(() => Promise<boolean>) | null>(null);
  const departure = useMemo(() => ({
    register(prepare: () => Promise<boolean>) {
      beforeDeparture.current = prepare;
      return () => {
        if (beforeDeparture.current === prepare) beforeDeparture.current = null;
      };
    },
    prepare: () => beforeDeparture.current?.(),
  }), []);
  return <DepartureContext.Provider value={departure}>{children}</DepartureContext.Provider>;
}

export function useLessonDeparture() {
  return useContext(DepartureContext);
}

export function LessonWorkspaceLink({ href, children, className, current }: {
  href: string;
  children: ReactNode;
  className?: string;
  current?: boolean;
}) {
  const beforeDeparture = useLessonDeparture();
  const router = useRouter();
  const leaving = useRef(false);
  return <Link href={href} prefetch={false} className={className} aria-current={current ? "page" : undefined}
    onNavigate={(event) => {
      if (current) { event.preventDefault(); return; }
      if (leaving.current) { event.preventDefault(); return; }
      const prepare = beforeDeparture?.prepare();
      if (!prepare) return;
      event.preventDefault();
      leaving.current = true;
      void prepare.then((ready) => {
        if (ready) router.push(href);
      }).finally(() => { leaving.current = false; });
    }}>
    {children}
  </Link>;
}

export function CourseTabs({ courseId, selected, lessonId }: {
  courseId: string;
  selected: CourseTab;
  lessonId?: string;
}) {
  return <nav aria-label="Course workspace" className="my-6 flex flex-wrap gap-x-5 border-b border-lh-line">
    {tabs.map(({ id, title }) => <LessonWorkspaceLink key={id}
      href={id === "lessons" && lessonId
        ? lessonHref(courseId, lessonId)
        : courseTabHref(courseId, id, { lesson: lessonId })}
      current={id === selected}
      className="flex min-h-11 items-center border-b-2 border-transparent text-sm hover:text-lh-primary aria-[current=page]:border-lh-primary aria-[current=page]:font-medium">
      {title}
    </LessonWorkspaceLink>)}
  </nav>;
}
