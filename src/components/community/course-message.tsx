"use client";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import {
  discussionHref,
  type CommunityFeed,
  type CommunityThread,
} from "@/lib/community/client";
type Message =
  CommunityFeed["posts"][number] | CommunityThread["comments"][number];
const linkClass = "underline underline-offset-4";
const panelClass =
  "space-y-4 rounded-2xl border border-lh-line bg-lh-white p-4 sm:p-5";
const inputClass =
  "w-full rounded-md border border-lh-shadow/25 bg-background p-3";

export function TextForm({
  label,
  button,
  max,
  initial,
  focus = false,
  onSubmit,
}: {
  label: string;
  button: string;
  max: number;
  initial?: string;
  focus?: boolean;
  onSubmit: (value: string) => Promise<boolean>;
}) {
  const [busy, setBusy] = useState(false);
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const value = String(new FormData(form).get("text") ?? "").trim();
    if (!value) return;
    setBusy(true);
    try {
      if (await onSubmit(value)) form.reset();
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="space-y-2" onSubmit={send}>
      <label className="block space-y-2">
        <span>{label}</span>
        <textarea
          ref={focus ? (element) => element?.focus() : undefined}
          className={inputClass}
          name="text"
          rows={3}
          maxLength={max}
          required
          defaultValue={initial}
        />
      </label>
      <Button type="submit" size="sm" disabled={busy}>
        {button}
      </Button>
    </form>
  );
}

export function DiscussionMessage({
  message,
  writes,
  mutate,
  inFeed,
  globalThread = false,
  editor = false,
  chat = false,
  threadHref,
  courseId,
}: {
  message: Message;
  writes: boolean;
  inFeed?: boolean;
  globalThread?: boolean;
  editor?: boolean;
  chat?: boolean;
  threadHref?: string;
  courseId?: string;
  mutate: (
    suffix: string,
    method: "POST" | "PUT" | "PATCH" | "DELETE",
    body: object,
  ) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [reporting, setReporting] = useState(false);
  const post = "reactionCount" in message ? message : undefined;
  const resource = `/content/${message.id}`;
  const lesson = chat && courseId
    ? message.body.match(/\n\n(\/academy\/courses\/([0-9a-f-]{36})\/lessons\/[0-9a-f-]{36})$/u)
    : null;
  const lessonLink = lesson?.[2] === courseId ? lesson?.[1] : undefined;
  return (
    <article
      className={chat ? "space-y-1 border-b border-lh-line py-3" : panelClass}
    >
      <div className="flex flex-wrap gap-3 text-sm">
        <strong>{message.author}</strong>
        {message.staff && <span className="font-medium">Staff</span>}
        <time dateTime={message.createdAt}>
          {new Date(message.createdAt).toLocaleString("en-CA", {
            dateStyle: "medium",
            timeStyle: "short",
          })}
        </time>
        {post?.pinned && <span>Pinned</span>}
        {post?.locked && <span>Locked</span>}
      </div>
      {post?.title && <h2 className="font-heading text-2xl">{post.title}</h2>}
      <p className="whitespace-pre-wrap break-words">
        {lessonLink ? message.body.slice(0, -lessonLink.length - 2) : message.body}
      </p>
      {lessonLink && <Link href={lessonLink} className={linkClass}>Open lesson</Link>}
      <div className="flex flex-wrap items-center gap-3">
        {inFeed && (
          <Link
            prefetch={false}
            className={linkClass}
            href={
              threadHref ?? (editor
                ? `/admin/community?postId=${message.id}`
                : discussionHref(message.id))
            }
          >
            {globalThread
              ? `Open thread (${post?.commentCount} ${post?.commentCount === 1 ? "reply" : "replies"})`
              : `Open post (${post?.commentCount} comments)`}
          </Link>
        )}
        {post && (
          <span className="text-sm">
            {post.reactionCount}{" "}
            {post.reactionCount === 1 ? "reaction" : "reactions"}
          </span>
        )}
        {post && !editor && writes && !post.locked && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-pressed={post.reacted}
            onClick={() =>
              void mutate(`/discussions/${post.id}/reaction`, "PUT", {
                active: !post.reacted,
              })
            }
          >
            {post.reacted ? "Remove like" : "Like"}
          </Button>
        )}
        {post && editor && writes && (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() =>
                void mutate(`/discussions/${post.id}`, "PATCH", {
                  pinned: !post.pinned,
                })
              }
            >
              {post.pinned ? "Unpin" : "Pin"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() =>
                void mutate(`/discussions/${post.id}`, "PATCH", {
                  locked: !post.locked,
                })
              }
            >
              {post.locked ? "Enable comments" : "Disable comments"}
            </Button>
          </>
        )}
        {writes && (message.mine || (editor && post)) && (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setEditing(!editing)}
              aria-expanded={editing}
            >
              Edit
            </Button>
            <details>
              <summary className="cursor-pointer underline underline-offset-4">
                Delete
              </summary>
              <p className="py-2 text-sm">
                Delete this {post ? "post" : "message"}?
              </p>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={() => void mutate(resource, "DELETE", {})}
              >
                Confirm delete
              </Button>
            </details>
          </>
        )}
        {writes && !editor && !message.mine && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setReporting(!reporting)}
            aria-expanded={reporting}
          >
            Report
          </Button>
        )}
      </div>
      {editing && post && editor && globalThread && (
        <TextForm
          label="Edit message"
          button="Save changes"
          max={4000}
          initial={post.body}
          onSubmit={async (body) => {
            const saved = await mutate(resource, "PATCH", { body });
            if (saved) setEditing(false);
            return saved;
          }}
        />
      )}
      {editing && post && editor && !globalThread && (
        <PostForm
          post={post}
          save={async (fields) => {
            const saved = await mutate(
              `/discussions/${post.id}`,
              "PATCH",
              fields,
            );
            if (saved) setEditing(false);
            return saved;
          }}
        />
      )}
      {editing && !post && (
        <TextForm
          label="Edit message"
          button="Save changes"
          max={4000}
          initial={message.body}
          onSubmit={async (body) => {
            const saved = await mutate(resource, "PATCH", { body });
            if (saved) setEditing(false);
            return saved;
          }}
        />
      )}
      {reporting && (
        <TextForm
          label="Report reason"
          button="Send report"
          max={500}
          onSubmit={async (reason) => {
            const saved = await mutate(`${resource}/reports`, "POST", {
              reason,
            });
            if (saved) setReporting(false);
            return saved;
          }}
        />
      )}
    </article>
  );
}

