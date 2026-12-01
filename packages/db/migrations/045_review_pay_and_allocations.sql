-- PKG-6 Wave 37 (TASK-207 · E442–E444):
-- Review & Pay, Commercial Snapshot Freeze, Cent-Exact Payment Allocations & Original-Merchant Settlement

BEGIN;

-- 1. Link commerce_carts safely to converted order & active charge item
ALTER TABLE commerce_carts
  ADD COLUMN IF NOT EXISTS converted_order_id uuid,
  ADD COLUMN IF NOT EXISTS active_charge_item_id uuid REFERENCES charge_items(id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'commerce_carts_converted_order_org_fkey'
      AND conrelid = 'commerce_carts'::regclass
  ) THEN
    ALTER TABLE commerce_carts
      ADD CONSTRAINT commerce_carts_converted_order_org_fkey
      FOREIGN KEY (converted_order_id, org_id) REFERENCES orders(id, org_id);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_commerce_carts_converted_order_uniq
  ON commerce_carts (converted_order_id)
  WHERE converted_order_id IS NOT NULL;

-- 2. Bind orders to originating commerce_cart, legal_entity, merchant_instance & frozen commercial_snapshot
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS commerce_cart_id uuid REFERENCES commerce_carts(id),
  ADD COLUMN IF NOT EXISTS legal_entity_id uuid REFERENCES legal_entities(id),
  ADD COLUMN IF NOT EXISTS merchant_instance_id uuid REFERENCES merchant_instances(id),
  ADD COLUMN IF NOT EXISTS commercial_snapshot jsonb;

CREATE INDEX IF NOT EXISTS idx_orders_commerce_cart
  ON orders (commerce_cart_id)
  WHERE commerce_cart_id IS NOT NULL;

-- 3. Bind charge_items to frozen legal_entity_id & merchant_instance_id at quote creation
ALTER TABLE charge_items
  ADD COLUMN IF NOT EXISTS legal_entity_id uuid REFERENCES legal_entities(id),
  ADD COLUMN IF NOT EXISTS merchant_instance_id uuid REFERENCES merchant_instances(id);

-- 4. Immutable cent-exact payment_allocations table (service_group / order_fixed_fee / minimum_topup / charge_item)
CREATE TABLE IF NOT EXISTS payment_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  payment_id uuid NOT NULL REFERENCES payments(id),
  charge_item_id uuid NOT NULL REFERENCES charge_items(id),
  order_id uuid REFERENCES orders(id),
  commerce_cart_id uuid REFERENCES commerce_carts(id),
  service_group_id uuid,
  merchant_instance_id uuid REFERENCES merchant_instances(id),
  legal_entity_id uuid REFERENCES legal_entities(id),
  allocation_key text NOT NULL,
  allocation_kind text NOT NULL CHECK (allocation_kind IN ('service_group', 'order_fixed_fee', 'minimum_topup', 'charge_item')),
  allocated_cents int NOT NULL CHECK (allocated_cents >= 0),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (payment_id, allocation_key),
  FOREIGN KEY (service_group_id, org_id) REFERENCES commerce_service_groups(id, org_id)
);

CREATE INDEX IF NOT EXISTS idx_payment_allocations_org_order
  ON payment_allocations (org_id, order_id);

CREATE INDEX IF NOT EXISTS idx_payment_allocations_payment
  ON payment_allocations (payment_id);

CREATE INDEX IF NOT EXISTS idx_payment_allocations_merchant_created
  ON payment_allocations (merchant_instance_id, created_at DESC);

CREATE OR REPLACE FUNCTION enforce_payment_allocations_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'payment_allocations is append-only and immutable'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_payment_allocations_immutable ON payment_allocations;
CREATE TRIGGER trg_payment_allocations_immutable
  BEFORE UPDATE OR DELETE ON payment_allocations
  FOR EACH ROW
  EXECUTE FUNCTION enforce_payment_allocations_immutability();

-- 5. Lock post-payment commercial identity & snapshot on orders once paid_at is set
CREATE OR REPLACE FUNCTION enforce_orders_commercial_snapshot_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.paid_at IS NOT NULL AND (
    NEW.commerce_cart_id IS DISTINCT FROM OLD.commerce_cart_id
    OR NEW.merchant_instance_id IS DISTINCT FROM OLD.merchant_instance_id
    OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
    OR NEW.commercial_snapshot IS DISTINCT FROM OLD.commercial_snapshot
  ) THEN
    RAISE EXCEPTION 'Post-payment commercial identity and snapshot on orders are immutable'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_orders_commercial_snapshot_immutable ON orders;
CREATE TRIGGER trg_orders_commercial_snapshot_immutable
  BEFORE UPDATE ON orders
  FOR EACH ROW
  EXECUTE FUNCTION enforce_orders_commercial_snapshot_immutability();

COMMIT;
