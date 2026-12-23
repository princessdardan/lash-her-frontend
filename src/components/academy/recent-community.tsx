"use client";

import Link from "next/link";
import type { paths } from "@/lib/api-integration/candidate-generated/community";
import { academyDiscussion, academyNotifications } from "@/lib/learning/academy-paths";
import { useCommunityResource } from "@/components/community/use-community-resource";

type Inbox = paths["/v1/academy/notifications"]["get"]["responses"][200]["content"]["application/json"];
const labels: Record<Inbox["notifications"][number]["kind"], string> = {
  post: "New post", reply: "New comment", update: "Course update", global_reply: "New reply", moderation: "Community notice",
};

export function RecentCommunity() {
  const { data, error } = useCommunityResource<Inbox>("/api/community/academy/notifications", true);
  return <section className="mt-10" aria-labelledby="academy-recent-community">
    <h2 id="academy-recent-community" className="font-heading text-3xl">Recent community activity</h2>
    {data?.notifications.length ? <ul className="mt-4 divide-y divide-lh-line border-t border-lh-line">
      {data.notifications.slice(0, 4).map((item) => <li key={item.id} className="py-3 text-sm">
        <Link href={item.postId ? academyDiscussion(item.postId) : academyNotifications} className="underline underline-offset-4">
          {item.courseTitle} · {labels[item.kind]}
        </Link>
      </li>)}
    </ul> : <p className="mt-3 text-sm text-lh-muted" role="status">
      {error ? error.message : data ? "No recent activity." : "Loading activity…"}
    </p>}
    <Link href={academyNotifications} className="mt-3 inline-block text-sm underline underline-offset-4">All notifications</Link>
  </section>;
}
