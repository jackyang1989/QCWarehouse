-- 065_ordinary_storage_policies_clocks_and_accruals.sql
-- PKG-9 Wave 57 (TASK-227 · E520–E524): Ordinary Storage Policies, Versioned Snapshots,
-- STG-01..03 Post-Report / Waiting / Paused Clocks, Mutually Exclusive Billing Segments,
-- Idempotent 24h Accruals/Waivers, and Deduplicated Overdue Reminders.
-- Strictly additive migration; historical 001–064 remain untouched.

CREATE TABLE storage_policy_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_code text NOT NULL CHECK (policy_code ~ '^[A-Z0-9_-]{3,40}$'),
  version_no integer NOT NULL CHECK (version_no >= 1),
  semantic_version text NOT NULL UNIQUE CHECK (char_length(semantic_version) >= 3 AND char_length(semantic_version) <= 80),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'published', 'superseded')),
  timezone text NOT NULL DEFAULT 'Asia/Shanghai' CHECK (char_length(timezone) >= 3 AND char_length(timezone) <= 64),
  ordinary_free_days integer NOT NULL DEFAULT 15 CHECK (ordinary_free_days >= 1 AND ordinary_free_days <= 365),
  bulk_free_days integer NOT NULL DEFAULT 15 CHECK (bulk_free_days >= 1 AND bulk_free_days <= 365),
  waiting_default_days integer NOT NULL DEFAULT 15 CHECK (waiting_default_days >= 1 AND waiting_default_days <= 365),
  statement_cycle_days integer NOT NULL DEFAULT 30 CHECK (statement_cycle_days >= 1 AND statement_cycle_days <= 365),
  rate_schedule jsonb NOT NULL,
  reminder_schedule jsonb NOT NULL,
  config_hash text NOT NULL CHECK (config_hash ~ '^[a-f0-9]{64}$'),
  simulation_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid NOT NULL REFERENCES users(id),
  submitted_by uuid REFERENCES users(id),
  submitted_at timestamptz,
  published_by uuid REFERENCES users(id),
  published_at timestamptz,
  superseded_at timestamptz,
  notes text CHECK (notes IS NULL OR char_length(notes) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (policy_code, version_no),
  CHECK (published_by IS NULL OR published_by <> created_by),
  CHECK (published_by IS NULL OR submitted_by IS NULL OR published_by <> submitted_by),
  CHECK ((status IN ('published', 'superseded')) = (published_by IS NOT NULL AND published_at IS NOT NULL)),
  CHECK ((status = 'superseded') = (superseded_at IS NOT NULL))
);

CREATE UNIQUE INDEX uq_storage_policy_versions_published
  ON storage_policy_versions (policy_code)
  WHERE status = 'published';

CREATE OR REPLACE FUNCTION guard_storage_policy_versions()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'storage_policy_versions cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.status = 'superseded' THEN
    RAISE EXCEPTION 'superseded storage_policy_versions row is immutable'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.status = 'published' THEN
    IF NEW.id <> OLD.id
      OR NEW.policy_code <> OLD.policy_code
      OR NEW.version_no <> OLD.version_no
      OR NEW.semantic_version <> OLD.semantic_version
      OR NEW.timezone <> OLD.timezone
      OR NEW.ordinary_free_days <> OLD.ordinary_free_days
      OR NEW.bulk_free_days <> OLD.bulk_free_days
      OR NEW.waiting_default_days <> OLD.waiting_default_days
      OR NEW.statement_cycle_days <> OLD.statement_cycle_days
      OR NEW.rate_schedule IS DISTINCT FROM OLD.rate_schedule
      OR NEW.reminder_schedule IS DISTINCT FROM OLD.reminder_schedule
      OR NEW.config_hash <> OLD.config_hash
      OR NEW.created_by <> OLD.created_by
      OR NEW.published_by IS DISTINCT FROM OLD.published_by
      OR NEW.published_at IS DISTINCT FROM OLD.published_at
      OR NEW.status <> 'superseded'
      OR NEW.superseded_at IS NULL
    THEN
      RAISE EXCEPTION 'published storage_policy_versions row is immutable except active -> superseded'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_storage_policy_versions_guard
  BEFORE UPDATE OR DELETE ON storage_policy_versions
  FOR EACH ROW
  EXECUTE FUNCTION guard_storage_policy_versions();