export function PostForm({
  post,
  save,
  announce,
}: {
  post?: CommunityFeed["posts"][number];
  save: (fields: { title?: string | null; body: string }) => Promise<boolean>;
  announce?: (fields: { title?: string | null; body: string }) => Promise<boolean>;
}) {
  const [pending, setPending] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const title = String(fields.get("title") ?? "").trim();
    const body = String(fields.get("body") ?? "").trim();
    if (!body || pending) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const action = announce && submitter?.getAttribute("value") === "announce" ? announce : save;
    setPending(true);
    try {
      if (
        await action({
          body,
          ...(title ? { title } : post ? { title: null } : {}),
        })
      )
        form.reset();
    } finally {
      setPending(false);
    }
  }
  return (
    <form onSubmit={submit} className={panelClass}>
      <label className="block">
        Post title (optional)
        <input
          name="title"
          maxLength={160}
          className={inputClass}
          defaultValue={post?.title ?? ""}
        />
      </label>
      <label className="block">
        Post body
        <textarea
          name="body"
          rows={5}
          required
          maxLength={4000}
          className={inputClass}
          defaultValue={post?.body}
        />
      </label>
      <div className="flex flex-wrap gap-3">
        <Button type="submit" disabled={pending}>{post ? "Save post" : "Publish post"}</Button>
        {announce && <Button type="submit" value="announce" variant="outline" disabled={pending}>
          Announce course update
        </Button>}
      </div>
    </form>
  );
}
