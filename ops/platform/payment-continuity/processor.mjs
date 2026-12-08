import { randomUUID } from "node:crypto";

class PaymentProjectionMismatch extends Error {}

export function createPostgresReceiptStore(pool) {
  return async function recordReceipt(event) {
    return transaction(pool, async (client) => {
      const { rowCount } = await client.query(`
        INSERT INTO payment_continuity.receipts
          (event_id,event_type,merchant_id,kind,payment_id,subject_id,provider_order_id,provider_location_id,body_sha256)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (event_id) DO NOTHING
      `, [event.eventId, event.eventType, event.merchantId, event.kind, event.paymentId,
        event.subjectId, event.providerOrderId, event.providerLocationId, event.bodySha256]);
      if (rowCount === 1) return "stored";
      const { rows } = await client.query(
        "SELECT body_sha256 FROM payment_continuity.receipts WHERE event_id=$1", [event.eventId],
      );
      return rows[0]?.body_sha256 === event.bodySha256 ? "duplicate" : "conflict";
    });
  };
}

export function createRestrictedPaymentProcessor({
  pool, observe, resolveRelated, applyCapture, applyRefund, leaseMs = 30_000, retryMs = 30_000, attempts = 3,
}) {
  if (![leaseMs, retryMs, attempts].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new Error("Invalid payment claim settings");
  }

  return async function processNext() {
    const token = randomUUID();
    const { rows: [receipt] } = await transaction(pool, (client) => client.query(`
      WITH next AS (
        SELECT event_id FROM payment_continuity.receipts
        WHERE (state='pending' AND next_attempt_at <= clock_timestamp())
           OR (state='claimed' AND lease_until <= clock_timestamp())
        ORDER BY received_at,event_id FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE payment_continuity.receipts AS receipt
      SET state='claimed', claim_token=$1, attempts=attempts+1,
          lease_until=clock_timestamp() + $2 * interval '1 millisecond'
      FROM next WHERE receipt.event_id=next.event_id RETURNING receipt.*
    `, [token, leaseMs]));
    if (!receipt) return "idle";
    if (receipt.kind === "observe") return finish(receipt, token, "completed", "observation_recorded");
    let approval;
    if (receipt.kind === "review") {
      if (receipt.attempts > attempts) return finish(receipt, token, "held", "attempt_limit");
      let resolution;
      try {
        resolution = await resolveRelated(receipt);
      } catch {
        return finish(receipt, token, "pending", "provider_unavailable");
      }
      if (!resolution.approval) return finish(receipt, token, resolution.state, resolution.outcome);
      approval = resolution.approval;
    } else {
      const { rows } = await pool.query(`
        SELECT * FROM payment_continuity.approvals WHERE merchant_id=$1 AND kind=$2 AND subject_id=$3
      `, [receipt.merchant_id, receipt.kind, receipt.subject_id]);
      approval = rows[0];
      if (!approval || approval.payment_id !== receipt.payment_id ||
          (receipt.provider_order_id !== null && receipt.provider_order_id !== approval.provider_order_id)) {
        return finish(receipt, token, "held", "unapproved_identity");
      }
    }

    const project = approval.kind === "capture" ? applyCapture : applyRefund;
    if (!project) return finish(receipt, token, "held", "unsupported_settlement_path");
    if (await settled(pool, approval.operation_id)) {
      return finish(receipt, token, "completed", "duplicate_operation");
    }
    if (receipt.attempts > attempts) return finish(receipt, token, "held", "attempt_limit");

    let evidence;
    try {
      // Provider reads occur outside the database transaction. An expired claim
      // can be taken by another worker without reissuing a financial mutation.
      evidence = await observe(approval);
    } catch {
      return finish(receipt, token, "pending", "provider_unavailable");
    }
    if (!matches(approval, evidence)) {
      return finish(receipt, token, "held", "provider_identity_mismatch");
    }
    if (["PENDING", "APPROVED"].includes(evidence.status)) {
      return finish(receipt, token, "pending", "provider_pending");
    }
    if (evidence.status !== "COMPLETED") {
      return finish(receipt, token, "held", "provider_outcome_review");
    }

    try {
      return await transaction(pool, async (client) => {
        if (!await lockClaim(client, receipt.event_id, token)) return "stale_claim";
        const inserted = await client.query(`
          INSERT INTO payment_continuity.settlements (operation_id,event_id,provider_status)
          VALUES ($1,$2,'COMPLETED') ON CONFLICT (operation_id) DO NOTHING
        `, [approval.operation_id, receipt.event_id]);
        if (inserted.rowCount === 1) {
          const projected = approval.kind === "capture"
            ? await project(client, approval, { eventId: receipt.event_id, token })
            : await project(approval, { client, eventId: receipt.event_id, token });
          if (projected === false) throw new PaymentProjectionMismatch();
        }
        const outcome = inserted.rowCount === 1 ? "settled" : "duplicate_operation";
        await complete(client, receipt.event_id, "completed", outcome, retryMs);
        return outcome;
      });
    } catch (error) {
      if (error instanceof PaymentProjectionMismatch) return finish(receipt, token, "held", "local_projection_mismatch");
      throw error;
    }
  };

  function finish(receipt, token, state, outcome) {
    const exhausted = state === "pending" && receipt.attempts >= attempts;
    return transaction(pool, async (client) => {
      if (!await lockClaim(client, receipt.event_id, token)) return "stale_claim";
      await complete(client, receipt.event_id, exhausted ? "held" : state,
        exhausted ? "attempt_limit" : outcome, retryMs);
      return exhausted ? "attempt_limit" : outcome;
    });
  }
}

function matches(row, evidence) {
  return evidence?.kind === row.kind && evidence.merchantId === row.merchant_id &&
    evidence.locationId === row.location_id && evidence.paymentId === row.payment_id &&
    evidence.subjectId === row.subject_id && evidence.orderId === row.provider_order_id &&
    evidence.amountCents === row.amount_cents && evidence.currency === row.currency;
}

async function settled(client, operationId) {
  const result = await client.query(
    "SELECT 1 FROM payment_continuity.settlements WHERE operation_id=$1", [operationId],
  );
  return result.rowCount === 1;
}

async function lockClaim(client, eventId, token) {
  const result = await client.query(`
    SELECT 1 FROM payment_continuity.receipts
    WHERE event_id=$1 AND claim_token=$2 AND state='claimed' AND lease_until > clock_timestamp()
    FOR UPDATE
  `, [eventId, token]);
  return result.rowCount === 1;
}

async function complete(client, eventId, state, outcome, retryMs) {
  await client.query(`
    UPDATE payment_continuity.receipts
       SET state=$2, outcome=$3, claim_token=NULL, lease_until=NULL,
           next_attempt_at=clock_timestamp() + $4 * interval '1 millisecond'
     WHERE event_id=$1
  `, [eventId, state, outcome, retryMs]);
}

async function transaction(pool, operation) {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL synchronous_commit = on");
    const result = await operation(client);
    const commit = await client.query("COMMIT");
    if (commit.command !== "COMMIT") throw new Error("Payment transaction did not commit");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { discard = true; }
    throw error;
  } finally {
    client.release(discard);
  }
}
