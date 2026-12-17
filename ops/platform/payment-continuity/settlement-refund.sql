-- Reconcile an already-completed Square refund to its pre-bound ledger row.
CREATE FUNCTION payment_continuity.project_refund(operation_ref text, event_ref text, claim uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  target_refund uuid;
  target_order uuid;
  target_adjustment uuid;
  refund_state text;
  v_settled_at timestamptz := pg_catalog.clock_timestamp();
BEGIN
  IF NOT payment_continuity.processor_admitted() THEN
    RETURN false;
  END IF;

  SELECT refund.id, checkout.id, adjustment.id, refund.status
    INTO target_refund, target_order, target_adjustment, refund_state
  FROM payment_continuity.approvals AS approved
  JOIN payment_continuity.settlements AS settlement USING (operation_id)
  JOIN payment_continuity.receipts AS receipt ON receipt.event_id = settlement.event_id
  JOIN public.product_order_refunds AS refund ON refund.id = approved.local_refund_id
  JOIN public.product_order_adjustments AS adjustment ON adjustment.id = refund.adjustment_id
  JOIN public.order_payment_transactions AS capture ON capture.id = refund.payment_transaction_id
  JOIN public.order_payment_obligations AS obligation ON obligation.id = capture.obligation_id
  JOIN public.checkout_orders AS checkout ON checkout.id = obligation.order_id
  WHERE approved.operation_id = operation_ref AND approved.kind = 'refund'
    AND settlement.event_id = event_ref AND settlement.provider_status = 'COMPLETED'
    AND settlement.xmin = pg_catalog.pg_current_xact_id()::xid
    AND receipt.state = 'claimed' AND receipt.claim_token = claim
    AND receipt.lease_until > pg_catalog.clock_timestamp()
    AND checkout.order_id = approved.local_order_id AND checkout.provider_order_id = approved.provider_order_id
    AND checkout.payment_provider = 'square' AND checkout.purpose = 'product' AND checkout.status IN ('paid', 'refunded')
    AND checkout.fulfillment_quarantined_at IS NULL AND obligation.quarantined_at IS NULL
    AND capture.provider = 'square' AND capture.provider_transaction_id = approved.payment_id
    AND capture.currency = approved.currency AND capture.amount_cents >= approved.amount_cents
    AND refund.order_id = checkout.id AND refund.provider_refund_id = approved.subject_id
    AND refund.original_transaction_id = approved.payment_id AND refund.amount_cents = approved.amount_cents
    AND refund.fulfillment_quarantined_at IS NULL
    AND NOT coalesce(refund.lease_expires_at > v_settled_at, false)
    AND adjustment.order_id = checkout.id AND adjustment.direction = 'refund'
  FOR UPDATE OF checkout, refund, adjustment;

  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF refund_state = 'succeeded' THEN
    RETURN true;
  END IF;
  IF refund_state NOT IN ('queued', 'processing', 'outcome_unknown') THEN
    RETURN false;
  END IF;

  UPDATE public.product_order_refunds
  SET status = 'succeeded', succeeded_at = v_settled_at, updated_at = v_settled_at,
      unknown_outcome_at = NULL, last_error_code = NULL, lease_owner = NULL, lease_expires_at = NULL,
      state_version = state_version + 1
  WHERE id = target_refund;
  UPDATE public.product_order_adjustments
  SET status = 'succeeded', updated_at = v_settled_at
  WHERE id = target_adjustment;

  -- Match the existing refund service's captured-allocation accounting: a
  -- partial refund leaves outstanding obligations and checkout state intact.
  WITH capture_balances AS (
    SELECT obligation.id AS obligation_id,
      capture.amount_cents <= coalesce(sum(refund.amount_cents), 0) AS fully_refunded
    FROM public.order_payment_obligations AS obligation
    JOIN public.order_payment_transactions AS capture ON capture.obligation_id = obligation.id
    LEFT JOIN public.product_order_refunds AS refund
      ON refund.payment_transaction_id = capture.id AND refund.order_id = target_order
      AND refund.status = 'succeeded' AND refund.fulfillment_quarantined_at IS NULL
    WHERE obligation.order_id = target_order AND obligation.quarantined_at IS NULL
    GROUP BY obligation.id, capture.id
  ), balances AS (
    SELECT obligation_id, bool_and(fully_refunded) AS fully_refunded FROM capture_balances GROUP BY obligation_id
  ), updated_obligations AS (
    UPDATE public.order_payment_obligations AS obligation
    SET status = 'refunded', updated_at = v_settled_at
    FROM balances WHERE obligation.id = balances.obligation_id AND balances.fully_refunded
    RETURNING obligation.id
  )
  UPDATE public.checkout_orders AS checkout SET status = 'refunded', updated_at = v_settled_at
  WHERE checkout.id = target_order AND checkout.status = 'paid'
    AND (SELECT coalesce(bool_and(fully_refunded), false) FROM balances)
    AND NOT EXISTS (
      SELECT FROM public.order_payment_obligations AS obligation
      JOIN public.order_payment_transactions AS capture ON capture.obligation_id = obligation.id
      WHERE obligation.order_id = target_order AND obligation.quarantined_at IS NOT NULL
    );
  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION payment_continuity.project_refund(text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payment_continuity.project_refund(text, text, uuid) TO lash_her_square_prod_processor;
