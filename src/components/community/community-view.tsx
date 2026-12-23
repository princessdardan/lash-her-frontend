"use client";

import Link from "next/link";
import { useRef, useState, useEffect, useCallback } from "react";
import { Button } from "@/components/ui/button";
import {
  communityFetch,
  communityHref,
  communityMembersHref,
  discussionHref,
  CommunityRequestError,
  type CommunityFeed,
  type CommunitySpaces,
  type CommunityThread,
} from "@/lib/community/client";
import type { paths } from "@/lib/api-integration/generated/community-discussions";
import { customerSignInHref } from "@/lib/learning/presentation";
import { CommunityNotificationsLink } from "./community-notifications";
import { DiscussionMedia } from "./discussion-media";
import { useCommunityResource } from "./use-community-resource";

import { DiscussionMessage, TextForm, PostForm } from "./course-message";
import { CourseChat } from "./course-chat";
import { academyGlobal, courseTabHref } from "@/lib/learning/academy-paths";
import { GlobalThreadMute } from "./global-thread-mute";
const api = "/api/community";
const linkClass = "underline underline-offset-4";
const panelClass =
  "space-y-4 rounded-2xl border border-lh-line bg-lh-white p-4 sm:p-5";
const inputClass =
  "w-full rounded-md border border-lh-shadow/25 bg-background p-3";

type Scope =
  | { courseId: string; postId?: never }
  | { postId: string; courseId?: never }
  | { courseId?: never; postId?: never };

function DisplayNameForm({
  writes,
  save,
}: {
  writes: boolean;
  save: (name: string) => Promise<boolean>;
}) {
  type Profile =
    paths["/v1/profile"]["get"]["responses"][200]["content"]["application/json"];
  const { data, error, refresh } = useCommunityResource<Profile>(
    api + "/profile",
  );
  if (error) return <p role="status">{error.message}</p>;
  if (!data) return null;
  const name = data.profile?.displayName;
  if (!writes) return name ? <p>Community display name: {name}</p> : null;
  return (
    <div className="space-y-2">
      <TextForm
        key={name ?? ""}
        label="Community display name"
        button="Save display name"
        max={60}
        initial={name}
        onSubmit={async (displayName) => {
          if (!(await save(displayName))) return false;
          refresh();
          return true;
        }}
      />
      <p className="text-sm">
        Your display name appears in shared courses and on your replies in
        global chat.
      </p>
    </div>
  );
}

