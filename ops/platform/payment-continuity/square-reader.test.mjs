import assert from "node:assert/strict";
import test from "node:test";
import { createSquareReadAdapter } from "./square-reader.mjs";

const scope = { merchantId: "merchant-1", locationId: "location-1" };
const cash = { amount: 1050, currency: "CAD" };
const payment = {
  id: "payment-1", order_id: "order-1", location_id: scope.locationId, status: "COMPLETED",
  amount_money: { amount: 1000, currency: "CAD" }, total_money: cash, refund_ids: ["refund-1"],
};
const approval = {
  merchant_id: scope.merchantId, location_id: scope.locationId,
  provider_order_id: "order-1", payment_id: payment.id,
};

function service(fixtures, requests = []) {
  return createSquareReadAdapter({
    ...scope, accessToken: "fixture",
    async fetch(address, options) {
      assert.equal(new URL(address).origin, "https://connect.squareup.com");
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers["Square-Version"], "2026-05-20");
      const path = new URL(address).pathname;
      requests.push(path);
      if (path in fixtures) return Response.json(fixtures[path]);
      if (path === "/v2/locations/location-1") {
        return Response.json({ location: { id: scope.locationId, merchant_id: scope.merchantId, status: "ACTIVE" } });
      }
      return new Response(null, { status: 404 });
    },
  });
}

test("capture evidence uses the verified location, exact payment, original order and total", async () => {
  const requests = [];
  const reader = await service({ "/v2/payments/payment-1": { payment } }, requests);
  const capture = { ...approval, kind: "capture", subject_id: payment.id };
  assert.deepEqual(await reader.observe(capture), {
    ...scope, kind: "capture", paymentId: payment.id, subjectId: payment.id, orderId: "order-1",
    amountCents: 1050, currency: "CAD", status: "COMPLETED",
  });
  assert.equal(await reader.observe({ ...capture, provider_order_id: "another-order" }), null);
  assert.equal(await reader.observe({ ...capture, location_id: "another-location" }), null);
  assert.equal(await reader.observe({ ...capture, payment_id: "../refunds" }), null);
  assert.deepEqual(requests, ["/v2/locations/location-1", "/v2/payments/payment-1", "/v2/payments/payment-1"]);
});

test("refund evidence retains the original payment and requires a confirmed completed refund link", async () => {
  const refund = {
    id: "refund-1", payment_id: payment.id, location_id: scope.locationId,
    status: "COMPLETED", amount_money: { amount: 250, currency: "CAD" },
  };
  const reader = await service({
    "/v2/refunds/refund-1": { refund }, "/v2/payments/payment-1": { payment },
  });
  const selected = { ...approval, kind: "refund", subject_id: refund.id };
  assert.deepEqual(await reader.observe(selected), {
    ...scope, kind: "refund", paymentId: payment.id, subjectId: refund.id, orderId: "order-1",
    amountCents: 250, currency: "CAD", status: "COMPLETED",
  });
  const mismatch = await service({
    "/v2/refunds/refund-1": { refund }, "/v2/payments/payment-1": { payment: { ...payment, refund_ids: [] } },
  });
  assert.equal(await mismatch.observe(selected), null);
});

test("invoices and orders are scoped and a missing tender payment ID cannot yield a single tender", async () => {
  const reader = await service({
    "/v2/invoices/invoice-1": { invoice: { id: "invoice-1", location_id: "other", order_id: "order-1", status: "PAID" } },
    "/v2/orders/order-1": { order: {
      id: "order-1", location_id: scope.locationId, tenders: [{ payment_id: payment.id }, { type: "CASH" }],
      fulfillments: [{ uid: "fulfillment-1" }],
    } },
  });
  assert.equal(await reader.readInvoice("invoice-1"), null);
  assert.deepEqual(await reader.readOrder("order-1"), {
    ...scope, id: "order-1", tenderPaymentIds: [], hasFulfillment: true,
  });
});

test("the provider cannot substitute a location from another merchant", async () => {
  await assert.rejects(service({
    "/v2/locations/location-1": { location: { id: scope.locationId, merchant_id: "other", status: "ACTIVE" } },
  }), /does not match the approved merchant/);
});
