import { randomUUID } from "node:crypto";
import { getGatewayTransport } from "@/lib/api-integration/gateway-transport";
import { mintApplicationToken } from "@/lib/api-integration/application-jwt";
import { IntegrationServiceError } from "@/lib/api-integration/service-errors";
import {
  getReviewDiscussion,
  reviewDiscussionMutation,
  reviewDiscussionSettings,
  reviewProfileResource,
} from "@/lib/staging-review/discussions";
import { getReviewSubject, reviewSettings } from "@/lib/staging-review/session";
import { reviewMediaSignature } from "../../../../../ops/gateway/staging-review-media.mjs";

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const headers = { "cache-control": "private, no-store" };

function failure(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status, headers });
}

export function GET(
  request: Request,
  context: { params: Promise<{ parts: string[] }> },
) {
  return media(request, context, "GET");
}

export function POST(
  request: Request,
  context: { params: Promise<{ parts: string[] }> },
) {
  return media(request, context, "POST");
}

export function PUT(
  request: Request,
  context: { params: Promise<{ parts: string[] }> },
) {
  return media(request, context, "PUT");
}

export function PATCH(
  request: Request,
  context: { params: Promise<{ parts: string[] }> },
) {
  return media(request, context, "PATCH");
}

export function DELETE(
  request: Request,
  context: { params: Promise<{ parts: string[] }> },
) {
  return media(request, context, "DELETE");
}

async function media(
  request: Request,
  context: { params: Promise<{ parts: string[] }> },
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
) {
  const { parts: route } = await context.params;
  const ownedPost = route[0] === "attachments";
  const parts = ownedPost ? route.slice(2) : route;
  const [area, id, operation] = parts;
  if (
    !ownedPost &&
    (area === "posts" || (area === "profile" && parts.length === 1))
  ) {
    const subject = await getReviewSubject();
    if (!subject)
      return failure(
        401,
        "sign_in_required",
        "Sign in to the staging review first.",
      );
    return area === "posts"
      ? reviewDiscussionMutation(request, method, parts, subject)
      : reviewProfileResource(request, method, subject);
  }
  if (method !== "GET")
    return failure(404, "not_found", "This route is unavailable.");
  const config = reviewSettings();
  const { STAGING_REVIEW_MEDIA_POST: fixture, STAGING_REVIEW_MEDIA_KEY: key } =
    process.env;
  const post = ownedPost ? route[1] : fixture;
  const discussionScope =
    ownedPost && process.env.STAGING_REVIEW_MEDIA_OWNED_POSTS === "true"
      ? reviewDiscussionSettings()
      : null;
  if (
    !config ||
    (ownedPost && !discussionScope) ||
    !post ||
    !uuid.test(post) ||
    !key ||
    !/^[0-9a-f]{64}$/u.test(key)
  )
    return failure(
      404,
      "feature_disabled",
      "Staging image access is unavailable.",
    );
  const subject = await getReviewSubject();
  if (!subject)
    return failure(
      401,
      "sign_in_required",
      "Sign in to the staging review first.",
    );
  const list =
    area === "discussions" &&
    id === post &&
    operation === "media" &&
    parts.length === 3;
  const asset =
    area === "media" &&
    id &&
    uuid.test(id) &&
    parts.length === 3 &&
    operation === "view";
  if (!list && !asset)
    return failure(404, "not_found", "This image is unavailable.");
  try {
    if (discussionScope)
      await getReviewDiscussion(discussionScope, subject, post);
    const transport = getGatewayTransport();
    const token = mintApplicationToken({
      profile: "community-member",
      customerId: subject,
    });
    function send(
      verb: "GET" | "POST" | "DELETE",
      path: string,
      payload?: string,
    ) {
      const nonce = randomUUID();
      const expires = Math.min(config!.end, Math.floor(Date.now() / 1000) + 30);
      const signature = reviewMediaSignature(key!, {
        method: verb,
        target: "/community" + path,
        body: payload ?? "",
        token,
        expires,
        nonce,
      });
      return transport({
        method: verb,
        service: "community",
        path,
        body: payload,
        applicationToken: token,
        stagingReviewMediaProof: `1.${expires}.${nonce}.${signature}`,
      });
    }
    const listPath = `/v1/discussions/${post}/media`;
    if (asset) {
      const response = await send("GET", listPath);
      if (!response.ok)
        return failure(
          response.status,
          "media_unavailable",
          "The discussion images are unavailable.",
        );
      const data = (await response.json()) as { images?: { id?: string }[] };
      if (
        !Array.isArray(data.images) ||
        !data.images.some((image) => image.id === id)
      )
        return failure(404, "not_found", "This image is unavailable.");
    }
    const path = list
      ? listPath
      : `/v1/media/${id}${operation ? "/" + operation : ""}`;
    const response = await send("GET", path);
    return new Response(response.body, {
      status: response.status,
      headers: {
        ...headers,
        "content-type": "application/json",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error) {
    if (error instanceof IntegrationServiceError)
      return failure(
        error.status,
        error.code,
        "Use the staging review to submit a valid image request.",
      );
    return failure(
      503,
      "media_unavailable",
      "Community image storage is temporarily unavailable.",
    );
  }
}
