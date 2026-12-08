import "server-only";

import { createHash, randomUUID } from "node:crypto";
import type { CustomerActor } from "@/lib/customer-auth/session";
import { getSquareCommerceEnv } from "@/lib/env/private-checkout";
import {
  cancelSquareCoursePayment,
  completeSquareCoursePayment,
  createSquareCourseOrder,
  createSquareCoursePayment,
  SquareApiError,
} from "@/lib/payments/square/payments-client";
import { validateSquareAfterpayPayment, type SquareCheckoutPayment } from "@/lib/payments/square/afterpay-policy";
import { markWriterOperationUncertain } from "@/lib/writer-admission/context";
import { courseAfterpayAvailable } from "./afterpay";
import { readCourseOffer, PurchaseDependencyError } from "./course-api";
import { calculateCourseTax, getCourseSalesPolicy, readCourseTaxComponents } from "./tax";
import type { CourseBilling } from "./schema";
import {
  hasLiveCourseOrder,
  observeCoursePayment,
  orderReference,
  readCourseOrder,
  recordDecline,
  reserveCourseCharge,
  saveCourseQuote,
  SquareCourseTenderMismatch,
  type CourseOrder,
} from "./store";

export function requireCourseSquare() {
  const square = getSquareCommerceEnv(true);
  if (!square) throw new PurchaseDependencyError(503);
  return square;
}

export function publicCourseOrder(order: CourseOrder) {
  return {
    id: order.id,
    courseId: order.courseId,
    slug: order.courseSlug,
    status: order.status,
    access: order.access,
    currency: "CAD" as const,
    afterpayAvailable: order.status === "quoted" && courseAfterpayAvailable(order),
    paymentRetryAvailable: order.status === "charging" && !order.squarePaymentId &&
      order.quoteExpiresAt.getTime() > Date.now(),
    priceCents: order.priceCents,
    taxCents: order.taxCents,
    taxComponents: readCourseTaxComponents(order.taxBreakdown).map(
      ({ taxCode, label, amount }) => ({ taxCode, label, amount }),
    ),
    taxBehavior: order.taxBehavior,
    totalCents: order.totalCents,
    refundedCents: order.refundedCents,
    disclosure: order.disclosure,
    purchaseTerms: order.purchaseTerms,
    seller: order.receiptSeller,
    expiresAt: order.quoteExpiresAt.toISOString(),
  };
}

export async function quoteCourse(
  actor: CustomerActor,
  courseId: string,
  billing: CourseBilling,
  scopedOrderId?: string,
) {
  const square = requireCourseSquare();
  if (scopedOrderId && await readCourseOrder(scopedOrderId))
    throw new PurchaseDependencyError(409, "This checkout already has an order.", "existing_order");
  const offer = await readCourseOffer(actor.id, courseId);
  if (offer.hasAccess || (await hasLiveCourseOrder(actor.id, courseId)))
    throw new PurchaseDependencyError(
      409,
      "Access or a purchase already exists for this course.", "existing_access",
    );
  const policy = getCourseSalesPolicy(billing, offer.taxClassification);
  const id = scopedOrderId ?? randomUUID();
  const tax = await calculateCourseTax(id, offer.priceCents, billing, policy);
  // Ontario's covered internet agreements require a supplier telephone number.
  if (square.environment === "production" && tax.totalCents > 5_000 && !policy.receiptSeller?.phone)
    throw new PurchaseDependencyError(503);
  return saveCourseQuote({
    id,
    customerId: actor.id,
    email: actor.email,
    courseId,
    courseRevision: offer.revision,
    courseSlug: offer.slug,
    courseTitle: offer.title,
    taxClassification: offer.taxClassification,
    billing,
    policyHash: policy.hash,
    policyVersion: policy.version,
    disclosure: policy.disclosure,
    receiptSeller: policy.receiptSeller,
    purchaseTerms: policy.purchaseTerms && {
      ...policy.purchaseTerms,
      text: policy.purchaseTerms.text.replaceAll("[course title]", () => offer.title),
    },
    taxBehavior: policy.behavior,
    taxCode: policy.taxCode,
    priceCents: offer.priceCents,
    squareLocationId: square.locationId,
    ...tax,
  }, scopedOrderId !== undefined);
}

const cardDeclines = new Set([
  "CARD_DECLINED",
  "GENERIC_DECLINE",
  "CVV_FAILURE",
  "ADDRESS_VERIFICATION_FAILURE",
  "INSUFFICIENT_FUNDS",
  "CARD_EXPIRED",
  "INVALID_EXPIRATION",
]);

