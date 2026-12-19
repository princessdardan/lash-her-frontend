import { readBoundedJson } from "../release-inputs.mjs";
import { isDigest } from "../ephemeral-staging/policy.mjs";
import { sha256, stableJson } from "./policy.mjs";

const origins = ["https://lashher.com", "https://lash-her-frontend.vercel.app"];
const squareId = value => typeof value === "string" && /^[A-Za-z0-9_-]{6,128}$/u.test(value);

async function hasStorefront(response) {
  if (!response.ok || !/^text\/html(?:;|$)/iu.test(response.headers.get("content-type") ?? "") || !response.body) return false;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let html = "", size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return false;
      size += part.value.length;
      if (size > 1_000_000) return false;
      html += decoder.decode(part.value, { stream: true });
      if (html.includes("Skip to main content") && html.includes("/_next/")) return true;
    }
  } finally { await reader.cancel(); }
}

/** Read-only HTTP check of the two routed aliases. A successful response alone
 * cannot establish inventory or writer identity, which have independent checks. */
export async function verifyPublicCommerce(expectedSquareSha256, fetch = globalThis.fetch) {
  if (!isDigest(expectedSquareSha256)) throw new Error("Reviewed Square checkout identity required");
  for (const origin of origins) {
    const get = path => fetch(new URL(path, origin), { method: "GET", redirect: "error", cache: "no-store",
      signal: AbortSignal.timeout(10_000) });
    if (!await hasStorefront(await get("/"))) throw new Error("Production storefront HTML verification failed");
    const value = await readBoundedJson(await get("/api/checkout/square/config"), 4096);
    if (value.environment !== "production" || !squareId(value.applicationId) || !squareId(value.locationId) ||
      value.scriptUrl !== "https://web.squarecdn.com/v1/square.js" ||
      sha256(stableJson({ applicationId: value.applicationId, locationId: value.locationId })) !== expectedSquareSha256) {
      throw new Error("Production Square configuration verification failed");
    }
  }
  return { publicAliases: "passed", squareReadOnly: "passed" };
}