CREATE TABLE storage_custody_clocks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  warehouse_item_id uuid NOT NULL REFERENCES warehouse_items(id),
  order_id uuid REFERENCES orders(id),
  order_line_id uuid REFERENCES order_lines(id),
  business_report_id uuid REFERENCES report_business_reports(id),
  initial_release_id uuid REFERENCES report_publish_releases(id),
  clock_kind text NOT NULL CHECK (clock_kind IN ('customer_waiting', 'post_report_free', 'return_reintake')),
  status text NOT NULL CHECK (
    status IN (
      'free_active',
      'waiting_free',
      'paused_platform',
      'overdue_accruing',
      'paused_manual_quote',
      'dispatched_stopped',
      'cancelled_stopped'
    )
  ),
  policy_version_id uuid REFERENCES storage_policy_versions(id),
  locked_policy_snapshot jsonb NOT NULL,
  policy_timezone text NOT NULL DEFAULT 'Asia/Shanghai',
  free_window_days integer NOT NULL CHECK (free_window_days >= 0 AND free_window_days <= 365),
  free_started_at timestamptz NOT NULL,
  free_until_at timestamptz NOT NULL,
  paused_started_at timestamptz,
  paused_responsibility text CHECK (paused_responsibility IS NULL OR paused_responsibility IN ('platform', 'customer')),
  accumulated_platform_paused_seconds bigint NOT NULL DEFAULT 0 CHECK (accumulated_platform_paused_seconds >= 0),
  accumulated_customer_paused_seconds bigint NOT NULL DEFAULT 0 CHECK (accumulated_customer_paused_seconds >= 0),
  last_accrued_cycle_end timestamptz,
  accrued_cycles integer NOT NULL DEFAULT 0 CHECK (accrued_cycles >= 0),
  accrued_gross_cents integer NOT NULL DEFAULT 0 CHECK (accrued_gross_cents >= 0),
  waived_cents integer NOT NULL DEFAULT 0 CHECK (waived_cents >= 0),
  outstanding_cents integer GENERATED ALWAYS AS (GREATEST(0, accrued_gross_cents - waived_cents)) STORED,
  disposal_review_flagged_at timestamptz,
  stopped_at timestamptz,
  stop_reason text CHECK (stop_reason IS NULL OR char_length(stop_reason) <= 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status IN ('dispatched_stopped', 'cancelled_stopped')) = (stopped_at IS NOT NULL))
);

CREATE UNIQUE INDEX uq_storage_custody_clocks_live_item
  ON storage_custody_clocks (warehouse_item_id)
  WHERE status NOT IN ('dispatched_stopped', 'cancelled_stopped');

CREATE INDEX idx_storage_custody_clocks_org_status
  ON storage_custody_clocks (org_id, status, free_until_at);

