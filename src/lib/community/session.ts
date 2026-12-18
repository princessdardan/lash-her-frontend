import "server-only";
import { createHash } from "node:crypto";

import { notFound, redirect } from "next/navigation";
import {
  communityAccountEnabled,
  communityReadsEnabled,
} from "@/lib/api-integration/community-discussions";
import { getCustomerActor } from "@/lib/customer-auth/session";
import { customerSignInHref } from "@/lib/learning/presentation";

export function communityPagesEnabled(): boolean {
  return communityReadsEnabled() && communityAccountEnabled();
}

export async function requireCommunitySession(path: string) {
  if (!communityPagesEnabled()) notFound();
  const actor = await getCustomerActor();
  if (!actor) redirect(customerSignInHref(path));
  return actor;
}

export function chatReadKey(
  kind: "staff" | "member",
  actorId: string,
  courseId: string,
) {
  // Only an opaque scope and the last visible message position reach storage.
  return (
    "lh-chat-" +
    createHash("sha256")
      .update([kind, actorId, courseId].join("/"))
      .digest("hex")
  );
}
