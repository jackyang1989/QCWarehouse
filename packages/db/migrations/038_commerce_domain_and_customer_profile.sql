-- PKG-6 Wave 31 (TASK-204 · E400–E404):
-- Commerce Domain & Customer Profile Foundation
-- 1) Four-domain strict separation: standard catalog / customer product history / warehouse items / knowledge base
-- 2) Lightweight 3-step cart, service groups, per-module coverages, sampling plans, report locale sets & receivable links
-- 3) Optional B2B customer profiles & protected receiving-code lifecycle with DB-level immutability and cross-tenant isolation

BEGIN;

-- ============================================================================
-- 1. Customer Product History (Strictly per-org, optional & auto-precipitated)
--    Separate from catalog_product_types, warehouse_items, and knowledge_*
-- ============================================================================
CREATE TABLE IF NOT EXISTS customer_product_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  catalog_product_type_id uuid NOT NULL REFERENCES catalog_product_types(id),
  display_alias text CHECK (display_alias IS NULL OR char_length(display_alias) <= 160),
  notes text CHECK (notes IS NULL OR char_length(notes) <= 1000),
  supplier_alias text CHECK (supplier_alias IS NULL OR char_length(supplier_alias) <= 160),
  external_sku_ref text CHECK (external_sku_ref IS NULL OR char_length(external_sku_ref) <= 120),
  color_size_hint jsonb NOT NULL DEFAULT '{}'::jsonb,
  spec_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  default_module_codes text[] NOT NULL DEFAULT ARRAY[]::text[],
  provenance text NOT NULL DEFAULT 'auto_precipitated'
    CHECK (provenance IN ('auto_precipitated', 'customer_confirmed_link', 'split_from_history')),
  source_order_id uuid,
  source_warehouse_item_id uuid,
  parent_history_id uuid,
  favorite boolean NOT NULL DEFAULT false,
  archived boolean NOT NULL DEFAULT false,
  archived_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, org_id),
  FOREIGN KEY (source_order_id, org_id) REFERENCES orders(id, org_id),
  FOREIGN KEY (parent_history_id, org_id) REFERENCES customer_product_history(id, org_id)
);

CREATE INDEX IF NOT EXISTS idx_customer_product_history_org_active
  ON customer_product_history (org_id, archived, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_customer_product_history_org_catalog
  ON customer_product_history (org_id, catalog_product_type_id);

CREATE TABLE IF NOT EXISTS customer_product_history_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  history_product_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('auto_precipitated', 'confirmed_link', 'split', 'alias_updated', 'archived', 'unarchived')),
  related_order_id uuid,
  related_warehouse_item_id uuid,
  rationale text CHECK (rationale IS NULL OR char_length(rationale) <= 500),
  actor_user_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (history_product_id, org_id) REFERENCES customer_product_history(id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (related_order_id, org_id) REFERENCES orders(id, org_id)
);

CREATE INDEX IF NOT EXISTS idx_customer_product_history_links_org
  ON customer_product_history_links (org_id, history_product_id, created_at DESC);

-- ============================================================================
-- 2. Commerce Carts, Service Groups, Per-Module Coverages & Sampling Plans
--    No mandatory product profile, SKU, supplier, or PO required!
-- ============================================================================
CREATE TABLE IF NOT EXISTS commerce_carts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  created_by uuid NOT NULL REFERENCES users(id),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'quoted', 'converted', 'expired', 'abandoned')),
  revision int NOT NULL DEFAULT 1 CHECK (revision >= 1),
  source_estimate_draft_id uuid REFERENCES anonymous_estimate_drafts(id),
  source_manual_quote_id uuid REFERENCES structured_manual_quotes(id),
  ui_locale_at_creation text NOT NULL DEFAULT 'en-US' CHECK (ui_locale_at_creation IN ('en-US', 'zh-CN')),
  report_locale_set text[] NOT NULL DEFAULT ARRAY['en-US']::text[]
    CHECK (
      cardinality(report_locale_set) >= 1
      AND report_locale_set <@ ARRAY['en-US', 'zh-CN']::text[]
    ),
  primary_report_locale text NOT NULL DEFAULT 'en-US'
    CHECK (primary_report_locale IN ('en-US', 'zh-CN') AND primary_report_locale = ANY(report_locale_set)),
  selected_warehouse_id uuid REFERENCES warehouses(id),
  selected_legal_entity_id uuid REFERENCES legal_entities(id),
  selected_merchant_instance_id uuid REFERENCES merchant_instances(id),
  terms_version_id uuid REFERENCES terms_versions(id),
  storage_policy_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  frozen_quote_snapshot jsonb,
  frozen_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, org_id)
);

