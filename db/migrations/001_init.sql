-- Stargate schema. Money is NUMERIC(18,7): USDC on Stellar has 7 decimals.

CREATE TABLE merchants (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email              TEXT NOT NULL UNIQUE CHECK (email = lower(email)),
  password_hash      TEXT NOT NULL,
  recovery_hash      TEXT NOT NULL,
  name               TEXT NOT NULL,
  stellar_address    TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  token_hash   TEXT PRIMARY KEY,
  merchant_id  UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  expires_at   TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX sessions_merchant ON sessions (merchant_id);

CREATE TABLE api_keys (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id   UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  prefix        TEXT NOT NULL,
  key_hash      TEXT NOT NULL UNIQUE,
  last_used_at  TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX api_keys_merchant ON api_keys (merchant_id);

-- Every invoice gets its own muxed id. A sequence, never COUNT(*)+1: two invoices
-- sharing an id would make a payment ambiguous.
CREATE SEQUENCE invoice_muxed_id_seq AS BIGINT START 1000;

CREATE TABLE invoices (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id       UUID NOT NULL REFERENCES merchants(id),
  amount_usdc       NUMERIC(18,7) NOT NULL CHECK (amount_usdc > 0),
  description       TEXT,
  reference         TEXT,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','paid','expired','cancelled')),
  muxed_id          BIGINT NOT NULL UNIQUE,
  -- Copied from the merchant at creation, so changing the payout address never
  -- redirects an invoice that is already out.
  destination       TEXT NOT NULL,
  muxed_address     TEXT NOT NULL,
  expires_at        TIMESTAMPTZ NOT NULL,
  -- A cancel is a request until the reconciler has read the ledger past both of these.
  -- Otherwise a payment that already landed could be cancelled before anyone saw it.
  cancel_requested_at TIMESTAMPTZ,
  prepared_until    TIMESTAMPTZ, -- last moment a transaction we handed out can still land
  paid_at           TIMESTAMPTZ,
  payer             TEXT,
  payment_tx_hash   TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX invoices_merchant_created ON invoices (merchant_id, created_at DESC, id DESC);
CREATE INDEX invoices_pending_expiry ON invoices (expires_at) WHERE status = 'pending';
CREATE INDEX invoices_cancelling ON invoices (cancel_requested_at) WHERE status = 'pending' AND cancel_requested_at IS NOT NULL;

-- Every USDC payment seen on the ledger that carries one of our muxed ids.
-- paging_token is the reconciler's idempotency key.
CREATE TABLE payment_events (
  id            BIGSERIAL PRIMARY KEY,
  paging_token  TEXT NOT NULL UNIQUE,
  invoice_id    UUID NOT NULL REFERENCES invoices(id),
  tx_hash       TEXT NOT NULL,
  payer         TEXT NOT NULL,
  amount_usdc   NUMERIC(18,7) NOT NULL,
  -- matched: settled the invoice. Everything else reached the merchant's account but
  -- did not settle it, and needs the merchant's attention.
  outcome       TEXT NOT NULL CHECK (outcome IN
                  ('matched','amount_mismatch','late','not_pending','sender_blocked')),
  ledger_closed_at TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX payment_events_invoice ON payment_events (invoice_id);
CREATE UNIQUE INDEX payment_events_one_match ON payment_events (invoice_id) WHERE outcome = 'matched';

CREATE TABLE reconciler_state (
  id          INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  cursor      TEXT NOT NULL,
  -- Close time of the newest ledger known to be fully processed.
  caught_up_to TIMESTAMPTZ,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE webhooks (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id             UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  url                     TEXT NOT NULL,
  -- AES-256-GCM. HMAC signing needs the plaintext, so a hash can't work here.
  secret_enc              TEXT NOT NULL,
  previous_secret_enc     TEXT,
  previous_secret_expires TIMESTAMPTZ,
  events                  TEXT[] NOT NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX webhooks_merchant ON webhooks (merchant_id);

CREATE TABLE webhook_deliveries (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  webhook_id       UUID NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  invoice_id       UUID REFERENCES invoices(id),
  event_type       TEXT NOT NULL,
  payload          TEXT NOT NULL, -- the exact bytes that are signed and sent
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','dead')),
  attempts         INT NOT NULL DEFAULT 0,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  response_code    INT,
  last_error       TEXT,
  delivered_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (webhook_id, invoice_id, event_type)
);
CREATE INDEX webhook_deliveries_due ON webhook_deliveries (next_attempt_at) WHERE status = 'pending';

CREATE TABLE idempotency_keys (
  merchant_id   UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  key           TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  invoice_id    UUID NOT NULL REFERENCES invoices(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (merchant_id, key)
);

CREATE TABLE audit_logs (
  id           BIGSERIAL PRIMARY KEY,
  merchant_id  UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  action       TEXT NOT NULL,
  detail       JSONB NOT NULL DEFAULT '{}',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_merchant ON audit_logs (merchant_id, id DESC);

-- Invoice rules, enforced by the database whichever service is writing:
--   * paid, expired and cancelled are final
--   * nothing becomes paid without a matched ledger payment on record
CREATE FUNCTION invoice_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'invoices must start pending';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.amount_usdc <> OLD.amount_usdc OR NEW.muxed_id <> OLD.muxed_id
     OR NEW.destination <> OLD.destination OR NEW.muxed_address <> OLD.muxed_address
     OR NEW.merchant_id <> OLD.merchant_id THEN
    RAISE EXCEPTION 'invoice payment terms are immutable';
  END IF;
  IF OLD.status <> 'pending' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'invoice % is already %', OLD.id, OLD.status;
  END IF;
  IF NEW.status = 'paid' AND NOT EXISTS (
    SELECT 1 FROM payment_events p
    WHERE p.invoice_id = NEW.id AND p.outcome = 'matched'
      AND p.amount_usdc = NEW.amount_usdc AND p.tx_hash = NEW.payment_tx_hash
  ) THEN
    RAISE EXCEPTION 'invoice % has no matched ledger payment', NEW.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER invoice_guard BEFORE INSERT OR UPDATE ON invoices
  FOR EACH ROW EXECUTE FUNCTION invoice_guard();

-- Every status change queues webhooks and notifies open checkouts in the same
-- transaction, so neither can be lost or sent for a change that rolled back.
CREATE FUNCTION invoice_status_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  evt TEXT := 'invoice.' || NEW.status;
BEGIN
  INSERT INTO webhook_deliveries (webhook_id, invoice_id, event_type, payload)
  SELECT w.id, NEW.id, evt, jsonb_build_object(
      'type', evt,
      'created_at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'data', jsonb_build_object(
        'invoice_id', NEW.id,
        'status', NEW.status,
        'amount_usdc', NEW.amount_usdc::text,
        'reference', NEW.reference,
        'payer', NEW.payer,
        'tx_hash', NEW.payment_tx_hash))::text
  FROM webhooks w
  WHERE w.merchant_id = NEW.merchant_id AND evt = ANY (w.events)
  ON CONFLICT DO NOTHING;
  PERFORM pg_notify('invoice_status', json_build_object('id', NEW.id, 'status', NEW.status)::text);
  RETURN NULL;
END $$;
CREATE TRIGGER invoice_status_changed AFTER UPDATE OF status ON invoices
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION invoice_status_changed();
