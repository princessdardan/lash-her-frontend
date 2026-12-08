const held = (outcome) => ({ state: "held", outcome });
const completed = (outcome) => ({ state: "completed", outcome });

// Provider lookups return current, normalized evidence from the scoped account.
// A signed invoice or order event only identifies the resource to reconcile.
export function createRelatedSquareResolver({ pool, readInvoice, readOrder, readPayment }) {
  return async function resolveRelated(receipt) {
    const { rows: [binding] } = await pool.query(`
      SELECT * FROM payment_continuity.related_events
      WHERE merchant_id=$1 AND event_type=$2 AND subject_id=$3
    `, [receipt.merchant_id, receipt.event_type, receipt.subject_id]);
    if (!binding || binding.provider_order_id !== receipt.provider_order_id ||
        binding.location_id !== receipt.provider_location_id) {
      return held("unapproved_related_identity");
    }

    const order = await readOrder(binding.provider_order_id);
    if (!matchesScope(order, binding) || order.id !== binding.provider_order_id) {
      return held("related_provider_mismatch");
    }
    if (receipt.event_type === "order.fulfillment.updated") {
      return order.hasFulfillment ? completed("fulfillment_observed") : held("missing_fulfillment");
    }
    if (receipt.event_type.startsWith("invoice.")) {
      const invoice = await readInvoice(binding.subject_id);
      if (!matchesScope(invoice, binding) || invoice.id !== binding.subject_id || invoice.orderId !== order.id) {
        return held("related_provider_mismatch");
      }
      if (receipt.event_type === "invoice.scheduled_charge_failed") {
        return completed("scheduled_charge_failure_observed");
      }
      if (receipt.event_type === "invoice.payment_made" && invoice.status !== "PAID") {
        return held("invoice_payment_unconfirmed");
      }
    }

    const { rows: [approval] } = await pool.query(
      "SELECT * FROM payment_continuity.approvals WHERE operation_id=$1", [binding.operation_id],
    );
    const kind = receipt.event_type === "invoice.refunded" ? "refund" : "capture";
    if (!approval || approval.kind !== kind || approval.merchant_id !== binding.merchant_id ||
        approval.location_id !== binding.location_id || approval.provider_order_id !== order.id) {
      return held("unapproved_related_operation");
    }
    if (!Array.isArray(order.tenderPaymentIds) || order.tenderPaymentIds.length !== 1) {
      return held("ambiguous_tender");
    }
    if (order.tenderPaymentIds[0] !== approval.payment_id) return held("related_provider_mismatch");
    if (kind === "refund") {
      const payment = await readPayment(approval.payment_id);
      if (!matchesScope(payment, binding) || payment.id !== approval.payment_id || payment.orderId !== order.id) {
        return held("related_provider_mismatch");
      }
      if (!Array.isArray(payment.refundIds) || !payment.refundIds.includes(approval.subject_id)) {
        return held("refund_link_unconfirmed");
      }
    }
    return { approval };
  };
}

function matchesScope(resource, binding) {
  return resource?.merchantId === binding.merchant_id && resource.locationId === binding.location_id;
}
