-- 056: Unified Five-Mode Freight Engine, Region Priority Rules, CNY/USD FX Lock & Immutable Quote Snapshots (TASK-223 / PKG-9 Wave 48)

CREATE TABLE IF NOT EXISTS freight_fx_rates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pair text NOT NULL DEFAULT 'CNY_USD' CHECK (pair IN ('CNY_USD')),
  cny_per_usd numeric(12,6) NOT NULL CHECK (cny_per_usd > 0),
  source text NOT NULL,
  effective_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CHECK (expires_at > effective_at),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'expired', 'archived')),
  note text,
  created_by uuid NOT NULL REFERENCES users(id),
  published_by uuid REFERENCES users(id),
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS one_active_freight_fx_rate
  ON freight_fx_rates (pair)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS freight_fx_rates_status_idx
  ON freight_fx_rates (pair, status, effective_at DESC);

CREATE TABLE IF NOT EXISTS freight_delivery_zones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name_zh text NOT NULL,
  name_en text NOT NULL,
  priority int NOT NULL DEFAULT 100 CHECK (priority >= 1),
  description_zh text,
  description_en text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by uuid NOT NULL REFERENCES users(id),
  updated_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS freight_delivery_zone_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  zone_id uuid NOT NULL REFERENCES freight_delivery_zones(id) ON DELETE CASCADE,
  region_dataset_version_id uuid NOT NULL REFERENCES region_dataset_versions(id),
  region_id uuid REFERENCES regions(id),
  stable_region_key text NOT NULL,
  admin_level text NOT NULL CHECK (admin_level IN ('province', 'prefecture', 'county', 'township')),
  region_name_zh text NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (zone_id, stable_region_key)
);

CREATE INDEX IF NOT EXISTS freight_zone_members_key_idx
  ON freight_delivery_zone_members (stable_region_key, admin_level);

CREATE TABLE IF NOT EXISTS freight_rate_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name_zh text NOT NULL,
  name_en text NOT NULL,
  carrier_code text NOT NULL,
  carrier_name_zh text NOT NULL,
  carrier_name_en text NOT NULL,
  service_tier text NOT NULL DEFAULT 'standard_express',
  billing_mode text NOT NULL CHECK (billing_mode IN (
    'actual_weight_kg',
    'volumetric_weight_kg',
    'direct_volume_cbm',
    'per_parcel_fixed',
    'manual_quote'
  )),
  parcel_scope text NOT NULL DEFAULT 'per_parcel' CHECK (parcel_scope IN ('per_parcel', 'whole_shipment')),
  volumetric_divisor int CHECK (volumetric_divisor IS NULL OR volumetric_divisor > 0),
  volumetric_weight_policy text NOT NULL DEFAULT 'max_actual_or_volumetric' CHECK (volumetric_weight_policy IN ('volumetric_only', 'max_actual_or_volumetric')),
  supports_pickup boolean NOT NULL DEFAULT false,
  supports_self_pickup boolean NOT NULL DEFAULT false,
  public_visible boolean NOT NULL DEFAULT true,
  is_default boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by uuid NOT NULL REFERENCES users(id),
  updated_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_freight_template_divisor CHECK (
    billing_mode <> 'volumetric_weight_kg' OR (volumetric_divisor IS NOT NULL AND volumetric_divisor > 0)
  )
);

