// Provider evidence for the restricted payment processor. This client never
// authorizes, captures, refunds, or changes a Square resource.
const origin = "https://connect.squareup.com";
const apiVersion = "2026-05-20";
const isId = (value) => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);
const paymentStates = new Set(["APPROVED", "PENDING", "COMPLETED", "CANCELED", "FAILED"]);
const refundStates = new Set(["PENDING", "COMPLETED", "REJECTED", "FAILED"]);

function money(value) {
  if (!Number.isSafeInteger(value?.amount) || value.amount < 1 ||
      typeof value.currency !== "string" || !/^[A-Z]{3}$/.test(value.currency)) return null;
  return { amountCents: value.amount, currency: value.currency };
}

export async function createSquareReadAdapter({ accessToken, merchantId, locationId, fetch: fetchRequest = globalThis.fetch }) {
  if (typeof accessToken !== "string" || !accessToken.trim() || !isId(merchantId) || !isId(locationId)) {
    throw new Error("Invalid Square provider evidence binding");
  }

  async function readResource(route, field, id) {
    if (!isId(id)) return null;
    const response = await fetchRequest(origin + route + encodeURIComponent(id), {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { Authorization: `Bearer ${accessToken}`, "Square-Version": apiVersion, Accept: "application/json" },
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Square provider evidence unavailable (${response.status})`);
    const resource = (await response.json())[field];
    return resource?.id === id ? resource : null;
  }

  const location = await readResource("/v2/locations/", "location", locationId);
  if (location?.merchant_id !== merchantId || location.status !== "ACTIVE") {
    throw new Error("Square provider location does not match the approved merchant");
  }

  const scope = { merchantId, locationId };
  async function readPayment(id) {
    const payment = await readResource("/v2/payments/", "payment", id);
    if (!payment || payment.location_id !== locationId || !isId(payment.order_id) ||
        !paymentStates.has(payment.status)) return null;
    const total = money(payment.total_money);
    if (!total) return null;
    return {
      ...scope, ...total, id, status: payment.status, orderId: payment.order_id,
      refundIds: Array.isArray(payment.refund_ids) ? payment.refund_ids.filter(isId) : [],
    };
  }

  async function readInvoice(id) {
    const invoice = await readResource("/v2/invoices/", "invoice", id);
    if (!invoice || invoice.location_id !== locationId || !isId(invoice.order_id) ||
        typeof invoice.status !== "string") return null;
    return { ...scope, id, orderId: invoice.order_id, status: invoice.status };
  }

  async function readOrder(id) {
    const order = await readResource("/v2/orders/", "order", id);
    if (!order || order.location_id !== locationId) return null;
    const tenders = order.tenders;
    return {
      ...scope, id,
      tenderPaymentIds: Array.isArray(tenders) && tenders.every((tender) => isId(tender?.payment_id))
        ? tenders.map((tender) => tender.payment_id)
        : [],
      hasFulfillment: Array.isArray(order.fulfillments) && order.fulfillments.some((fulfillment) => isId(fulfillment?.uid)),
    };
  }

  async function observe(approval) {
    if (approval.merchant_id !== merchantId || approval.location_id !== locationId ||
        !isId(approval.payment_id) || !isId(approval.subject_id) || !isId(approval.provider_order_id)) return null;
    if (approval.kind === "capture" && approval.payment_id === approval.subject_id) {
      const payment = await readPayment(approval.payment_id);
      if (!payment || payment.orderId !== approval.provider_order_id) return null;
      return {
        ...scope, kind: "capture", paymentId: payment.id, subjectId: payment.id, orderId: payment.orderId,
        amountCents: payment.amountCents, currency: payment.currency, status: payment.status,
      };
    }
    if (approval.kind !== "refund") return null;
    const refund = await readResource("/v2/refunds/", "refund", approval.subject_id);
    if (!refund || refund.unlinked === true || refund.payment_id !== approval.payment_id ||
        (refund.location_id !== undefined && refund.location_id !== locationId) ||
        !refundStates.has(refund.status)) return null;
    const payment = await readPayment(approval.payment_id);
    const amount = money(refund.amount_money);
    if (!payment || payment.orderId !== approval.provider_order_id || !amount ||
        payment.currency !== amount.currency || amount.amountCents > payment.amountCents ||
        (refund.status === "COMPLETED" && !payment.refundIds.includes(refund.id))) return null;
    return {
      ...scope, ...amount, kind: "refund", paymentId: payment.id, subjectId: refund.id,
      orderId: payment.orderId, status: refund.status,
    };
  }

  return { observe, readInvoice, readOrder, readPayment };
}
