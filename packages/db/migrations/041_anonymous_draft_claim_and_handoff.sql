-- PKG-6 Wave 33 (TASK-201B · E436–E438):
-- Identity Handoff, Anonymous Estimate Draft Claim / Merge / Replace / Keep-Separate,
-- Price-Change & Discontinued-Item Audit, and Locale Preservation.
-- Strictly additive migration preserving 001–040.

BEGIN;

-- ============================================================================
-- 1. Extend anonymous_estimate_drafts with claim cart & strategy pointers
-- ============================================================================
ALTER TABLE anonymous_estimate_drafts
  ADD COLUMN IF NOT EXISTS claimed_cart_id uuid,
  ADD COLUMN IF NOT EXISTS claim_strategy text
    CHECK (
      claim_strategy IS NULL
      OR claim_strategy IN ('claim_new', 'merge', 'replace', 'keep_separate')
    );

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_anon_drafts_claimed_cart_org'
  ) THEN
    ALTER TABLE anonymous_estimate_drafts
      ADD CONSTRAINT fk_anon_drafts_claimed_cart_org
      FOREIGN KEY (claimed_cart_id, claimed_org_id) REFERENCES commerce_carts(id, org_id);
  END IF;
END $$;

-- ============================================================================
-- 2. Immutable Anonymous Draft Claim Audit & Concurrency Guard Table
--    - Unique draft_id guarantees atomic one-time claim across concurrent tabs
--    - Trigger enforces append-only immutability on claimed audit snapshots
-- ============================================================================
CREATE TABLE IF NOT EXISTS anonymous_draft_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  draft_id uuid NOT NULL UNIQUE REFERENCES anonymous_estimate_drafts(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  user_id uuid NOT NULL REFERENCES users(id),
  strategy text NOT NULL CHECK (strategy IN ('claim_new', 'merge', 'replace', 'keep_separate')),
  target_cart_id uuid NOT NULL,
  previous_cart_id uuid,
  draft_revision int NOT NULL CHECK (draft_revision >= 1),
  saved_book_version_id uuid REFERENCES pricing_book_versions(id),
  saved_book_version int,
  saved_total_cents int CHECK (saved_total_cents IS NULL OR saved_total_cents >= 0),
  current_book_version_id uuid REFERENCES pricing_book_versions(id),
  current_book_version int,
  current_total_cents int CHECK (current_total_cents IS NULL OR current_total_cents >= 0),
  price_changed boolean NOT NULL DEFAULT false,
  price_change_acknowledged boolean NOT NULL DEFAULT false,
  had_unavailable_or_discontinued boolean NOT NULL DEFAULT false,
  discontinued_action text NOT NULL DEFAULT 'none'
    CHECK (discontinued_action IN ('none', 'remove_affected', 'manual_quote_handoff')),
  affected_lines_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb,
  preserved_locale text NOT NULL CHECK (preserved_locale IN ('en-US', 'zh-CN')),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (target_cart_id, org_id) REFERENCES commerce_carts(id, org_id),
  FOREIGN KEY (previous_cart_id, org_id) REFERENCES commerce_carts(id, org_id)
);

CREATE INDEX IF NOT EXISTS idx_anonymous_draft_claims_org
  ON anonymous_draft_claims (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_commerce_carts_org_source_draft
  ON commerce_carts (org_id, source_estimate_draft_id)
  WHERE source_estimate_draft_id IS NOT NULL;

CREATE OR REPLACE FUNCTION enforce_anonymous_draft_claim_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'anonymous_draft_claims is immutable and cannot be deleted';
  END IF;
  RAISE EXCEPTION 'anonymous_draft_claims is append-only and cannot be updated';
END;
$$;

DROP TRIGGER IF EXISTS trg_anonymous_draft_claims_immutable ON anonymous_draft_claims;
CREATE TRIGGER trg_anonymous_draft_claims_immutable
  BEFORE UPDATE OR DELETE ON anonymous_draft_claims
  FOR EACH ROW
  EXECUTE FUNCTION enforce_anonymous_draft_claim_immutability();

COMMIT;
