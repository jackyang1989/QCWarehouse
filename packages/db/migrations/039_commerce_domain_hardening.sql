-- TASK-204 Hardening (Wave 31 Audit Remediation): Cross-Tenant Composite FKs, Line Math Check & Full Link Immutability
-- Strictly additive migration preserving 001-038.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'reference_samples'::regclass
      AND contype = 'u'
      AND conkey = (
        SELECT array_agg(attnum ORDER BY u.pos)
        FROM unnest(ARRAY['id','org_id']) WITH ORDINALITY u(col, pos)
        JOIN pg_attribute a ON a.attrelid = 'reference_samples'::regclass AND a.attname = u.col
      )
  ) THEN
    ALTER TABLE reference_samples ADD CONSTRAINT uq_reference_samples_id_org UNIQUE (id, org_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'charge_items'::regclass
      AND contype = 'u'
      AND conkey = (
        SELECT array_agg(attnum ORDER BY u.pos)
        FROM unnest(ARRAY['id','org_id']) WITH ORDINALITY u(col, pos)
        JOIN pg_attribute a ON a.attrelid = 'charge_items'::regclass AND a.attname = u.col
      )
  ) THEN
    ALTER TABLE charge_items ADD CONSTRAINT uq_charge_items_id_org UNIQUE (id, org_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'pricing_quotes'::regclass
      AND contype = 'u'
      AND conkey = (
        SELECT array_agg(attnum ORDER BY u.pos)
        FROM unnest(ARRAY['id','org_id']) WITH ORDINALITY u(col, pos)
        JOIN pg_attribute a ON a.attrelid = 'pricing_quotes'::regclass AND a.attname = u.col
      )
  ) THEN
    ALTER TABLE pricing_quotes ADD CONSTRAINT uq_pricing_quotes_id_org UNIQUE (id, org_id);
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_history_warehouse_item_org') THEN
    ALTER TABLE customer_product_history
      ADD CONSTRAINT fk_history_warehouse_item_org
      FOREIGN KEY (source_warehouse_item_id, org_id) REFERENCES warehouse_items(id, org_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_csg_reference_sample_org') THEN
    ALTER TABLE commerce_service_groups
      ADD CONSTRAINT fk_csg_reference_sample_org
      FOREIGN KEY (reference_sample_id, org_id) REFERENCES reference_samples(id, org_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_csg_pricing_quote_org') THEN
    ALTER TABLE commerce_service_groups
      ADD CONSTRAINT fk_csg_pricing_quote_org
      FOREIGN KEY (pricing_quote_id, org_id) REFERENCES pricing_quotes(id, org_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_cqrl_pricing_quote_org') THEN
    ALTER TABLE commerce_quote_receivable_links
      ADD CONSTRAINT fk_cqrl_pricing_quote_org
      FOREIGN KEY (pricing_quote_id, org_id) REFERENCES pricing_quotes(id, org_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_cqrl_charge_item_org') THEN
    ALTER TABLE commerce_quote_receivable_links
      ADD CONSTRAINT fk_cqrl_charge_item_org
      FOREIGN KEY (charge_item_id, org_id) REFERENCES charge_items(id, org_id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_commerce_module_coverage_math') THEN
    ALTER TABLE commerce_group_module_coverages
      ADD CONSTRAINT chk_commerce_module_coverage_math
      CHECK (subtotal_cents = coverage_qty * unit_cents);
  END IF;
END $$;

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
     OR NEW.service_group_id IS DISTINCT FROM OLD.service_group_id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.merchant_instance_id IS DISTINCT FROM OLD.merchant_instance_id
     OR NEW.report_locale_set IS DISTINCT FROM OLD.report_locale_set
     OR NEW.primary_report_locale IS DISTINCT FROM OLD.primary_report_locale
     OR NEW.amount_cents IS DISTINCT FROM OLD.amount_cents
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.frozen_snapshot IS DISTINCT FROM OLD.frozen_snapshot
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (OLD.pricing_quote_id IS NOT NULL AND NEW.pricing_quote_id IS DISTINCT FROM OLD.pricing_quote_id)
     OR (OLD.charge_item_id IS NOT NULL AND NEW.charge_item_id IS DISTINCT FROM OLD.charge_item_id)
     OR (OLD.order_id IS NOT NULL AND NEW.order_id IS DISTINCT FROM OLD.order_id) THEN
    RAISE EXCEPTION 'Frozen commercial snapshot fields on commerce_quote_receivable_links cannot be modified';
  END IF;
  RETURN NEW;
END;
$$;
