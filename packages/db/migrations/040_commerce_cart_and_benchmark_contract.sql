-- PKG-6 Wave 32 (TASK-205 · E426–E430):
-- Customer 3-Step Catalog Cart, Product History Reuse, Acknowledgements & 228A Golden Benchmark Contract
-- Strictly additive migration preserving 001–039.

BEGIN;

-- ============================================================================
-- 1. Extend reference_samples for TASK-228A GoldenBenchmarkContract
--    Nullable/defaulted columns preserve compatibility with legacy fixture inserts.
-- ============================================================================
ALTER TABLE reference_samples
  ADD COLUMN IF NOT EXISTS benchmark_state text
    CHECK (
      benchmark_state IS NULL
      OR benchmark_state IN (
        'candidate',
        'qa_approved',
        'sealed',
        'contract_pending_payment',
        'active',
        'frozen',
        'expired',
        'retired',
        'retrieved'
      )
    ),
  ADD COLUMN IF NOT EXISTS category_slug text,
  ADD COLUMN IF NOT EXISTS qa_approved_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS custody_contract_id uuid,
  ADD COLUMN IF NOT EXISTS custody_receivable_settled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS frozen_reason text
    CHECK (frozen_reason IS NULL OR char_length(frozen_reason) <= 500),
  ADD COLUMN IF NOT EXISTS archived_measurement_spec_hash text;

-- ============================================================================
-- 2. Extend commerce_carts with formal Step-3 acknowledgements (T03)
-- ============================================================================
ALTER TABLE commerce_carts
  ADD COLUMN IF NOT EXISTS acknowledgements jsonb NOT NULL DEFAULT '{}'::jsonb;

-- ============================================================================
-- 3. Extend commerce_service_groups for presets, destructive auth, benchmark version & manual quotes
-- ============================================================================
ALTER TABLE commerce_service_groups
  ADD COLUMN IF NOT EXISTS preset text NOT NULL DEFAULT 'custom'
    CHECK (preset IN ('basic', 'standard', 'custom')),
  ADD COLUMN IF NOT EXISTS customer_authorized_destructive boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS archive_new_golden_samples int NOT NULL DEFAULT 0
    CHECK (archive_new_golden_samples >= 0),
  ADD COLUMN IF NOT EXISTS locked_benchmark_version int,
  ADD COLUMN IF NOT EXISTS manual_quote_required boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS manual_quote_reasons jsonb NOT NULL DEFAULT '[]'::jsonb;

-- ============================================================================
-- 4. Extend customer_product_history with authorized media, report link, benchmark & anti-merge unique index
-- ============================================================================
ALTER TABLE customer_product_history
  ADD COLUMN IF NOT EXISTS authorized_photo_media_id uuid REFERENCES media_assets(id),
  ADD COLUMN IF NOT EXISTS source_report_version_id uuid,
  ADD COLUMN IF NOT EXISTS reference_sample_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_cph_reference_sample_org'
  ) THEN
    ALTER TABLE customer_product_history
      ADD CONSTRAINT fk_cph_reference_sample_org
      FOREIGN KEY (reference_sample_id, org_id) REFERENCES reference_samples(id, org_id);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_cph_org_source_item_unique
  ON customer_product_history (org_id, source_order_id, source_warehouse_item_id)
  WHERE source_order_id IS NOT NULL AND source_warehouse_item_id IS NOT NULL;

COMMIT;