export function CommunityView({
  scope,
  writes,
  mediaEnabled = false,
  academyEnabled,
  editor = false,
  globalChat = false,
  readKey,
  academy,
  editorHome = "/admin/community",
  canReply = true,
  expectedGlobal = false,
  enrollmentCourseId,
  announcements = false,
}: {
  scope: Scope;
  writes: boolean;
  mediaEnabled?: boolean;
  academyEnabled: boolean;
  editor?: boolean;
  globalChat?: boolean;
  readKey?: string;
  academy?: { courseId?: string; lesson?: string; tab?: "posts" | "chat"; ask?: boolean };
  editorHome?: string;
  canReply?: boolean;
  expectedGlobal?: boolean;
  enrollmentCourseId?: string;
  announcements?: boolean;
}) {
  const { courseId, postId } = scope;
  const api = editor ? "/api/admin/community/editor" : "/api/community";
  const courseLink = (id: string) =>
    editor ? `${editorHome}?courseId=${id}` : academy ? courseTabHref(id, "posts", { lesson: academy.lesson }) : communityHref(id);
  const [communityChat, setChat] = useState(false);
  const chat = academy?.tab ? academy.tab === "chat" : communityChat;
  const [seen, setSeen] = useState(0);
  useEffect(() => {
    if (!readKey) return;
    function restore() {
      try {
        setSeen(Number(window.localStorage.getItem(readKey!)) || 0);
      } catch {
        /* Storage is optional. */
      }
    }
    restore();
    window.addEventListener("storage", restore);
    return () => window.removeEventListener("storage", restore);
  }, [readKey]);
  const markSeen = useCallback(
    (position: number) => {
      setSeen((last) => Math.max(last, position));
      if (readKey && position)
        try {
          if (Number(window.localStorage.getItem(readKey)) < position)
            window.localStorage.setItem(readKey, String(position));
        } catch {
          /* Preserve the in-memory marker when private storage is blocked. */
        }
    },
    [readKey],
  );
  const globalLink = editor ? editorHome + "?global=1" : academy ? academyGlobal : "/community/global";
  const suffix = globalChat
    ? "/global/threads"
    : courseId
      ? `/spaces/${courseId}/posts`
      : postId
        ? `/discussions/${postId}`
        : "/spaces";
  const returnTo = academy
    ? academy.courseId
      ? courseTabHref(academy.courseId, academy.tab ?? "posts", { lesson: academy.lesson, post: postId })
      : postId ? `${academyGlobal}/${postId}` : academyGlobal
    : globalChat
    ? "/community/global"
    : courseId
      ? communityHref(courseId)
      : postId
        ? discussionHref(postId)
        : "/community";
  const [cursors, setCursors] = useState<string[]>([]);
  const after = cursors.at(-1);
  const [search, setSearch] = useState("");
  const [notice, setNotice] = useState("");
  const [postedId, setPostedId] = useState<string>();
  const heading = useRef<HTMLHeadingElement>(null);
  const pendingReply = useRef<{ body: string; replyId: string } | undefined>(
    undefined,
  );
  const pendingAnnouncement = useRef<{ body: string; title?: string | null; announcementId: string } | null>(null);
  const query = new URLSearchParams();
  if (after) query.set("after", after);
  if (search) query.set("search", search);
  const { data, error, refresh } = useCommunityResource<
    CommunitySpaces | CommunityFeed | CommunityThread
  >(
    api + suffix + (query.size ? `?${query}` : ""),
    globalChat || postId ? 5000 : true,
  );
  const isGlobal =
    globalChat || Boolean(data && "space" in data && data.space.global);
  const discussionWrites = writes && (!isGlobal || editor || canReply);
  const wrongSpace = data && "space" in data &&
    ((academy?.courseId && data.space.courseId !== academy.courseId) || (expectedGlobal && !isGlobal));
  const threadHref = (id: string) => editor
    ? `${editorHome}?postId=${id}`
    : academy?.courseId
      ? courseTabHref(academy.courseId, "posts", { lesson: academy.lesson, post: id })
      : academy ? `${academyGlobal}/${id}` : discussionHref(id);
  const Heading = academy ? "h2" : "h1";

  function changePage(nextCursors: string[]) {
    setCursors(nextCursors);
    heading.current?.focus();
  }

  async function mutate<T>(
    path: string,
    method: "POST" | "PUT" | "PATCH" | "DELETE",
    body: object,
    onSaved?: (result: T) => void,
  ) {
    setNotice("");
    try {
      const result = await communityFetch<T>(api + path, { method, body });
      onSaved?.(result);
      if (
        editor &&
        method === "DELETE" &&
        postId &&
        path === `/content/${postId}` &&
        data &&
        "space" in data
      ) {
        window.location.assign(isGlobal ? globalLink : courseLink(data.space.courseId));
        return true;
      }
      setNotice(path.endsWith("/reports") ? "Report sent." : "Changes saved.");
      refresh();
      return true;
    } catch (error) {
      setNotice(
        error instanceof Error ? error.message : "Changes could not be saved.",
      );
      if (
        !(error instanceof CommunityRequestError) ||
        error.code !== "participation_suspended"
      )
        refresh();
      return false;
    }
  }

  return (
    <div className="space-y-6">
      {!academy && <nav
        aria-label="Community navigation"
        className="flex flex-wrap gap-x-5 gap-y-2 border-b border-lh-line pb-4"
      >
        {academyEnabled && (
          <Link className={linkClass} href="/academy">
            My academy
          </Link>
        )}
        {returnTo !== "/community" && (
          <Link className={linkClass} href={editor ? editorHome : "/community"}>
            Community
          </Link>
        )}
        {!globalChat && (
          <Link className={linkClass} href={globalLink}>
            Global chat
          </Link>
        )}
        {!editor && <CommunityNotificationsLink />}
        {!editor && !isGlobal && data && "space" in data && (
          <Link
            className={linkClass}
            href={communityMembersHref(data.space.courseId)}
          >
            Members
          </Link>
        )}
        {academyEnabled && courseId && (
          <Link className={linkClass} href={`/academy/courses/${courseId}`}>
            Course outline
          </Link>
        )}
        {!isGlobal && data && "post" in data && (
          <Link className={linkClass} href={courseLink(data.space.courseId)}>
            Back to course community
          </Link>
        )}
      </nav>}
      {academy && postId && (isGlobal || expectedGlobal
        ? <Link className={linkClass} href={globalLink}>Back to Global chat</Link>
        : academy.courseId && <Link className={linkClass} href={courseLink(academy.courseId)}>Back to posts</Link>)}
      <Heading
        ref={heading}
        tabIndex={-1}
        className="break-words font-heading text-4xl sm:text-5xl"
      >
        {academy?.tab ? academy.tab === "chat" ? "Course chat" : "Posts" : isGlobal || expectedGlobal ? "Global chat" : data && "space" in data ? data.space.title : "Community"}
      </Heading>
      {wrongSpace ? <p role="alert">This post is unavailable in this space.</p> : error ? (
        <div className="space-y-3" role="alert">
          <p>{error.message}</p>
          {error.status === 401 ? (
            <Link href={customerSignInHref(returnTo)} className={linkClass}>
              Sign in
            </Link>
          ) : (
            <Button type="button" variant="outline" onClick={refresh}>
              Check access again
            </Button>
          )}
        </div>
      ) : !data ? (
        <p role="status">Loading Community…</p>
      ) : (
        <>
          <p role="status" aria-live="polite">
            {notice}
          </p>
          {"spaces" in data && (
            <>
              {!editor && (
                <DisplayNameForm
                  writes={discussionWrites}
                  save={(displayName) =>
                    mutate("/profile", "PUT", { displayName })
                  }
                />
              )}
              {data.spaces.length ? (
                <ul className="space-y-3">
                  {data.spaces.map((space) => (
                    <li key={space.courseId} className={panelClass}>
                      <Link
                        prefetch={false}
                        className={linkClass}
                        href={courseLink(space.courseId)}
                      >
                        {space.title}
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <p>No course spaces are available.</p>
              )}
            </>
          )}
          {"posts" in data && globalChat && (
            <section aria-label="Global messages" className="space-y-4">
              <p>
                Course authors start conversations here. Signed-in customers can read
                and learners with an active enrollment can reply.
              </p>
              {editor && writes && (
                <TextForm
                  label="Message to everyone"
                  button="Start thread"
                  max={4000}
                  onSubmit={(body) =>
                    mutate(suffix, "POST", { body }, () => setCursors([]))
                  }
                />
              )}
              {!data.posts.length && <p>No messages yet.</p>}
              {data.posts.map((post) => (
                <DiscussionMessage
                  key={post.id}
                  message={post}
                  inFeed
                  globalThread
                  threadHref={threadHref(post.id)}
                  editor={editor}
                  writes={writes}
                  mutate={mutate}
                />
              ))}
            </section>
          )}
          {"posts" in data && !globalChat && (
            <>
              {!academy?.tab && <div className="flex gap-3 border-b border-lh-line pb-4">
                <Button
                  variant={chat ? "outline" : "default"}
                  aria-pressed={!chat}
                  onClick={() => setChat(false)}
                >
                  Posts
                </Button>
                <Button
                  variant={chat ? "default" : "outline"}
                  aria-pressed={chat}
                  onClick={() => setChat(true)}
                >
                  Course chat{!chat && data.latestChat > seen ? " · New" : ""}
                </Button>
              </div>}
              {chat ? (
                <CourseChat
                  api={api}
                  courseId={data.space.courseId}
                  writes={writes}
                  editor={editor}
                  onSeen={markSeen}
                  questionLesson={academy?.ask ? academy.lesson : undefined}
                />
              ) : (
                <>
                  {editor && writes && (
                    <>
                      <PostForm
                        announce={announcements && courseId ? async (fields) => {
                          if (pendingAnnouncement.current?.body !== fields.body || pendingAnnouncement.current.title !== fields.title) {
                            pendingAnnouncement.current = { ...fields, announcementId: crypto.randomUUID() };
                          }
                          const saved = await mutate<{ id: string }>(
                            `/academy/spaces/${courseId}/announcements`, "POST", pendingAnnouncement.current,
                            ({ id }) => { setPostedId(id); setSearch(""); setCursors([]); },
                          );
                          if (saved) pendingAnnouncement.current = null;
                          return saved;
                        } : undefined}
                        save={(fields) =>
                          mutate<{ id: string }>(
                            suffix,
                            "POST",
                            fields,
                            ({ id }) => {
                              setPostedId(id);
                              setSearch("");
                              setCursors([]);
                            },
                          )
                        }
                      />
                      {postedId && (
                        <Link
                          className={linkClass}
                          href={`${editorHome}?postId=${postedId}`}
                        >
                          Open published post
                          {mediaEnabled ? " and add images" : ""}
                        </Link>
                      )}
                    </>
                  )}
                  <form
                    className="flex flex-wrap items-end gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      setCursors([]);
                      setSearch(
                        String(
                          new FormData(event.currentTarget).get("search") ?? "",
                        ).trim(),
                      );
                    }}
                  >
                    <label className="min-w-0 flex-1 basis-56">
                      <span className="block">Search posts</span>
                      <input
                        className={inputClass}
                        maxLength={100}
                        name="search"
                        type="search"
                      />
                    </label>
                    <Button type="submit" variant="outline">
                      Search
                    </Button>
                  </form>
                  {data.posts.length ? (
                    data.posts.map((post) => (
                      <DiscussionMessage
                        editor={editor}
                        key={post.id}
                        message={post}
                        inFeed
                        threadHref={threadHref(post.id)}
                        writes={writes}
                        mutate={mutate}
                      />
                    ))
                  ) : (
                    <p>No posts found.</p>
                  )}
                </>
              )}
            </>
          )}
          {"post" in data && (
            <>
              <DiscussionMessage
                editor={editor}
                globalThread={isGlobal}
                key={data.post.id}
                message={data.post}
                writes={discussionWrites}
                mutate={mutate}
              />
              {expectedGlobal && postId && writes && !editor && <GlobalThreadMute postId={postId} />}
              {mediaEnabled && !isGlobal && (
                <DiscussionMedia
                  key={`media:${data.post.id}`}
                  postId={data.post.id}
                  apiBase={api}
                  own={editor && data.post.mine}
                  writes={discussionWrites}
                  locked={data.post.locked}
                />
              )}
              <h2 className="font-heading text-2xl">
                {isGlobal ? "Thread replies" : "Comments"}
              </h2>
              {!data.comments.length && (
                <p>{isGlobal ? "No replies yet." : "No comments yet."}</p>
              )}
              {data.comments.map((comment) => (
                <DiscussionMessage
                  editor={editor}
                  key={comment.id}
                  message={comment}
                  writes={writes}
                  mutate={mutate}
                />
              ))}
              {isGlobal && !editor && !canReply && <p className="text-sm text-lh-muted">An active course enrollment is required to reply.</p>}
              {writes && !data.post.locked && (!isGlobal || editor || canReply) && (
                <TextForm
                  label={isGlobal ? "Reply to thread" : "Comment"}
                  button={isGlobal ? "Send reply" : "Post comment"}
                  max={4000}
                  onSubmit={async (body) => {
                    if (pendingReply.current?.body !== body)
                      pendingReply.current = {
                        body,
                        replyId: crypto.randomUUID(),
                      };
                    const globalReply = isGlobal && !editor && enrollmentCourseId;
                    const saved = await mutate(
                      globalReply ? `/academy/global/threads/${postId}/replies` : `${suffix}/comments`,
                      "POST",
                      globalReply ? { ...pendingReply.current, enrollmentCourseId } : pendingReply.current,
                    );
                    if (saved) {
                      pendingReply.current = undefined;
                      setCursors([]);
                    }
                    return saved;
                  }}
                />
              )}
            </>
          )}
          {!chat && (after || data.next) && (
            <nav
              aria-label={postId ? "Comment pages" : "Post pages"}
              className="flex flex-wrap gap-3"
            >
              {after && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => changePage([])}
                >
                  First page
                </Button>
              )}
              {cursors.length > 1 && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => changePage(cursors.slice(0, -1))}
                >
                  Previous page
                </Button>
              )}
              {data.next && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    if (data.next) changePage([...cursors, data.next]);
                  }}
                >
                  Next page
                </Button>
              )}
            </nav>
          )}
        </>
      )}
    </div>
  );
}
