import "server-only";

import { resolveApplicationEnvironment } from "@/lib/env/application-environment.mjs";
import { isSquareAfterpayAmountEligible } from "@/lib/payments/square/afterpay-policy";
import type { SquarePayment } from "@/lib/payments/square/payments-client";
import type { CourseOrder } from "./store";

export function courseAfterpayAvailable(
  order: Pick<CourseOrder, "billing" | "squareLocationId" | "totalCents">,
  env: Record<string, string | undefined> = process.env,
) {
  if (
    env.COURSE_AFTERPAY_ENABLED !== "true" ||
    !env.SQUARE_APPLICATION_ID?.trim() ||
    !env.SQUARE_LOCATION_ID ||
    order.squareLocationId !== env.SQUARE_LOCATION_ID ||
    order.billing.country !== "CA" ||
    !isSquareAfterpayAmountEligible(order.totalCents, "CAD")
  ) return false;

  try {
    const appEnv = resolveApplicationEnvironment(env);
    return env.SQUARE_ENVIRONMENT === (appEnv === "production" ? "production" : "sandbox");
  } catch {
    return false;
  }
}

/** Historical orders have no stored tender and were paid by card. */
export function matchesCoursePaymentTender(
  method: CourseOrder["paymentMethod"],
  payment: Pick<SquarePayment, "source_type" | "buy_now_pay_later_details">,
) {
  return method === "afterpay"
    ? payment.source_type === "BUY_NOW_PAY_LATER" &&
        payment.buy_now_pay_later_details?.brand === "AFTERPAY"
    : payment.source_type === "CARD";
}
