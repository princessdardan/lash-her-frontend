import { createHash } from "node:crypto";
import { readBoundedJson } from "../release-inputs.mjs";
import { createSquareCoursePayment, createSquarePaymentsClient, getSquareCoursePayment } from "../../../src/lib/payments/square/payments-client.ts";

const base = "https://connect.squareupsandbox.com";
const amount = 100;
const currency = "CAD";
const safeId = value => typeof value === "string" && /^[A-Za-z0-9_-]{6,100}$/u.test(value);

/** Verify an actual Canadian Sandbox authorization and cancellation. */
export async function squareSandboxCheck({ token, locationId, merchantId, launchNonce, fetch = globalThis.fetch }) {
  if (!token || !safeId(locationId) || !safeId(merchantId) || !/^[a-f0-9]{32}$/u.test(launchNonce ?? "")) {
    throw new Error("Square Sandbox authorization and exact merchant/location required");
  }
  const sandboxFetch = (input, options = {}) => {
    const url = new URL(input);
    if (url.origin !== base || url.username || url.password) throw new Error("Square Sandbox destination required");
    const timeout = AbortSignal.timeout(10_000);
    return fetch(url, { ...options, redirect: "error",
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout });
  };
  const env = { environment: "sandbox", accessToken: token, locationId, fetch: sandboxFetch };
  const { location } = await readBoundedJson(await sandboxFetch(`${base}/v2/locations/${locationId}`, {
    method: "GET", headers: { authorization: `Bearer ${token}`, "square-version": "2026-05-20" },
  }), 100_000);
  if (location?.id !== locationId || location.merchant_id !== merchantId || location.currency !== currency ||
      location.country !== "CA" || location.status !== "ACTIVE") throw new Error("Square Sandbox identity differs from the configured target");
  const idempotencyKey = createHash("sha256").update(`ephemeral-square-v1:${launchNonce}`).digest("hex").slice(0, 40);
  const reference = `stage-${launchNonce}`;
  const matches = payment => payment?.location_id === locationId && payment.reference_id === reference &&
    payment.amount_money?.amount === amount && payment.amount_money.currency === currency;
  let paymentId;
  try {
    const { payment } = await createSquareCoursePayment(env, {
      source_id: "cnon:card-nonce-ok", idempotency_key: idempotencyKey, autocomplete: false, delay_action: "CANCEL",
      delay_duration: "PT5M", location_id: locationId, reference_id: reference, amount_money: { amount, currency },
    });
    if (!safeId(payment?.id) || !matches(payment) || payment.status !== "APPROVED") throw new Error("Owned Sandbox authorization was not approved");
    paymentId = payment.id;
    const observed = (await getSquareCoursePayment(env, paymentId)).payment;
    if (observed?.id !== paymentId || !matches(observed) || observed.status !== "APPROVED") throw new Error("Sandbox authorization readback differs");
  } finally {
    // This also attempts cleanup if the create response was lost. The key is
    // unique to this launch and the origin is hard-coded to Sandbox.
    await createSquarePaymentsClient(env).cancelPaymentByIdempotencyKey(idempotencyKey);
  }
  const canceled = (await getSquareCoursePayment(env, paymentId)).payment;
  if (canceled?.id !== paymentId || !matches(canceled) || canceled.status !== "CANCELED") throw new Error("Sandbox authorization cancellation was not observed");
  return { state: "authorized-then-canceled", provider: "square-sandbox", amount, currency,
    referenceSha256: createHash("sha256").update(`${merchantId}:${locationId}:${paymentId}:${reference}`).digest("hex") };
}
