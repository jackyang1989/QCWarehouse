-- PKG-6 Wave 34 (TASK-206A · E341-E343): OCR Provider Governance, Usage/Cost Ledger, Storage Object Linkage & Failure Diagnostics

-- 1. Extend ocr_jobs additively for purpose scoping, TASK-186 storage_objects source, cost & sanitized diagnostics, and admin cancellation
ALTER TABLE ocr_jobs
  ADD COLUMN IF NOT EXISTS purpose text NOT NULL DEFAULT 'purchase_evidence'
    CHECK (purpose IN ('purchase_evidence', 'size_chart', 'general_text')),
  ADD COLUMN IF NOT EXISTS storage_object_id uuid REFERENCES storage_objects(id),
  ADD COLUMN IF NOT EXISTS requested_provider_key text,
  ADD COLUMN IF NOT EXISTS cost_estimate_usd numeric(10, 6) NOT NULL DEFAULT 0 CHECK (cost_estimate_usd >= 0),
  ADD COLUMN IF NOT EXISTS diagnostics jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS cancelled_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;

CREATE INDEX IF NOT EXISTS ocr_jobs_storage_object_idx
  ON ocr_jobs(storage_object_id, created_at DESC)
  WHERE storage_object_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS ocr_jobs_state_created_idx
  ON ocr_jobs(state, created_at DESC);

CREATE INDEX IF NOT EXISTS ocr_jobs_provider_created_idx
  ON ocr_jobs(provider_key, created_at DESC);

-- 2. Append-only immutable usage / rate-limit / budget ledger per OCR provider call
CREATE TABLE IF NOT EXISTS ocr_provider_usage_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_key text NOT NULL REFERENCES integration_providers(provider_key),
  environment text NOT NULL CHECK (environment IN ('sandbox', 'live')),
  job_id uuid,
  org_id uuid REFERENCES organizations(id),
  purpose text NOT NULL DEFAULT 'purchase_evidence'
    CHECK (purpose IN ('purchase_evidence', 'size_chart', 'general_text', 'admin_test')),
  usage_day date NOT NULL DEFAULT (now() AT TIME ZONE 'UTC')::date,
  usage_month text NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'),
  billable_units int NOT NULL DEFAULT 1 CHECK (billable_units >= 0),
  cost_estimate_usd numeric(10, 6) NOT NULL DEFAULT 0 CHECK (cost_estimate_usd >= 0),
  status text NOT NULL CHECK (
    status IN ('succeeded', 'needs_review', 'failed', 'blocked_budget', 'blocked_rate_limit', 'fallback_triggered')
  ),
  error_code text,
  latency_ms int,
  is_test boolean NOT NULL DEFAULT false,
  actor_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ocr_usage_ledger_day_idx
  ON ocr_provider_usage_ledger(provider_key, usage_day, status);

CREATE INDEX IF NOT EXISTS ocr_usage_ledger_month_idx
  ON ocr_provider_usage_ledger(provider_key, usage_month, status);

CREATE INDEX IF NOT EXISTS ocr_usage_ledger_org_idx
  ON ocr_provider_usage_ledger(org_id, created_at DESC);

CREATE OR REPLACE FUNCTION prevent_ocr_usage_ledger_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ocr_provider_usage_ledger is append-only and immutable'
    USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_ocr_provider_usage_ledger_immutable ON ocr_provider_usage_ledger;
CREATE TRIGGER trg_ocr_provider_usage_ledger_immutable
  BEFORE UPDATE OR DELETE ON ocr_provider_usage_ledger
  FOR EACH ROW
  EXECUTE FUNCTION prevent_ocr_usage_ledger_mutation();

-- 3. Non-destructively backfill §54 governance defaults onto existing OCR provider rows (preserving existing customized keys)
UPDATE integration_providers
SET config = jsonb_build_object(
  'max_retries', 1,
  'max_concurrency', 4,
  'daily_call_limit', 500,
  'monthly_call_limit', 10000,
  'monthly_budget_usd', 0,
  'cost_per_1k_pages_usd', 0,
  'supported_purposes', jsonb_build_array('purchase_evidence', 'size_chart', 'general_text'),
  'self_hosted_cost_note', 'Open-source ONNX model has zero external API fee; server CPU/RAM compute cost is tracked separately in infrastructure ops.'
) || coalesce(config, '{}'::jsonb)
WHERE provider_key = 'paddle_ocr';

UPDATE integration_providers
SET config = jsonb_build_object(
  'model', 'DOCUMENT_TEXT_DETECTION',
  'languages', jsonb_build_array('zh', 'en'),
  'max_pages', 10,
  'max_file_mb', 15,
  'max_retries', 2,
  'max_concurrency', 4,
  'daily_quota_per_org', 50,
  'concurrent_jobs_per_org', 3,
  'retention_days', 90,
  'daily_call_limit', 300,
  'monthly_call_limit', 5000,
  'monthly_budget_usd', 25,
  'region', 'global',
  'supported_purposes', jsonb_build_array('purchase_evidence', 'size_chart', 'general_text')
) || coalesce(config, '{}'::jsonb)
WHERE provider_key = 'google_vision_ocr';

UPDATE integration_providers
SET config = jsonb_build_object(
  'model', 'document_ocr',
  'languages', jsonb_build_array('zh', 'en'),
  'max_pages', 15,
  'max_file_mb', 20,
  'max_retries', 2,
  'max_concurrency', 2,
  'daily_quota_per_org', 30,
  'concurrent_jobs_per_org', 2,
  'retention_days', 90,
  'daily_call_limit', 200,
  'monthly_call_limit', 3000,
  'monthly_budget_usd', 30,
  'supported_purposes', jsonb_build_array('purchase_evidence', 'size_chart', 'general_text')
) || coalesce(config, '{}'::jsonb)
WHERE provider_key = 'google_docai';
