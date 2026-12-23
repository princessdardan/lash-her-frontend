"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { academyGlobal, courseTabHref } from "@/lib/learning/academy-paths";
import type { CommunityThread } from "@/lib/community/client";
import { useCommunityResource } from "@/components/community/use-community-resource";

export function AcademyPostLink({ postId }: { postId: string }) {
  const router = useRouter();
  const { data, error } = useCommunityResource<CommunityThread>(`/api/community/discussions/${postId}`);
  useEffect(() => {
    if (!data) return;
    router.replace(data.space.global ? `${academyGlobal}/${postId}` : courseTabHref(data.space.courseId, "posts", { post: postId }));
  }, [data, postId, router]);
  return <p role={error ? "alert" : "status"}>{error?.message ?? "Opening discussion…"}</p>;
}
