import { createHash } from "node:crypto";

const DEFAULT_BODY_LIMIT = 64_000;
const kinds = new Map([
  ["payment.created", "capture"], ["payment.updated", "capture"],
  ["refund.created", "refund"], ["refund.updated", "refund"],
  ["invoice.payment_made", "review"], ["invoice.refunded", "review"], ["invoice.scheduled_charge_failed", "review"],
  ["order.updated", "review"], ["order.fulfillment.updated", "review"],
  ["invoice.updated", "observe"], ["invoice.published", "observe"], ["invoice.deleted", "observe"],
  ["invoice.created", "observe"], ["invoice.canceled", "observe"],
  ["card.created", "observe"], ["card.automatically_updated", "observe"], ["card.updated", "observe"],
  ["card.forgotten", "observe"], ["card.disabled", "observe"], ["order.created", "observe"],
]);
export const squareSubscriptionEventTypes = Object.freeze([...kinds.keys()]);
const isId = (value) => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);

export function createSquareCallbackReceiver({
  notificationUrl, signingKey, merchantId, verifySignature, parseEvent, recordReceipt, maxBytes = DEFAULT_BODY_LIMIT,
}) {
  const url = new URL(notificationUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || !isId(merchantId) ||
      !signingKey || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error("Invalid Square receiver configuration");
  }
  return async function receive(request) {
    if (request.method !== "POST") return reply(405, { allow: "POST" });
    const signature = request.headers.get("x-square-hmacsha256-signature");
    if (!signature) return reply(401);

    let bytes, text;
    try {
      bytes = await readBody(request, maxBytes);
      if (!bytes) return reply(413);
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return reply(400);
    }
    if (!verifySignature({ notificationUrl, signatureKey: signingKey, signature, rawBody: text })) {
      return reply(401);
    }

    let event;
    try {
      event = parseEvent(text);
    } catch {
      return reply(400);
    }
    if (event.merchantId !== merchantId) return reply(403);
    const kind = kinds.get(event.eventType);
    if (!kind) return reply(422);
    const financial = kind === "capture" || kind === "refund";
    const subjectId = financial
      ? kind === "refund" ? event.refund?.refundId : event.paymentId
      : event.payloadSanitized.data?.id;
    const paymentId = financial ? event.paymentId : null;
    if (![event.eventId, subjectId].every(isId) || (financial && !isId(paymentId)) ||
        (event.orderId !== undefined && !isId(event.orderId))) return reply(400);

    let providerOrderId = event.orderId ?? null;
    let providerLocationId = null;
    if (kind === "review") {
      const invoice = event.eventType.startsWith("invoice.");
      const key = invoice ? "invoice" : event.eventType.replaceAll(".", "_");
      const resource = event.payloadSanitized.data?.object?.[key];
      providerOrderId = resource?.order_id;
      providerLocationId = resource?.location_id;
      const envelopeLocation = event.payloadSanitized.location_id;
      if (!isId(providerOrderId) || !isId(providerLocationId) ||
          subjectId !== (invoice ? resource?.id : providerOrderId) ||
          (envelopeLocation !== undefined && envelopeLocation !== providerLocationId)) return reply(400);
    }
    try {
      const result = await recordReceipt({
        eventId: event.eventId, eventType: event.eventType, merchantId, kind, paymentId,
        subjectId, providerOrderId, providerLocationId,
        bodySha256: createHash("sha256").update(bytes).digest("hex"),
      });
      if (result === "stored" || result === "duplicate") return reply(204);
      if (result === "conflict") return reply(409);
    } catch {
      // The sender can retry after a commit failure or an ambiguous acknowledgement.
    }
    return reply(503, { "retry-after": "30" });
  };
}

function reply(status, headers = {}) {
  return new Response(null, { status, headers: { "cache-control": "no-store", ...headers } });
}

async function readBody(request, limit) {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null && Number(declaredLength) > limit) return null;
  if (request.body === null) return Buffer.alloc(0);

  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      length += item.value.byteLength;
      if (length > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(item.value);
    }
    return Buffer.concat(chunks, length);
  } finally {
    reader.releaseLock();
  }
}
