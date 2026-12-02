-- 055: Customer Address Book, Immutable Address Snapshots Link & Usage Ledger (TASK-222 / PKG-9 Wave 47)

CREATE TABLE IF NOT EXISTS customer_address_book (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  owner_user_id uuid NOT NULL REFERENCES users(id),
  address_type text NOT NULL CHECK (address_type IN ('freight_forwarder', 'supplier_return', 'other_domestic', 'international_billing')),
  nickname text NOT NULL,
  is_default_forwarder boolean NOT NULL DEFAULT false,
  CONSTRAINT chk_customer_address_book_default_forwarder CHECK (NOT is_default_forwarder OR address_type = 'freight_forwarder'),
  recipient_name text NOT NULL,
  contact_phone_raw text NOT NULL,
  contact_phone_normalized text,
  region_dataset_version_id uuid REFERENCES region_dataset_versions(id),
  province_region_id uuid REFERENCES regions(id),
  prefecture_region_id uuid REFERENCES regions(id),
  county_region_id uuid REFERENCES regions(id),
  township_region_id uuid REFERENCES regions(id),
  region_path_codes text[] NOT NULL DEFAULT ARRAY[]::text[],
  region_path_names_zh text[] NOT NULL DEFAULT ARRAY[]::text[],
  detail_address text NOT NULL,
  postal_code text,
  delivery_note text,
  raw_input_text text,
  market_scope text NOT NULL DEFAULT 'cn_mainland' CHECK (market_scope IN ('cn_mainland', 'hk_mo_tw', 'international')),
  parse_status text NOT NULL DEFAULT 'structured' CHECK (parse_status IN ('structured', 'parsed_confirmed', 'manual_unstandardized', 'needs_confirmation')),
  domestic_deliverable boolean NOT NULL DEFAULT true,
  latest_snapshot_id uuid NOT NULL REFERENCES address_snapshots(id),
  usage_count int NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
  last_used_at timestamptz,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  archived_at timestamptz,
  revision int NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_by uuid NOT NULL REFERENCES users(id),
  updated_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS one_default_forwarder_per_org
  ON customer_address_book (org_id)
  WHERE is_default_forwarder = true AND status = 'active';

CREATE INDEX IF NOT EXISTS customer_address_book_org_idx
  ON customer_address_book (org_id, status, address_type, updated_at DESC);

CREATE INDEX IF NOT EXISTS customer_address_book_latest_snap_idx
  ON customer_address_book (latest_snapshot_id);

CREATE TABLE IF NOT EXISTS customer_address_usage_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  address_book_id uuid REFERENCES customer_address_book(id),
  address_snapshot_id uuid NOT NULL REFERENCES address_snapshots(id),
  entity_type text NOT NULL CHECK (entity_type IN ('disposition', 'dispatch_batch', 'shipping_quote', 'shipment', 'staff_copy')),
  entity_id text NOT NULL,
  actor_id uuid NOT NULL REFERENCES users(id),
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS customer_address_usage_log_org_idx
  ON customer_address_usage_log (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS customer_address_usage_log_snap_idx
  ON customer_address_usage_log (address_snapshot_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_customer_address_usage_log_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'customer_address_usage_log rows are append-only and cannot be mutated or deleted'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_customer_address_usage_log_immutable ON customer_address_usage_log;
CREATE TRIGGER trg_customer_address_usage_log_immutable
  BEFORE UPDATE OR DELETE ON customer_address_usage_log
  FOR EACH ROW EXECUTE FUNCTION guard_customer_address_usage_log_immutable();

ALTER TABLE disposition_requests
  ADD COLUMN IF NOT EXISTS address_book_id uuid REFERENCES customer_address_book(id),
  ADD COLUMN IF NOT EXISTS address_snapshot_id uuid REFERENCES address_snapshots(id);

ALTER TABLE dispatch_batches
  ADD COLUMN IF NOT EXISTS address_snapshot_id uuid REFERENCES address_snapshots(id);

CREATE INDEX IF NOT EXISTS disposition_requests_addr_snap_idx
  ON disposition_requests (address_snapshot_id)
  WHERE address_snapshot_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS dispatch_batches_addr_snap_idx
  ON dispatch_batches (address_snapshot_id)
  WHERE address_snapshot_id IS NOT NULL;