CREATE TABLE IF NOT EXISTS freight_rate_template_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id uuid NOT NULL REFERENCES freight_rate_templates(id),
  version int NOT NULL CHECK (version >= 1),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  billing_mode text NOT NULL CHECK (billing_mode IN (
    'actual_weight_kg',
    'volumetric_weight_kg',
    'direct_volume_cbm',
    'per_parcel_fixed',
    'manual_quote'
  )),
  parcel_scope text NOT NULL DEFAULT 'per_parcel' CHECK (parcel_scope IN ('per_parcel', 'whole_shipment')),
  volumetric_divisor int CHECK (volumetric_divisor IS NULL OR volumetric_divisor > 0),
  volumetric_weight_policy text NOT NULL DEFAULT 'max_actual_or_volumetric' CHECK (volumetric_weight_policy IN ('volumetric_only', 'max_actual_or_volumetric')),
  supports_pickup boolean NOT NULL DEFAULT false,
  supports_self_pickup boolean NOT NULL DEFAULT false,
  promote_to_default_on_publish boolean NOT NULL DEFAULT false,
  handling_fee_sell_cny_cents int NOT NULL DEFAULT 0 CHECK (handling_fee_sell_cny_cents >= 0),
  handling_fee_cost_cny_cents int NOT NULL DEFAULT 0 CHECK (handling_fee_cost_cny_cents >= 0),
  min_charge_sell_cny_cents int NOT NULL DEFAULT 0 CHECK (min_charge_sell_cny_cents >= 0),
  pickup_fee_sell_cny_cents int NOT NULL DEFAULT 0 CHECK (pickup_fee_sell_cny_cents >= 0),
  pickup_fee_cost_cny_cents int NOT NULL DEFAULT 0 CHECK (pickup_fee_cost_cny_cents >= 0),
  pickup_fee_mode text NOT NULL DEFAULT 'per_parcel' CHECK (pickup_fee_mode IN ('per_parcel', 'per_shipment')),
  self_pickup_discount_cny_cents int NOT NULL DEFAULT 0 CHECK (self_pickup_discount_cny_cents >= 0),
  max_weight_kg_micro bigint CHECK (max_weight_kg_micro IS NULL OR max_weight_kg_micro > 0),
  max_volume_cbm_micro bigint CHECK (max_volume_cbm_micro IS NULL OR max_volume_cbm_micro > 0),
  max_single_edge_mm int CHECK (max_single_edge_mm IS NULL OR max_single_edge_mm > 0),
  note_zh text,
  note_en text,
  effective_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  submitted_by uuid REFERENCES users(id),
  published_by uuid REFERENCES users(id),
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (template_id, version),
  CONSTRAINT chk_freight_ver_divisor CHECK (
    billing_mode <> 'volumetric_weight_kg' OR (volumetric_divisor IS NOT NULL AND volumetric_divisor > 0)
  )
);

CREATE INDEX IF NOT EXISTS freight_template_versions_pub_idx
  ON freight_rate_template_versions (template_id, status, version DESC);

CREATE OR REPLACE FUNCTION guard_freight_template_versions_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'freight_rate_template_versions rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.status <> 'draft' THEN
    IF NOT (
      OLD.status = 'published'
      AND NEW.status = 'archived'
      AND NEW.template_id = OLD.template_id
      AND NEW.version = OLD.version
      AND NEW.billing_mode = OLD.billing_mode
      AND NEW.parcel_scope = OLD.parcel_scope
      AND NEW.volumetric_divisor IS NOT DISTINCT FROM OLD.volumetric_divisor
      AND NEW.volumetric_weight_policy = OLD.volumetric_weight_policy
      AND NEW.supports_pickup = OLD.supports_pickup
      AND NEW.supports_self_pickup = OLD.supports_self_pickup
      AND NEW.promote_to_default_on_publish = OLD.promote_to_default_on_publish
      AND NEW.handling_fee_sell_cny_cents = OLD.handling_fee_sell_cny_cents
      AND NEW.handling_fee_cost_cny_cents = OLD.handling_fee_cost_cny_cents
      AND NEW.min_charge_sell_cny_cents = OLD.min_charge_sell_cny_cents
      AND NEW.pickup_fee_sell_cny_cents = OLD.pickup_fee_sell_cny_cents
      AND NEW.pickup_fee_cost_cny_cents = OLD.pickup_fee_cost_cny_cents
      AND NEW.pickup_fee_mode = OLD.pickup_fee_mode
      AND NEW.self_pickup_discount_cny_cents = OLD.self_pickup_discount_cny_cents
      AND NEW.max_weight_kg_micro IS NOT DISTINCT FROM OLD.max_weight_kg_micro
      AND NEW.max_volume_cbm_micro IS NOT DISTINCT FROM OLD.max_volume_cbm_micro
      AND NEW.max_single_edge_mm IS NOT DISTINCT FROM OLD.max_single_edge_mm
      AND NEW.effective_at IS NOT DISTINCT FROM OLD.effective_at
      AND NEW.published_by IS NOT DISTINCT FROM OLD.published_by
      AND NEW.published_at IS NOT DISTINCT FROM OLD.published_at
    ) THEN
      RAISE EXCEPTION 'Published/archived freight_rate_template_versions are immutable'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_freight_template_versions_immutable ON freight_rate_template_versions;