CREATE OR REPLACE FUNCTION guard_storage_custody_clocks()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'storage_custody_clocks rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.id <> OLD.id
    OR NEW.org_id <> OLD.org_id
    OR NEW.warehouse_item_id <> OLD.warehouse_item_id
    OR NEW.locked_policy_snapshot IS DISTINCT FROM OLD.locked_policy_snapshot
  THEN
    RAISE EXCEPTION 'storage_custody_clocks identity and locked_policy_snapshot are immutable'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.free_window_days < OLD.free_window_days THEN
    RAISE EXCEPTION 'storage_custody_clocks.free_window_days cannot be retroactively reduced'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.status IN ('dispatched_stopped', 'cancelled_stopped') THEN
    -- Allow post-stop financial waivers/reversals ONLY when all non-waiver columns stay unchanged.
    IF NEW.status <> OLD.status
      OR NEW.clock_kind <> OLD.clock_kind
      OR NEW.free_window_days <> OLD.free_window_days
      OR NEW.free_started_at <> OLD.free_started_at
      OR NEW.free_until_at <> OLD.free_until_at
      OR NEW.accrued_gross_cents <> OLD.accrued_gross_cents
      OR NEW.accrued_cycles <> OLD.accrued_cycles
      OR NEW.stopped_at IS DISTINCT FROM OLD.stopped_at
      OR NEW.stop_reason IS DISTINCT FROM OLD.stop_reason
      OR NEW.waived_cents < OLD.waived_cents
      OR NEW.waived_cents > OLD.accrued_gross_cents
    THEN
      RAISE EXCEPTION 'stopped storage_custody_clocks row (%) is immutable except bounded post-stop waivers', OLD.status
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_storage_custody_clocks_guard
  BEFORE UPDATE OR DELETE ON storage_custody_clocks
  FOR EACH ROW
  EXECUTE FUNCTION guard_storage_custody_clocks();


CREATE TABLE storage_clock_events (
  id bigserial PRIMARY KEY,
  clock_id uuid NOT NULL REFERENCES storage_custody_clocks(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  warehouse_item_id uuid NOT NULL REFERENCES warehouse_items(id),
  event_type text NOT NULL CHECK (char_length(event_type) >= 2 AND char_length(event_type) <= 80),
  previous_status text,
  new_status text NOT NULL,
  responsibility text NOT NULL DEFAULT 'system' CHECK (responsibility IN ('platform', 'customer', 'system')),
  effective_at timestamptz NOT NULL,
  free_until_before timestamptz,
  free_until_after timestamptz,
  actor_id uuid REFERENCES users(id),
  reason text CHECK (reason IS NULL OR char_length(reason) <= 500),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_storage_clock_events_clock_time
  ON storage_clock_events (clock_id, effective_at DESC, id DESC);

CREATE OR REPLACE FUNCTION guard_storage_clock_events_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'storage_clock_events is append-only'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_storage_clock_events_append_only
  BEFORE UPDATE OR DELETE ON storage_clock_events
  FOR EACH ROW
  EXECUTE FUNCTION guard_storage_clock_events_append_only();


CREATE TABLE storage_billing_segments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clock_id uuid NOT NULL REFERENCES storage_custody_clocks(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  warehouse_item_id uuid NOT NULL REFERENCES warehouse_items(id),
  billing_mode text NOT NULL CHECK (
    billing_mode IN ('per_item', 'per_carton', 'per_volume_cbm', 'special_manual_quote')
  ),
  tier_code text NOT NULL CHECK (
    tier_code IN (
      'light_item',
      'standard_apparel',
      'heavy_apparel',
      'carton_small',
      'carton_medium',
      'carton_large',
      'bulk_cbm',
      'special_manual_quote'
    )
  ),
  unit_rate_cents integer NOT NULL CHECK (unit_rate_cents >= 0),
  quantity_units numeric(12,4) NOT NULL DEFAULT 1 CHECK (quantity_units > 0),
  volume_cbm numeric(10,4) CHECK (volume_cbm IS NULL OR volume_cbm > 0),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency IN ('USD', 'CNY')),
  effective_from timestamptz NOT NULL,
  effective_to timestamptz,
  change_reason text NOT NULL CHECK (char_length(change_reason) >= 2 AND char_length(change_reason) <= 300),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((billing_mode <> 'per_volume_cbm') OR (volume_cbm IS NOT NULL AND volume_cbm > 0)),
  CHECK (effective_to IS NULL OR effective_to >= effective_from)
);

CREATE UNIQUE INDEX uq_storage_billing_segments_active
  ON storage_billing_segments (clock_id)
  WHERE effective_to IS NULL;

CREATE INDEX idx_storage_billing_segments_clock
  ON storage_billing_segments (clock_id, effective_from ASC);

CREATE OR REPLACE FUNCTION guard_storage_billing_segments()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'storage_billing_segments cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.effective_to IS NOT NULL THEN
    RAISE EXCEPTION 'closed storage_billing_segments row is immutable'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.id <> OLD.id
    OR NEW.clock_id <> OLD.clock_id
    OR NEW.org_id <> OLD.org_id
    OR NEW.warehouse_item_id <> OLD.warehouse_item_id
    OR NEW.billing_mode <> OLD.billing_mode
    OR NEW.tier_code <> OLD.tier_code
    OR NEW.unit_rate_cents <> OLD.unit_rate_cents
    OR NEW.quantity_units <> OLD.quantity_units
    OR NEW.effective_from <> OLD.effective_from
    OR NEW.effective_to IS NULL
  THEN
    RAISE EXCEPTION 'storage_billing_segments only allows closing active segment with effective_to'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_storage_billing_segments_guard
  BEFORE UPDATE OR DELETE ON storage_billing_segments
  FOR EACH ROW
  EXECUTE FUNCTION guard_storage_billing_segments();


CREATE TABLE storage_fee_accruals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clock_id uuid NOT NULL REFERENCES storage_custody_clocks(id),
  segment_id uuid NOT NULL REFERENCES storage_billing_segments(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  warehouse_item_id uuid NOT NULL REFERENCES warehouse_items(id),
  accrual_period_key text NOT NULL CHECK (char_length(accrual_period_key) >= 4 AND char_length(accrual_period_key) <= 120),
  entry_kind text NOT NULL CHECK (entry_kind IN ('accrual', 'waiver', 'reversal')),
  cycle_index integer NOT NULL CHECK (cycle_index >= 1),
  cycle_started_at timestamptz NOT NULL,
  cycle_ended_at timestamptz NOT NULL,
  billing_mode text NOT NULL,
  tier_code text NOT NULL,
  unit_rate_cents integer NOT NULL CHECK (unit_rate_cents >= 0),
  quantity_units numeric(12,4) NOT NULL,
  amount_cents integer NOT NULL CHECK (
    (entry_kind = 'accrual' AND amount_cents > 0)
    OR (entry_kind IN ('waiver', 'reversal') AND amount_cents < 0)
  ),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency IN ('USD', 'CNY')),
  waived_by uuid REFERENCES users(id),
  reason text CHECK (reason IS NULL OR char_length(reason) <= 500),
  receivable_obligation_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (clock_id, accrual_period_key, entry_kind)
);

