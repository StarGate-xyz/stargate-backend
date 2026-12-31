-- A job: the client locks the price in the lock contract before work starts.
-- The contract is the record of what happened. These rows hold the agreed terms and a
-- copy of what the ledger last said, written only by the sync.

CREATE TABLE jobs (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id    UUID NOT NULL REFERENCES merchants(id),
  -- Terms. Fixed at creation.
  title          TEXT NOT NULL,
  amount_usdc    NUMERIC(18,7) NOT NULL CHECK (amount_usdc > 0),
  freelancer     TEXT NOT NULL,
  referee        TEXT NOT NULL,
  contract_id    TEXT NOT NULL,
  deliver_days   INT NOT NULL CHECK (deliver_days BETWEEN 1 AND 60),
  review_secs    INT NOT NULL,
  -- From the ledger.
  status         TEXT NOT NULL DEFAULT 'waiting'
                 CHECK (status IN ('waiting','locked','delivered','disputed','settled')),
  outcome        TEXT CHECK (outcome IN ('approved','silence','refunded','not_delivered','refereed','referee_silent')),
  -- Something was locked under this job's id that isn't what was agreed. Never shown as locked.
  problem        TEXT CHECK (problem IN ('terms_mismatch','client_blocked')),
  client         TEXT,
  locked_at      TIMESTAMPTZ,
  deliver_by     TIMESTAMPTZ,
  delivered_at   TIMESTAMPTZ,
  disputed_at    TIMESTAMPTZ,
  to_freelancer  NUMERIC(18,7),
  -- Settled, but the receiving wallet couldn't take it yet.
  freelancer_due NUMERIC(18,7) NOT NULL DEFAULT 0,
  client_due     NUMERIC(18,7) NOT NULL DEFAULT 0,
  -- When we last handed out a transaction, so the sync knows which waiting jobs to watch.
  prepared_at    TIMESTAMPTZ,
  synced_at      TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((status = 'settled') = (outcome IS NOT NULL)),
  CHECK (status = 'waiting' OR (client IS NOT NULL AND locked_at IS NOT NULL AND problem IS NULL))
);
CREATE INDEX jobs_merchant_created ON jobs (merchant_id, created_at DESC, id DESC);
CREATE INDEX jobs_open ON jobs (synced_at) WHERE status <> 'settled' OR freelancer_due > 0 OR client_due > 0;

CREATE FUNCTION job_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.merchant_id, NEW.title, NEW.amount_usdc, NEW.freelancer, NEW.referee, NEW.contract_id, NEW.deliver_days, NEW.review_secs)
     IS DISTINCT FROM
     (OLD.merchant_id, OLD.title, OLD.amount_usdc, OLD.freelancer, OLD.referee, OLD.contract_id, OLD.deliver_days, OLD.review_secs) THEN
    RAISE EXCEPTION 'job terms are immutable';
  END IF;
  -- Two reads of the ledger can finish out of order. The older one must not win.
  IF array_position(ARRAY['waiting','locked','delivered','disputed','settled'], NEW.status)
     < array_position(ARRAY['waiting','locked','delivered','disputed','settled'], OLD.status) THEN
    RAISE EXCEPTION 'job % cannot go from % to %', OLD.id, OLD.status, NEW.status;
  END IF;
  IF OLD.status = 'settled' AND (NEW.outcome, NEW.to_freelancer) IS DISTINCT FROM (OLD.outcome, OLD.to_freelancer) THEN
    RAISE EXCEPTION 'job % is already settled', OLD.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_guard BEFORE UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION job_guard();