CREATE TRIGGER trg_freight_template_versions_immutable
  BEFORE UPDATE OR DELETE ON freight_rate_template_versions
  FOR EACH ROW EXECUTE FUNCTION guard_freight_template_versions_immutable();

CREATE TABLE IF NOT EXISTS freight_rate_region_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_version_id uuid NOT NULL REFERENCES freight_rate_template_versions(id) ON DELETE CASCADE,
  match_scope text NOT NULL CHECK (match_scope IN ('township', 'county', 'prefecture', 'province', 'delivery_zone', 'default')),
  target_stable_region_key text,
  target_region_id uuid REFERENCES regions(id),
  delivery_zone_id uuid REFERENCES freight_delivery_zones(id),
  rule_kind text NOT NULL DEFAULT 'rate' CHECK (rule_kind IN ('rate', 'blocked', 'restricted_manual')),
  is_explicit_exception boolean NOT NULL DEFAULT false,
  first_unit_micro bigint CHECK (first_unit_micro IS NULL OR first_unit_micro > 0),
  extra_step_micro bigint CHECK (extra_step_micro IS NULL OR extra_step_micro > 0),
  first_sell_cny_cents int CHECK (first_sell_cny_cents IS NULL OR first_sell_cny_cents >= 0),
  extra_sell_cny_cents int CHECK (extra_sell_cny_cents IS NULL OR extra_sell_cny_cents >= 0),
  first_cost_cny_cents int CHECK (first_cost_cny_cents IS NULL OR first_cost_cny_cents >= 0),
  extra_cost_cny_cents int CHECK (extra_cost_cny_cents IS NULL OR extra_cost_cny_cents >= 0),
  max_weight_kg_micro bigint CHECK (max_weight_kg_micro IS NULL OR max_weight_kg_micro > 0),
  max_volume_cbm_micro bigint CHECK (max_volume_cbm_micro IS NULL OR max_volume_cbm_micro > 0),
  reason_zh text,
  reason_en text,
  priority int NOT NULL DEFAULT 100 CHECK (priority >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_freight_rule_target CHECK (
    (match_scope = 'default' AND target_stable_region_key IS NULL AND delivery_zone_id IS NULL)
    OR (match_scope = 'delivery_zone' AND delivery_zone_id IS NOT NULL AND target_stable_region_key IS NULL)
    OR (match_scope IN ('province', 'prefecture', 'county', 'township') AND target_stable_region_key IS NOT NULL AND delivery_zone_id IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS freight_region_rules_ver_idx
  ON freight_rate_region_rules (template_version_id, match_scope, priority);

CREATE INDEX IF NOT EXISTS freight_region_rules_key_idx
  ON freight_rate_region_rules (template_version_id, target_stable_region_key)
  WHERE target_stable_region_key IS NOT NULL;

CREATE OR REPLACE FUNCTION guard_freight_region_rules_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_status text;
  v_ver_id uuid;
BEGIN
  v_ver_id := COALESCE(NEW.template_version_id, OLD.template_version_id);
  SELECT status INTO v_status FROM freight_rate_template_versions WHERE id = v_ver_id;
  IF v_status IS NOT NULL AND v_status <> 'draft' THEN
    RAISE EXCEPTION 'Region rules of non-draft freight_rate_template_versions are immutable'
      USING ERRCODE = '55000';
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS trg_freight_region_rules_immutable ON freight_rate_region_rules;
CREATE TRIGGER trg_freight_region_rules_immutable
  BEFORE INSERT OR UPDATE OR DELETE ON freight_rate_region_rules
  FOR EACH ROW EXECUTE FUNCTION guard_freight_region_rules_immutable();

CREATE TABLE IF NOT EXISTS freight_quote_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dispatch_quote_id uuid REFERENCES dispatch_quote_versions(id),
  dispatch_batch_id uuid REFERENCES dispatch_batches(id),
  org_id uuid REFERENCES organizations(id),
  quote_kind text NOT NULL CHECK (quote_kind IN ('public_preview', 'staff_preview', 'customer_estimate', 'formal_dispatch')),
  template_id uuid NOT NULL REFERENCES freight_rate_templates(id),
  template_version_id uuid NOT NULL REFERENCES freight_rate_template_versions(id),
  region_rule_id uuid REFERENCES freight_rate_region_rules(id),
  fx_rate_id uuid REFERENCES freight_fx_rates(id),
  fx_cny_per_usd numeric(12,6),
  region_dataset_version_id uuid REFERENCES region_dataset_versions(id),
  destination_region_path_codes text[] NOT NULL DEFAULT ARRAY[]::text[],
  destination_stable_region_keys text[] NOT NULL DEFAULT ARRAY[]::text[],
  address_snapshot_id uuid REFERENCES address_snapshots(id),
  billing_mode text NOT NULL,
  parcel_scope text NOT NULL,
  pickup_requested boolean NOT NULL DEFAULT false,
  self_pickup_requested boolean NOT NULL DEFAULT false,
  quote_status text NOT NULL CHECK (quote_status IN (
    'quoted',
    'manual_quote_required',
    'blocked_region',
    'incomplete_address',
    'missing_dimensions',
    'over_limit'
  )),
  sell_cny_cents int CHECK (sell_cny_cents IS NULL OR sell_cny_cents >= 0),
  sell_usd_cents int CHECK (sell_usd_cents IS NULL OR sell_usd_cents >= 0),
  cost_cny_cents int CHECK (cost_cny_cents IS NULL OR cost_cny_cents >= 0),
  cost_usd_cents int CHECK (cost_usd_cents IS NULL OR cost_usd_cents >= 0),
  gross_margin_cny_cents int,
  gross_margin_usd_cents int,
  input_snapshot jsonb NOT NULL,
  breakdown_snapshot jsonb NOT NULL,
  expires_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS freight_quote_snapshots_batch_idx
  ON freight_quote_snapshots (dispatch_batch_id, created_at DESC)
  WHERE dispatch_batch_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS freight_quote_snapshots_org_idx
  ON freight_quote_snapshots (org_id, created_at DESC)
  WHERE org_id IS NOT NULL;

CREATE OR REPLACE FUNCTION guard_freight_quote_snapshots_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'freight_quote_snapshots are append-only immutable records'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_freight_quote_snapshots_immutable ON freight_quote_snapshots;
CREATE TRIGGER trg_freight_quote_snapshots_immutable
  BEFORE UPDATE OR DELETE ON freight_quote_snapshots
  FOR EACH ROW EXECUTE FUNCTION guard_freight_quote_snapshots_immutable();

ALTER TABLE dispatch_quote_versions
  ADD COLUMN IF NOT EXISTS freight_quote_snapshot_id uuid REFERENCES freight_quote_snapshots(id);

CREATE INDEX IF NOT EXISTS dispatch_quote_versions_freight_snap_idx
  ON dispatch_quote_versions (freight_quote_snapshot_id)
  WHERE freight_quote_snapshot_id IS NOT NULL;