CREATE INDEX IF NOT EXISTS idx_commerce_carts_org_status
  ON commerce_carts (org_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS commerce_service_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cart_id uuid NOT NULL,
  org_id uuid NOT NULL,
  service_type text NOT NULL CHECK (service_type IN ('inspection', 'compare', 'reference_match')),
  group_label text NOT NULL CHECK (char_length(group_label) BETWEEN 1 AND 160),
  catalog_product_type_id uuid NOT NULL REFERENCES catalog_product_types(id),
  history_product_id uuid,
  reference_sample_id uuid,
  optional_sku_ref text CHECK (optional_sku_ref IS NULL OR char_length(optional_sku_ref) <= 120),
  optional_supplier_alias text CHECK (optional_supplier_alias IS NULL OR char_length(optional_supplier_alias) <= 160),
  optional_po_ref text CHECK (optional_po_ref IS NULL OR char_length(optional_po_ref) <= 120),
  optional_variant_matrix jsonb NOT NULL DEFAULT '[]'::jsonb,
  structure_answers jsonb NOT NULL DEFAULT '{}'::jsonb,
  expected_inbound_qty int NOT NULL CHECK (expected_inbound_qty > 0),
  purchased_base_inspection_qty int NOT NULL CHECK (purchased_base_inspection_qty > 0 AND purchased_base_inspection_qty <= expected_inbound_qty),
  is_full_batch_inbound boolean NOT NULL DEFAULT false,
  uninspected_custody_policy jsonb NOT NULL DEFAULT '{}'::jsonb,
  sampling_strategy text NOT NULL DEFAULT 'full'
    CHECK (sampling_strategy IN ('full', 'per_sku', 'percentage', 'designated_samples', 'random_seeded')),
  sampling_plan jsonb NOT NULL DEFAULT '{}'::jsonb,
  pricing_book_version_id uuid REFERENCES pricing_book_versions(id),
  pricing_quote_id uuid REFERENCES pricing_quotes(id),
  quoted_total_cents int CHECK (quoted_total_cents IS NULL OR quoted_total_cents >= 0),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  converted_order_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, org_id),
  FOREIGN KEY (cart_id, org_id) REFERENCES commerce_carts(id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (history_product_id, org_id) REFERENCES customer_product_history(id, org_id),
  FOREIGN KEY (converted_order_id, org_id) REFERENCES orders(id, org_id),
  CHECK (
    (expected_inbound_qty = purchased_base_inspection_qty AND NOT is_full_batch_inbound)
    OR is_full_batch_inbound
  )
);

CREATE INDEX IF NOT EXISTS idx_commerce_service_groups_cart
  ON commerce_service_groups (cart_id, org_id, created_at ASC);

