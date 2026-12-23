"use client";

import Link from "next/link";
import { academyGlobal } from "@/lib/learning/academy-paths";
import type { CommunityFeed } from "@/lib/community/client";
import { useCommunityResource } from "@/components/community/use-community-resource";

export function GlobalChatAside() {
  const { data, error } = useCommunityResource<CommunityFeed>("/api/community/global/threads", 30_000);
  return (
    <aside aria-labelledby="academy-global-aside" className="self-start rounded-xl border border-lh-line bg-white p-5">
      <h2 id="academy-global-aside" className="font-heading text-2xl text-lh-primary">Global chat</h2>
      {data?.posts.length ? <ul className="mt-3 divide-y divide-lh-line">
        {data.posts.slice(0, 3).map((post) => <li key={post.id} className="py-3">
          <Link href={`${academyGlobal}/${post.id}`} className="line-clamp-2 break-words text-sm underline-offset-4 hover:underline">
            {post.body}
          </Link>
        </li>)}
      </ul> : <p className="mt-3 text-sm text-lh-muted" role="status">
        {error ? error.message : data ? "No threads yet." : "Loading threads…"}
      </p>}
      <Link href={academyGlobal} className="mt-4 inline-block text-sm underline underline-offset-4">Open Global chat</Link>
    </aside>
  );
}
