"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { communityFetch, CommunityRequestError } from "@/lib/community/client";
import type { paths } from "@/lib/api-integration/generated/community-discussions";
import { DiscussionMessage, TextForm } from "./course-message";
import { lessonHref } from "@/lib/learning/presentation";

type Chat =
  paths["/v1/spaces/{courseId}/chat"]["get"]["responses"][200]["content"]["application/json"];
type Message = Chat["messages"][number];

export function CourseChat({
  api,
  courseId,
  writes,
  editor,
  onSeen,
  questionLesson,
}: {
  api: string;
  courseId: string;
  writes: boolean;
  editor: boolean;
  onSeen: (position: number) => void;
  questionLesson?: string;
}) {
  const url = api + "/spaces/" + courseId + "/chat";
  const [includeLesson, setIncludeLesson] = useState(Boolean(questionLesson));
  const lessonContext = questionLesson && includeLesson ? `\n\n${lessonHref(courseId, questionLesson)}` : "";
  const [messages, setMessages] = useState<Message[]>();
  const [before, setBefore] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const [unread, setUnread] = useState(false);
  const load = useRef<(older?: boolean) => void>(() => {});
  const list = useRef<HTMLDivElement>(null);
  const anchor = useRef<number | "bottom" | null>("bottom");
  const attempt = useRef<{ body: string; messageId: string } | null>(null);

  useEffect(() => {
    let timer: number | undefined;
    let cursor: number | undefined;
    let oldest: number | null = null;
    let delay = 5000;
    let loading = false,
      refresh = false,
      closed = false;
    const controller = new AbortController();
    const known = new Map<string, Message>();
    async function request(older = false) {
      if (closed || document.visibilityState !== "visible") return;
      if (loading) {
        refresh = true;
        return;
      }
      window.clearTimeout(timer);
      loading = true;
      if (older) setPending(true);
      const query = older
        ? "?before=" + oldest
        : cursor === undefined
          ? ""
          : "?since=" + cursor;
      try {
        const data = await communityFetch<Chat>(
          url + query,
          undefined,
          controller.signal,
        );
        if (closed) return;
        delay = 5000;
        setError("");
        const el = list.current;
        const atBottom =
          !el || el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        const initial = cursor === undefined;
        if (older || initial) {
          oldest = data.before;
          setBefore(oldest);
        }
        if (!older) cursor = data.cursor;
        if (initial || older || data.messages.length || data.removed.length) {
          const newArrival = data.messages.some((item) => !known.has(item.id));
          for (const id of data.removed) known.delete(id);
          for (const message of data.messages) known.set(message.id, message);
          anchor.current =
            older && el
              ? el.scrollHeight - el.scrollTop
              : atBottom
                ? "bottom"
                : null;
          if (!older && !atBottom && newArrival) setUnread(true);
          setMessages(
            [...known.values()].sort((a, b) => a.position - b.position),
          );
        }
        if (data.more || older) refresh = true;
      } catch (error) {
        if (closed) return;
        // Never leave protected history visible after an access check fails.
        known.clear();
        cursor = undefined;
        oldest = null;
        setMessages(undefined);
        setBefore(null);
        setError(
          error instanceof CommunityRequestError
            ? error.message
            : "Chat could not be loaded.",
        );
        delay = Math.min(60000, delay * 2);
        if (
          error instanceof CommunityRequestError &&
          [401, 403, 404].includes(error.status)
        )
          delay = 60000;
        refresh = false;
      } finally {
        loading = false;
        if (!closed) {
          setPending(false);
          timer = window.setTimeout(
            () => void request(),
            refresh ? 100 : delay,
          );
          refresh = false;
        }
      }
    }
    const resume = () => void request();
    load.current = request;
    resume();
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    return () => {
      closed = true;
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
    };
  }, [url]);

  useLayoutEffect(() => {
    const el = list.current;
    if (!el || !messages) return;
    if (anchor.current === "bottom") {
      el.scrollTop = el.scrollHeight;
      onSeen(messages.at(-1)?.position ?? 0);
    } else if (anchor.current !== null)
      el.scrollTop = el.scrollHeight - anchor.current;
    anchor.current = null;
  }, [messages, onSeen]);

  async function mutate(
    path: string,
    method: "POST" | "PUT" | "PATCH" | "DELETE",
    body: object,
  ) {
    setNotice("");
    try {
      await communityFetch(api + path, { method, body });
      if (path.endsWith("/reports")) setNotice("Report sent.");
      load.current();
      return true;
    } catch (error) {
      setNotice(
        error instanceof CommunityRequestError
          ? error.message
          : "Changes could not be confirmed. Please retry.",
      );
      load.current();
      return false;
    }
  }
  if (error)
    return (
      <div role="alert">
        {error}{" "}
        <Button variant="outline" onClick={() => load.current()}>
          Retry
        </Button>
      </div>
    );
  if (!messages) return <p role="status">Loading chat…</p>;
  return (
    <section aria-label="Course chat" className="space-y-4">
      <div
        ref={list}
        className="max-h-[55dvh] overflow-y-auto overscroll-contain [overflow-anchor:none]"
        onScroll={(event) => {
          const el = event.currentTarget;
          if (el.scrollHeight - el.clientHeight - el.scrollTop < 40) {
            setUnread(false);
            onSeen(messages.at(-1)?.position ?? 0);
          }
        }}
      >
        {before !== null && (
          <Button
            variant="outline"
            disabled={pending}
            onClick={() => load.current(true)}
          >
            Older messages
          </Button>
        )}
        {!messages.length && <p>No messages yet.</p>}
        {messages.map((message) => (
          <DiscussionMessage
            chat
            courseId={courseId}
            key={message.id}
            message={message}
            editor={editor}
            writes={writes}
            mutate={mutate}
          />
        ))}
      </div>
      {unread && (
        <Button
          variant="outline"
          onClick={() => {
            if (list.current)
              list.current.scrollTop = list.current.scrollHeight;
          }}
        >
          New messages
        </Button>
      )}
      <p role="status">{notice}</p>
      {writes && (
        <TextForm
          label={lessonContext ? "Question about this lesson" : "Message"}
          button={lessonContext ? "Send question" : "Send message"}
          max={4000 - lessonContext.length}
          focus={Boolean(lessonContext)}
          onSubmit={async (text) => {
            const body = text + lessonContext;
            if (attempt.current?.body !== body)
              attempt.current = { body, messageId: crypto.randomUUID() };
            const saved = await mutate(
              "/spaces/" + courseId + "/chat",
              "POST",
              attempt.current,
            );
            if (saved) {
              attempt.current = null;
              setIncludeLesson(false);
            }
            return saved;
          }}
        />
      )}
    </section>
  );
}