CREATE INDEX idx_storage_fee_accruals_org_clock
  ON storage_fee_accruals (org_id, clock_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_storage_fee_accruals_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'storage_fee_accruals is append-only; use waiver/reversal entries instead of mutating history'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_storage_fee_accruals_append_only
  BEFORE UPDATE OR DELETE ON storage_fee_accruals
  FOR EACH ROW
  EXECUTE FUNCTION guard_storage_fee_accruals_append_only();


CREATE TABLE storage_reminder_dispatches (
  id bigserial PRIMARY KEY,
  clock_id uuid NOT NULL REFERENCES storage_custody_clocks(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  reminder_key text NOT NULL CHECK (char_length(reminder_key) >= 4 AND char_length(reminder_key) <= 120),
  stage_code text NOT NULL CHECK (
    stage_code IN (
      'report_published_free_started',
      'expiring_5d',
      'expiring_3d',
      'expiring_1d',
      'expired_day0',
      'overdue_7d',
      'overdue_15d',
      'overdue_30d',
      'overdue_60d_review'
    )
  ),
  outbox_event_id bigint REFERENCES outbox_events(id),
  scheduled_for timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (clock_id, reminder_key)
);

CREATE OR REPLACE FUNCTION guard_storage_reminder_dispatches_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'storage_reminder_dispatches is append-only'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_storage_reminder_dispatches_append_only
  BEFORE UPDATE OR DELETE ON storage_reminder_dispatches
  FOR EACH ROW
  EXECUTE FUNCTION guard_storage_reminder_dispatches_append_only();
