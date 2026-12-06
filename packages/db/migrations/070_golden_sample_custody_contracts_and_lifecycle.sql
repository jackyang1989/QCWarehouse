-- 070_golden_sample_custody_contracts_and_lifecycle.sql
-- PKG-9 Wave 63 (TASK-228 · E547–E552): Golden Sample Independent Custody Contracts,
-- Versioned Policies (No Auto-Renew, Explicit 30/90/180/365d Cycles), Payment-Verified Activation,
-- Expiry Deactivation & Deduplicated Reminders, Freeze/Unfreeze, Replacement, Retirement & Retrieval.
-- Strictly additive migration; historical migrations 001–069 remain untouched.

-- 1. Versioned Golden Sample Storage Policies (§08 & §64.5)
CREATE TABLE IF NOT EXISTS golden_sample_storage_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_code text NOT NULL CHECK (policy_code ~ '^[A-Z0-9_-]{3,40}$'),
  version_no integer NOT NULL CHECK (version_no >= 1),
  semantic_version text NOT NULL UNIQUE CHECK (char_length(semantic_version) >= 3 AND char_length(semantic_version) <= 80),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'published', 'superseded')),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency IN ('USD', 'CNY')),
  timezone text NOT NULL DEFAULT 'Asia/Shanghai' CHECK (char_length(timezone) >= 3 AND char_length(timezone) <= 64),
  archival_fee_standard_cents integer NOT NULL DEFAULT 1500 CHECK (archival_fee_standard_cents >= 0),
  archival_fee_large_cents integer NOT NULL DEFAULT 2000 CHECK (archival_fee_large_cents >= 0),
  include_first_30d_in_archival_fee boolean NOT NULL DEFAULT false,
  auto_renew_allowed boolean NOT NULL DEFAULT false CHECK (auto_renew_allowed = false),
  term_rates jsonb NOT NULL,
  reminder_schedule jsonb NOT NULL,
  config_hash text NOT NULL CHECK (config_hash ~ '^[a-f0-9]{64}$'),
  created_by uuid REFERENCES users(id),
  submitted_by uuid REFERENCES users(id),
  submitted_at timestamptz,
  published_by uuid REFERENCES users(id),
  published_at timestamptz,
  superseded_at timestamptz,
  notes text CHECK (notes IS NULL OR char_length(notes) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (policy_code, version_no),
  CHECK (published_by IS NULL OR created_by IS NULL OR published_by <> created_by),
  CHECK (published_by IS NULL OR submitted_by IS NULL OR published_by <> submitted_by),
  CHECK ((status IN ('published', 'superseded')) = (published_at IS NOT NULL)),
  CHECK ((status = 'superseded') = (superseded_at IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_gssp_published_code
  ON golden_sample_storage_policies (policy_code)
  WHERE status = 'published';

CREATE OR REPLACE FUNCTION guard_golden_sample_storage_policies()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'golden_sample_storage_policies rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.status = 'superseded' THEN
    RAISE EXCEPTION 'superseded golden_sample_storage_policies row is immutable'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.status = 'published' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.policy_code IS DISTINCT FROM OLD.policy_code
       OR NEW.version_no IS DISTINCT FROM OLD.version_no
       OR NEW.semantic_version IS DISTINCT FROM OLD.semantic_version
       OR NEW.currency IS DISTINCT FROM OLD.currency
       OR NEW.timezone IS DISTINCT FROM OLD.timezone
       OR NEW.archival_fee_standard_cents IS DISTINCT FROM OLD.archival_fee_standard_cents
       OR NEW.archival_fee_large_cents IS DISTINCT FROM OLD.archival_fee_large_cents
       OR NEW.include_first_30d_in_archival_fee IS DISTINCT FROM OLD.include_first_30d_in_archival_fee
       OR NEW.auto_renew_allowed IS DISTINCT FROM OLD.auto_renew_allowed
       OR NEW.term_rates IS DISTINCT FROM OLD.term_rates
       OR NEW.reminder_schedule IS DISTINCT FROM OLD.reminder_schedule
       OR NEW.config_hash IS DISTINCT FROM OLD.config_hash
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.published_by IS DISTINCT FROM OLD.published_by
       OR NEW.published_at IS DISTINCT FROM OLD.published_at
       OR NEW.status <> 'superseded'
       OR NEW.superseded_at IS NULL
    THEN
      RAISE EXCEPTION 'published golden_sample_storage_policies row is immutable except published -> superseded'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_golden_sample_storage_policies_guard ON golden_sample_storage_policies;
CREATE TRIGGER trg_golden_sample_storage_policies_guard
  BEFORE UPDATE OR DELETE ON golden_sample_storage_policies
  FOR EACH ROW
  EXECUTE FUNCTION guard_golden_sample_storage_policies();

-- Seed default §64.5 published Golden Sample custody policy (no auto-renew, no 90d free trial)
INSERT INTO golden_sample_storage_policies (
  policy_code, version_no, semantic_version, status, currency, timezone,
  archival_fee_standard_cents, archival_fee_large_cents,
  include_first_30d_in_archival_fee, auto_renew_allowed,
  term_rates, reminder_schedule, config_hash, published_at, notes
) VALUES (
  'GOLDEN-DEFAULT',
  1,
  'GOLDEN-DEFAULT-v1',
  'published',
  'USD',
  'Asia/Shanghai',
  1500,
  2000,
  false,
  false,
  '{"standard":{"30":500,"90":1500,"180":3000,"365":6000},"large":{"30":1000,"90":3000,"180":6000,"365":12000}}'::jsonb,
  '{"before_expiry_days":[14,7,3,1],"after_expiry_days":[1,7,15,30,60]}'::jsonb,
  'a6b8c4d9e1f2031425364758697a8b9c0d1e2f3a4b5c6d7e8f90123456789abc',
  now(),
  'Default §08/§64.5 independent Golden Sample custody schedule (explicit 30/90/180/365d terms, auto-renew disabled)'
) ON CONFLICT (semantic_version) DO NOTHING;


-- 2. Golden Sample Independent Custody Contracts
CREATE TABLE IF NOT EXISTS golden_sample_custody_contracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_no text NOT NULL UNIQUE CHECK (char_length(contract_no) >= 6 AND char_length(contract_no) <= 64),
  benchmark_id uuid NOT NULL REFERENCES golden_sample_benchmarks(id) ON DELETE RESTRICT,
  org_id uuid NOT NULL REFERENCES organizations(id),
  warehouse_id uuid REFERENCES warehouses(id),
  policy_version_id uuid REFERENCES golden_sample_storage_policies(id),
  locked_policy_snapshot jsonb NOT NULL,
  contract_kind text NOT NULL CHECK (contract_kind IN ('initial', 'renewal')),
  size_tier text NOT NULL CHECK (size_tier IN ('standard', 'large')),
  term_days integer NOT NULL CHECK (term_days IN (30, 90, 180, 365)),
  auto_renew boolean NOT NULL DEFAULT false CHECK (auto_renew = false),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency IN ('USD', 'CNY')),
  archival_fee_cents integer NOT NULL DEFAULT 0 CHECK (archival_fee_cents >= 0),
  custody_fee_cents integer NOT NULL DEFAULT 0 CHECK (custody_fee_cents >= 0),
  first_30d_included_credit_cents integer NOT NULL DEFAULT 0 CHECK (first_30d_included_credit_cents >= 0),
  total_fee_cents integer NOT NULL CHECK (total_fee_cents >= 0),
  archival_fee_already_paid boolean NOT NULL DEFAULT false,
  state text NOT NULL DEFAULT 'pending_payment' CHECK (
    state IN (
      'pending_payment',
      'active',
      'expired',
      'superseded',
      'terminated_retired',
      'terminated_retrieved',
      'cancelled'
    )
  ),
  receivable_obligation_id uuid REFERENCES receivable_obligations(id),
  billing_statement_id uuid REFERENCES billing_statements(id),
  payment_intent_id uuid REFERENCES billing_payment_intents(id),
  starts_at timestamptz,
  expires_at timestamptz,
  paid_at timestamptz,
  activated_at timestamptz,
  terminated_at timestamptz,
  termination_reason text CHECK (termination_reason IS NULL OR char_length(termination_reason) <= 500),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (state <> 'active' OR (paid_at IS NOT NULL AND starts_at IS NOT NULL AND expires_at IS NOT NULL AND expires_at > starts_at))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_gscc_one_pending_per_benchmark
  ON golden_sample_custody_contracts (benchmark_id)
  WHERE state = 'pending_payment';

CREATE INDEX IF NOT EXISTS idx_gscc_org_benchmark_state
  ON golden_sample_custody_contracts (org_id, benchmark_id, state, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_gscc_obligation
  ON golden_sample_custody_contracts (receivable_obligation_id)
  WHERE receivable_obligation_id IS NOT NULL;

CREATE OR REPLACE FUNCTION guard_golden_sample_custody_contracts()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'golden_sample_custody_contracts rows are audit-retained and cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.contract_no IS DISTINCT FROM OLD.contract_no
     OR NEW.benchmark_id IS DISTINCT FROM OLD.benchmark_id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.policy_version_id IS DISTINCT FROM OLD.policy_version_id
     OR NEW.locked_policy_snapshot IS DISTINCT FROM OLD.locked_policy_snapshot
     OR NEW.contract_kind IS DISTINCT FROM OLD.contract_kind
     OR NEW.size_tier IS DISTINCT FROM OLD.size_tier
     OR NEW.term_days IS DISTINCT FROM OLD.term_days
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.archival_fee_cents IS DISTINCT FROM OLD.archival_fee_cents
     OR NEW.custody_fee_cents IS DISTINCT FROM OLD.custody_fee_cents
     OR NEW.first_30d_included_credit_cents IS DISTINCT FROM OLD.first_30d_included_credit_cents
     OR NEW.total_fee_cents IS DISTINCT FROM OLD.total_fee_cents
     OR NEW.archival_fee_already_paid IS DISTINCT FROM OLD.archival_fee_already_paid
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'golden_sample_custody_contracts commercial terms and identity cannot be mutated'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.paid_at IS NOT NULL THEN
    IF NEW.paid_at IS DISTINCT FROM OLD.paid_at
       OR NEW.payment_intent_id IS DISTINCT FROM OLD.payment_intent_id
       OR NEW.starts_at IS DISTINCT FROM OLD.starts_at
       OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
       OR NEW.activated_at IS DISTINCT FROM OLD.activated_at
    THEN
      RAISE EXCEPTION 'settled golden_sample_custody_contracts payment and term window are immutable'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF NEW.state = 'active'
     AND (NEW.paid_at IS NULL OR NEW.starts_at IS NULL OR NEW.expires_at IS NULL OR NEW.expires_at <= NEW.starts_at) THEN
    RAISE EXCEPTION 'golden_sample_custody_contracts cannot become active without verified payment and valid term bounds'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_golden_sample_custody_contracts_guard ON golden_sample_custody_contracts;
CREATE TRIGGER trg_golden_sample_custody_contracts_guard
  BEFORE UPDATE OR DELETE ON golden_sample_custody_contracts
  FOR EACH ROW
  EXECUTE FUNCTION guard_golden_sample_custody_contracts();


-- 3. Append-Only Golden Sample Lifecycle Ledger
CREATE TABLE IF NOT EXISTS golden_sample_lifecycle_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  benchmark_id uuid NOT NULL REFERENCES golden_sample_benchmarks(id) ON DELETE RESTRICT,
  contract_id uuid REFERENCES golden_sample_custody_contracts(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  warehouse_id uuid REFERENCES warehouses(id),
  event_type text NOT NULL CHECK (
    event_type IN (
      'contract_selected',
      'contract_cancelled',
      'contract_paid_activated',
      'contract_renewed',
      'expired_deactivated',
      'frozen_anomaly',
      'unfrozen_verified',
      'replaced_superseded',
      'retired_custody',
      'retrieval_requested',
      'retrieval_completed'
    )
  ),
  from_state text,
  to_state text NOT NULL,
  reason text CHECK (reason IS NULL OR char_length(reason) <= 500),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gsle_benchmark_created
  ON golden_sample_lifecycle_events (benchmark_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_golden_sample_lifecycle_events_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'golden_sample_lifecycle_events is append-only and cannot be modified or deleted'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_golden_sample_lifecycle_events_append_only ON golden_sample_lifecycle_events;
CREATE TRIGGER trg_golden_sample_lifecycle_events_append_only
  BEFORE UPDATE OR DELETE ON golden_sample_lifecycle_events
  FOR EACH ROW
  EXECUTE FUNCTION guard_golden_sample_lifecycle_events_append_only();


-- 4. Deduplicated Golden Sample Expiry Reminder Deliveries
CREATE TABLE IF NOT EXISTS golden_sample_reminder_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  benchmark_id uuid NOT NULL REFERENCES golden_sample_benchmarks(id) ON DELETE RESTRICT,
  contract_id uuid NOT NULL REFERENCES golden_sample_custody_contracts(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  stage_code text NOT NULL CHECK (char_length(stage_code) >= 2 AND char_length(stage_code) <= 64),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'cancelled')),
  outbox_event_id bigint REFERENCES outbox_events(id),
  cancelled_at timestamptz,
  cancel_reason text CHECK (cancel_reason IS NULL OR char_length(cancel_reason) <= 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (benchmark_id, contract_id, stage_code)
);

CREATE INDEX IF NOT EXISTS idx_gsrd_org_status
  ON golden_sample_reminder_deliveries (org_id, status, created_at DESC);


-- 5. Additive Lifecycle, Version Lineage & Retrieval Columns on golden_sample_benchmarks
ALTER TABLE golden_sample_benchmarks
  ADD COLUMN IF NOT EXISTS superseded_by_benchmark_id uuid REFERENCES golden_sample_benchmarks(id),
  ADD COLUMN IF NOT EXISTS supersedes_benchmark_id uuid REFERENCES golden_sample_benchmarks(id),
  ADD COLUMN IF NOT EXISTS retired_at timestamptz,
  ADD COLUMN IF NOT EXISTS retired_reason text CHECK (retired_reason IS NULL OR char_length(retired_reason) <= 500),
  ADD COLUMN IF NOT EXISTS retrieved_at timestamptz,
  ADD COLUMN IF NOT EXISTS retrieval_disposition_id uuid REFERENCES disposition_requests(id),
  ADD COLUMN IF NOT EXISTS condition_status text NOT NULL DEFAULT 'intact'
    CHECK (condition_status IN ('intact', 'aging', 'damaged', 'contaminated', 'under_review')),
  ADD COLUMN IF NOT EXISTS usage_count integer NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
  ADD COLUMN IF NOT EXISTS source_business_report_id uuid REFERENCES report_business_reports(id),
  ADD COLUMN IF NOT EXISTS size_tier text NOT NULL DEFAULT 'standard'
    CHECK (size_tier IN ('standard', 'large')),
  ADD COLUMN IF NOT EXISTS customer_approved_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS customer_approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS frozen_by uuid REFERENCES users(id);

CREATE INDEX IF NOT EXISTS idx_gsb_active_expiry
  ON golden_sample_benchmarks (state, expires_at)
  WHERE state = 'active';
