import "server-only";

import { cache } from "react";
import { notFound, redirect } from "next/navigation";
import { requireAdminActor } from "@/lib/admin/auth";
import { AdminAuthError } from "@/lib/admin/types";
import { canPublishCommunity } from "@/lib/api-integration/staff-capabilities";

const readAcademyActor = cache(requireAdminActor);

export const getAcademyStaff = cache(async () => {
  try {
    const actor = await readAcademyActor();
    return canPublishCommunity(actor) ? actor : null;
  } catch (error) {
    if (error instanceof AdminAuthError) return null;
    throw error;
  }
});

export async function requireAcademyStaff(ownerOnly = false) {
  const actor = await readAcademyActor().catch((error: unknown) => {
    if (!(error instanceof AdminAuthError)) throw error;
    if (error.code === "unauthenticated") redirect("/admin/sign-in?returnTo=%2Facademy%2Fmanage");
    notFound();
  });
  if (!canPublishCommunity(actor) || (ownerOnly && actor.user.role !== "owner")) notFound();
  return actor;
}