export async function payForCourse(
  actor: CustomerActor,
  input: SquareCheckoutPayment & { orderId: string; acceptedTermsVersion?: string },
  scopedCourseId?: string,
) {
  const square = requireCourseSquare();
  const current = await readCourseOrder(input.orderId, actor.id);
  if (!current || (scopedCourseId && current.courseId !== scopedCourseId))
    throw new PurchaseDependencyError(404);
  if (
    current.status !== "quoted" &&
    (current.status !== "charging" || current.squarePaymentId)
  )
    return current;
  if (current.quoteExpiresAt.getTime() <= Date.now()) {
    if (current.status === "charging") return current;
    throw new PurchaseDependencyError(
      409,
      "This quote expired. Calculate the total again.", "quote_expired",
    );
  }
  const [offer, hasOrder] = await Promise.all([
    readCourseOffer(actor.id, current.courseId),
    hasLiveCourseOrder(actor.id, current.courseId, current.id),
  ]);
  const policy = getCourseSalesPolicy(current.billing, offer.taxClassification);
  if (
    offer.revision !== current.courseRevision ||
    offer.priceCents !== current.priceCents ||
    offer.taxClassification !== current.taxClassification ||
    policy.hash !== current.policyHash ||
    square.locationId !== current.squareLocationId
  )
    throw new PurchaseDependencyError(
      409,
      "The course or tax policy changed. Calculate the total again.", "quote_changed",
    );
  if (offer.hasAccess || hasOrder)
    throw new PurchaseDependencyError(
      409,
      "Access or a purchase already exists for this course.", "existing_access",
    );
  const method = input.method ?? "card";
  if (current.status === "charging" && (current.paymentMethod ?? "card") !== method)
    throw new PurchaseDependencyError(409, "A different payment method is already in use for this order.", "payment_method_changed");
  if (method === "afterpay") {
    const issue = validateSquareAfterpayPayment(input, current.totalCents, "CAD");
    if (issue) throw new PurchaseDependencyError(422, issue, "afterpay_total");
    if (!courseAfterpayAvailable(current))
      throw new PurchaseDependencyError(422, "Afterpay is unavailable for this course purchase.", "afterpay_unavailable");
  }

  let squareOrderId: string | undefined;
  if (current.status === "quoted" && current.purchaseTerms) {
    if (current.purchaseTerms.version !== input.acceptedTermsVersion)
      throw new PurchaseDependencyError(422, "Accept the Course Purchase Terms before paying.", "terms_required");
    const components = readCourseTaxComponents(current.taxBreakdown);
    if (!components.length || components.reduce((sum, { amount }) => sum + amount, 0) !== current.taxCents)
      throw new PurchaseDependencyError(502);
    try {
      squareOrderId = await createSquareCourseOrder(square, {
        reference: orderReference(current.id),
        title: current.courseTitle,
        priceCents: current.priceCents,
        taxCents: current.taxCents,
        totalCents: current.totalCents,
        taxBehavior: current.taxBehavior,
        components,
      });
    } catch {
      // No payment has been sent. Retrying this quote reuses its Square order key.
      throw new PurchaseDependencyError(502);
    }
  }
  // Keep in-flight legacy card orders compatible with the existing fingerprint.
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([input.sourceId, input.verificationToken ?? null]))
    .digest("hex");
  const { order, send } = await reserveCourseCharge(
    current.id,
    actor.id,
    fingerprint,
    method,
    input.acceptedTermsVersion,
    squareOrderId,
  );
  if (!send) {
    if (order.status === "quoted")
      throw new PurchaseDependencyError(
        409,
        "This quote expired. Calculate the total again.", "quote_expired",
      );
    return order;
  }
  try {
    const { payment } = await createSquareCoursePayment(square, {
      location_id: order.squareLocationId,
      ...(order.squareOrderId ? { order_id: order.squareOrderId } : {}),
      reference_id: orderReference(order.id),
      idempotency_key: `cp-${order.id}`,
      source_id: input.sourceId,
      autocomplete: false,
      amount_money: { amount: order.totalCents, currency: "CAD" },
      ...(input.verificationToken
        ? { verification_token: input.verificationToken }
        : {}),
    });
    const authorized = await observeCoursePayment(order.id, payment).catch(async (error: unknown) => {
      // The store verifies the order binding before reporting a tender mismatch.
      if (!(error instanceof SquareCourseTenderMismatch) || payment.status !== "APPROVED")
        throw error;
      const canceled = await cancelSquareCoursePayment(square, payment.id);
      if (canceled.payment.id !== payment.id || canceled.payment.status !== "CANCELED")
        throw new PurchaseDependencyError(502);
      return observeCoursePayment(order.id, canceled.payment);
    });
    if (authorized.status !== "charging" || payment.status !== "APPROVED")
      return authorized;
    const response = await completeSquareCoursePayment(square, payment);
    if (response.payment.id !== payment.id) throw new PurchaseDependencyError(502);
    return await observeCoursePayment(order.id, response.payment);
  } catch (error) {
    if (
      error instanceof SquareApiError &&
      error.status >= 400 &&
      error.status < 500 &&
      error.code &&
      cardDeclines.has(error.code)
    )
      return (await recordDecline(order.id)) ?? order;
    // Capture may have completed. A verified Square callback or recovery read must settle it.
    markWriterOperationUncertain();
    return (await readCourseOrder(order.id, actor.id)) ?? order;
  }
}
