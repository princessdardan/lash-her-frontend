"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { communityFetch } from "@/lib/community/client";
import { useCommunityResource } from "./use-community-resource";

export function GlobalThreadMute({ postId }: { postId: string }) {
  const path = `/api/community/academy/global/threads/${postId}/mute`;
  const { data, error, refresh } = useCommunityResource<{ muted: boolean }>(path);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  async function changeMute(muted: boolean) {
    setBusy(true);
    setFailure("");
    try {
      await communityFetch(path, { method: "PUT", body: { muted } });
      refresh();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "The thread preference could not be saved.");
    } finally {
      setBusy(false);
    }
  }
  return <>
    {data && <Button variant="outline" size="sm" disabled={busy} onClick={() => void changeMute(!data.muted)}>
      {data.muted ? "Unmute thread" : "Mute thread"}
    </Button>}
    {(error || failure) && <p role="alert" className="text-sm">{failure || error?.message}</p>}
  </>;
}
