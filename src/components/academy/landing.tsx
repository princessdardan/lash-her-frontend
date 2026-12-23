import type { ReactNode } from "react";
import { communityPagesEnabled } from "@/lib/community/session";
import { getCustomerActor } from "@/lib/customer-auth/session";
import { GlobalChatAside } from "./global-chat-aside";

export async function AcademyLanding({ children }: { children: ReactNode }) {
  const showChat = communityPagesEnabled() && await getCustomerActor();
  if (!showChat) return children;
  return (
    <div className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_20rem]">
      <div className="min-w-0">{children}</div>
      <GlobalChatAside />
    </div>
  );
}