CREATE TABLE IF NOT EXISTS commerce_group_module_coverages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_group_id uuid NOT NULL,
  org_id uuid NOT NULL,
  module_code text NOT NULL CHECK (char_length(module_code) BETWEEN 1 AND 80),
  coverage_qty int NOT NULL CHECK (coverage_qty > 0),
  overlap_mode text NOT NULL DEFAULT 'allow_overlap'
    CHECK (overlap_mode IN ('allow_overlap', 'dedicated_sample')),
  unit_cents int NOT NULL DEFAULT 0 CHECK (unit_cents >= 0),
  subtotal_cents int NOT NULL DEFAULT 0 CHECK (subtotal_cents >= 0),
  pricing_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (service_group_id, module_code),
  FOREIGN KEY (service_group_id, org_id) REFERENCES commerce_service_groups(id, org_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_commerce_group_module_coverages_group
  ON commerce_group_module_coverages (service_group_id, org_id);

-- ============================================================================
-- 3. Frozen Quote-to-Receivable Links (Historical Isolation & Immutability)
-- ============================================================================
CREATE TABLE IF NOT EXISTS commerce_quote_receivable_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  cart_id uuid NOT NULL,
  service_group_id uuid,
  order_id uuid,
  pricing_quote_id uuid REFERENCES pricing_quotes(id),
  charge_item_id uuid REFERENCES charge_items(id),
  legal_entity_id uuid NOT NULL REFERENCES legal_entities(id),
  merchant_instance_id uuid NOT NULL REFERENCES merchant_instances(id),
  report_locale_set text[] NOT NULL
    CHECK (
      cardinality(report_locale_set) >= 1
      AND report_locale_set <@ ARRAY['en-US', 'zh-CN']::text[]
    ),
  primary_report_locale text NOT NULL
    CHECK (primary_report_locale IN ('en-US', 'zh-CN') AND primary_report_locale = ANY(report_locale_set)),
  amount_cents int NOT NULL CHECK (amount_cents >= 0),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  frozen_snapshot jsonb NOT NULL,
  status text NOT NULL DEFAULT 'linked'
    CHECK (status IN ('linked', 'paid', 'voided', 'superseded')),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (cart_id, org_id) REFERENCES commerce_carts(id, org_id),
  FOREIGN KEY (service_group_id, org_id) REFERENCES commerce_service_groups(id, org_id),
  FOREIGN KEY (order_id, org_id) REFERENCES orders(id, org_id)
);

CREATE INDEX IF NOT EXISTS idx_commerce_quote_receivable_links_org
  ON commerce_quote_receivable_links (org_id, cart_id, created_at DESC);

CREATE OR REPLACE FUNCTION enforce_commerce_quote_receivable_link_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'commerce_quote_receivable_links is immutable and cannot be deleted';
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.cart_id IS DISTINCT FROM OLD.cart_id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.merchant_instance_id IS DISTINCT FROM OLD.merchant_instance_id
     OR NEW.report_locale_set IS DISTINCT FROM OLD.report_locale_set
     OR NEW.primary_report_locale IS DISTINCT FROM OLD.primary_report_locale
     OR NEW.amount_cents IS DISTINCT FROM OLD.amount_cents
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.frozen_snapshot IS DISTINCT FROM OLD.frozen_snapshot THEN
    RAISE EXCEPTION 'Frozen commercial snapshot fields on commerce_quote_receivable_links cannot be modified';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_commerce_quote_receivable_links_immutable ON commerce_quote_receivable_links;
CREATE TRIGGER trg_commerce_quote_receivable_links_immutable
  BEFORE UPDATE OR DELETE ON commerce_quote_receivable_links
  FOR EACH ROW
  EXECUTE FUNCTION enforce_commerce_quote_receivable_link_immutability();

