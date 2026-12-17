-- Run as the receipt schema owner in the reviewed migration release.
-- These roles are held capability groups. Neither is an application login.
CREATE ROLE lash_her_square_prod_intake
  NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE lash_her_square_prod_processor
  NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

CREATE TABLE payment_continuity.processor_control (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  admitted boolean NOT NULL DEFAULT false,
  drain_receipt_sha256 text CHECK (drain_receipt_sha256 ~ '^[a-f0-9]{64}$'),
  CHECK (NOT admitted OR drain_receipt_sha256 IS NOT NULL)
);
INSERT INTO payment_continuity.processor_control DEFAULT VALUES;

-- Claims and settlement transactions share this lock. Closing the gate waits
-- for those transactions before preventing later claims and settlements.
CREATE FUNCTION payment_continuity.lock_processor_control()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(470906, 606);
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION payment_continuity.lock_processor_control() FROM PUBLIC;
CREATE TRIGGER lock_processor_control
  BEFORE UPDATE ON payment_continuity.processor_control
  FOR EACH ROW EXECUTE FUNCTION payment_continuity.lock_processor_control();

CREATE FUNCTION payment_continuity.processor_admitted()
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(470906, 606);
  RETURN EXISTS (SELECT FROM payment_continuity.processor_control WHERE singleton AND admitted);
END
$$;
REVOKE ALL ON FUNCTION payment_continuity.processor_admitted() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION payment_continuity.processor_admitted() TO lash_her_square_prod_processor;

ALTER TABLE payment_continuity.receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_continuity.settlements ENABLE ROW LEVEL SECURITY;

CREATE POLICY receipt_intake_insert ON payment_continuity.receipts
  FOR INSERT TO lash_her_square_prod_intake WITH CHECK (state = 'pending' AND attempts = 0);
CREATE POLICY receipt_intake_deduplicate ON payment_continuity.receipts
  FOR SELECT TO lash_her_square_prod_intake USING (true);
CREATE POLICY receipt_processor_read ON payment_continuity.receipts
  FOR SELECT TO lash_her_square_prod_processor USING (true);
CREATE POLICY receipt_processor_update ON payment_continuity.receipts
  FOR UPDATE TO lash_her_square_prod_processor
  USING ((SELECT payment_continuity.processor_admitted()))
  WITH CHECK ((SELECT payment_continuity.processor_admitted()));

CREATE POLICY settlement_processor_read ON payment_continuity.settlements
  FOR SELECT TO lash_her_square_prod_processor USING (true);
CREATE POLICY settlement_processor_insert ON payment_continuity.settlements
  FOR INSERT TO lash_her_square_prod_processor
  WITH CHECK (
    (SELECT payment_continuity.processor_admitted())
    AND EXISTS (
      SELECT FROM payment_continuity.receipts AS r
      JOIN payment_continuity.approvals AS a ON a.operation_id = settlements.operation_id
      WHERE r.event_id = settlements.event_id
        AND r.state = 'claimed' AND r.lease_until > pg_catalog.clock_timestamp()
        AND r.merchant_id = a.merchant_id
        AND (
          (r.kind = a.kind AND r.subject_id = a.subject_id AND r.payment_id = a.payment_id
            AND (r.provider_order_id IS NULL OR r.provider_order_id = a.provider_order_id))
          OR (r.kind = 'review' AND EXISTS (
            SELECT FROM payment_continuity.related_events AS related
            WHERE related.merchant_id = r.merchant_id AND related.event_type = r.event_type
              AND related.subject_id = r.subject_id AND related.operation_id = a.operation_id
              AND related.provider_order_id = r.provider_order_id
              AND related.location_id = r.provider_location_id
              AND related.provider_order_id = a.provider_order_id
              AND related.location_id = a.location_id
          ))
        )
    )
  );

GRANT USAGE ON SCHEMA payment_continuity TO lash_her_square_prod_intake, lash_her_square_prod_processor;
GRANT INSERT (event_id, event_type, merchant_id, kind, payment_id, subject_id, provider_order_id,
  provider_location_id, body_sha256), SELECT (event_id, body_sha256)
  ON payment_continuity.receipts TO lash_her_square_prod_intake;
GRANT SELECT, UPDATE (state, attempts, next_attempt_at, claim_token, lease_until, outcome)
  ON payment_continuity.receipts TO lash_her_square_prod_processor;
GRANT SELECT ON payment_continuity.approvals, payment_continuity.related_events
  TO lash_her_square_prod_processor;
GRANT SELECT, INSERT (operation_id, event_id, provider_status)
  ON payment_continuity.settlements TO lash_her_square_prod_processor;
