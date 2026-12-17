-- Shared receipt schema. The rehearsal validates its disposable target first.
-- Production application requires the reviewed operator migration release.
CREATE SCHEMA payment_continuity;
REVOKE ALL ON SCHEMA payment_continuity FROM PUBLIC;

CREATE TABLE payment_continuity.receipts (
  event_id text PRIMARY KEY,
  event_type text NOT NULL,
  body_sha256 text NOT NULL CHECK (body_sha256 ~ '^[a-f0-9]{64}$'),
  merchant_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('capture', 'refund', 'review', 'observe')),
  payment_id text,
  subject_id text NOT NULL,
  provider_order_id text,
  provider_location_id text,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','claimed','completed','held')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  claim_token uuid,
  lease_until timestamptz,
  outcome text,
  CHECK ((state = 'claimed') = (claim_token IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK ((kind IN ('capture', 'refund')) = (payment_id IS NOT NULL)),
  CHECK (kind <> 'review' OR (provider_order_id IS NOT NULL AND provider_location_id IS NOT NULL))
);
CREATE INDEX payment_continuity_work ON payment_continuity.receipts (received_at)
  WHERE state IN ('pending','claimed');

CREATE TABLE payment_continuity.approvals (
  operation_id text PRIMARY KEY,
  merchant_id text NOT NULL,
  location_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('capture', 'refund')),
  payment_id text NOT NULL,
  subject_id text NOT NULL,
  provider_order_id text NOT NULL,
  local_order_id text NOT NULL,
  local_refund_id uuid REFERENCES public.product_order_refunds,
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  UNIQUE (merchant_id, kind, subject_id),
  CHECK (kind <> 'capture' OR payment_id = subject_id),
  CHECK ((kind = 'refund') = (local_refund_id IS NOT NULL))
);

CREATE TABLE payment_continuity.settlements (
  operation_id text PRIMARY KEY REFERENCES payment_continuity.approvals,
  event_id text NOT NULL REFERENCES payment_continuity.receipts,
  provider_status text NOT NULL CHECK (provider_status = 'COMPLETED'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE payment_continuity.related_events (
  merchant_id text NOT NULL,
  event_type text NOT NULL,
  subject_id text NOT NULL,
  location_id text NOT NULL,
  provider_order_id text NOT NULL,
  operation_id text REFERENCES payment_continuity.approvals,
  PRIMARY KEY (merchant_id, event_type, subject_id),
  CHECK (event_type IN ('invoice.payment_made','invoice.refunded','invoice.scheduled_charge_failed',
                        'order.updated','order.fulfillment.updated')),
  CHECK ((operation_id IS NULL) = (event_type IN ('invoice.scheduled_charge_failed','order.fulfillment.updated')))
);