-- ============================================================================
-- 4. Optional B2B Customer Profiles & Separate Language Preferences (§46, §110)
-- ============================================================================
CREATE TABLE IF NOT EXISTS customer_b2b_profiles (
  org_id uuid PRIMARY KEY REFERENCES organizations(id),
  business_name text CHECK (business_name IS NULL OR char_length(business_name) <= 160),
  brand_or_store_name text CHECK (brand_or_store_name IS NULL OR char_length(brand_or_store_name) <= 160),
  business_country text CHECK (business_country IS NULL OR char_length(business_country) <= 64),
  billing_details jsonb NOT NULL DEFAULT '{}'::jsonb,
  primary_business_contact jsonb NOT NULL DEFAULT '{}'::jsonb,
  logistics_aftersales_contact jsonb NOT NULL DEFAULT '{}'::jsonb,
  preferred_supplier_aliases jsonb NOT NULL DEFAULT '[]'::jsonb,
  ui_locale text NOT NULL DEFAULT 'en-US' CHECK (ui_locale IN ('en-US', 'zh-CN')),
  notification_locale text NOT NULL DEFAULT 'en-US' CHECK (notification_locale IN ('en-US', 'zh-CN')),
  default_report_locale text NOT NULL DEFAULT 'en-US' CHECK (default_report_locale IN ('en-US', 'zh-CN')),
  default_report_locale_set text[] NOT NULL DEFAULT ARRAY['en-US']::text[]
    CHECK (
      cardinality(default_report_locale_set) >= 1
      AND default_report_locale_set <@ ARRAY['en-US', 'zh-CN']::text[]
      AND default_report_locale = ANY(default_report_locale_set)
    ),
  timezone text CHECK (timezone IS NULL OR char_length(timezone) <= 64),
  service_restriction_status text NOT NULL DEFAULT 'active'
    CHECK (service_restriction_status IN ('active', 'restricted', 'closed')),
  service_restriction_reason text CHECK (service_restriction_reason IS NULL OR char_length(service_restriction_reason) <= 500),
  profile_version int NOT NULL DEFAULT 1 CHECK (profile_version >= 1),
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ============================================================================
-- 5. Protected Customer Receiving Code History (§110)
--    - Global unique receiving_code: retired codes can NEVER be reassigned
--    - Preserves historical & in-transit parcel attribution on rotation
--    - Receiving code is a physical fulfillment identifier, NOT an auth credential
-- ============================================================================
CREATE TABLE IF NOT EXISTS customer_receiving_code_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  user_id uuid NOT NULL REFERENCES users(id),
  receiving_code text NOT NULL UNIQUE CHECK (char_length(receiving_code) BETWEEN 4 AND 64),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired_in_transit', 'revoked')),
  warehouse_address_version_ref uuid REFERENCES address_snapshots(id),
  in_transit_grace_until timestamptz,
  rotation_reason text CHECK (rotation_reason IS NULL OR char_length(rotation_reason) <= 500),
  approved_by uuid REFERENCES users(id),
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_customer_receiving_code_one_active_per_org
  ON customer_receiving_code_history (org_id)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_customer_receiving_code_history_org
  ON customer_receiving_code_history (org_id, created_at DESC);

-- Backfill existing receiving codes into protected history (idempotent)
INSERT INTO customer_receiving_code_history (org_id, user_id, receiving_code, status, created_at)
SELECT crp.org_id, crp.user_id, crp.receiving_code, 'active', crp.created_at
FROM customer_receiving_profiles crp
ON CONFLICT (receiving_code) DO NOTHING;

CREATE OR REPLACE FUNCTION protect_customer_receiving_code_history()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'customer_receiving_code_history records cannot be deleted; retired codes must remain reserved';
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.receiving_code IS DISTINCT FROM OLD.receiving_code THEN
    RAISE EXCEPTION 'Receiving code ownership (org_id, user_id, receiving_code) is immutable and cannot be reassigned';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_customer_receiving_code_history_protect ON customer_receiving_code_history;
CREATE TRIGGER trg_customer_receiving_code_history_protect
  BEFORE UPDATE OR DELETE ON customer_receiving_code_history
  FOR EACH ROW
  EXECUTE FUNCTION protect_customer_receiving_code_history();

-- ============================================================================
-- 6. Immutable Customer Profile Audit Snapshots (Historical Isolation)
-- ============================================================================
CREATE TABLE IF NOT EXISTS customer_profile_audit_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  snapshot_kind text NOT NULL CHECK (snapshot_kind IN ('b2b_profile_update', 'receiving_code_rotation', 'service_restriction_change')),
  profile_version int NOT NULL CHECK (profile_version >= 1),
  snapshot_payload jsonb NOT NULL,
  actor_user_id uuid REFERENCES users(id),
  reason text CHECK (reason IS NULL OR char_length(reason) <= 500),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_customer_profile_audit_snapshots_org
  ON customer_profile_audit_snapshots (org_id, created_at DESC);

CREATE OR REPLACE FUNCTION prevent_customer_profile_audit_snapshot_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'customer_profile_audit_snapshots is append-only and immutable';
END;
$$;

DROP TRIGGER IF EXISTS trg_customer_profile_audit_snapshots_immutable ON customer_profile_audit_snapshots;
CREATE TRIGGER trg_customer_profile_audit_snapshots_immutable
  BEFORE UPDATE OR DELETE ON customer_profile_audit_snapshots
  FOR EACH ROW
  EXECUTE FUNCTION prevent_customer_profile_audit_snapshot_mutation();

COMMIT;
