-- Apply through the reviewed migration release after the receipt schema and roles.
CREATE FUNCTION payment_continuity.project_capture(operation_ref text, event_ref text, claim uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  matched integer;
BEGIN
  IF NOT payment_continuity.processor_admitted() THEN
    RETURN false;
  END IF;

  UPDATE public.checkout_orders AS checkout
  SET provider_status = 'COMPLETED', updated_at = pg_catalog.clock_timestamp()
  FROM payment_continuity.approvals AS approved
  JOIN payment_continuity.settlements AS settlement USING (operation_id)
  JOIN payment_continuity.receipts AS receipt ON receipt.event_id = settlement.event_id
  WHERE approved.operation_id = operation_ref
    AND approved.kind = 'capture'
    AND settlement.event_id = event_ref
    AND settlement.provider_status = 'COMPLETED'
    AND settlement.xmin = pg_catalog.pg_current_xact_id()::xid
    AND receipt.state = 'claimed' AND receipt.claim_token = claim
    AND receipt.lease_until > pg_catalog.clock_timestamp()
    AND checkout.order_id = approved.local_order_id
    AND checkout.provider_order_id = approved.provider_order_id
    AND checkout.provider_payment_id = approved.payment_id
    AND checkout.amount_cents = approved.amount_cents AND checkout.currency = approved.currency
    AND checkout.payment_provider = 'square'
    AND checkout.purpose IN ('product', 'training') AND checkout.status = 'paid'
    AND checkout.provider_status IN ('APPROVED', 'COMPLETED')
    AND checkout.fulfillment_quarantined_at IS NULL;

  GET DIAGNOSTICS matched = ROW_COUNT;
  RETURN matched = 1;
END
$$;

REVOKE ALL ON FUNCTION payment_continuity.project_capture(text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payment_continuity.project_capture(text, text, uuid) TO lash_her_square_prod_processor;
