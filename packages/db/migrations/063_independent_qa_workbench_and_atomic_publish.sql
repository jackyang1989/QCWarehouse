-- 063: Independent QA workbench, targeted returns, drift invalidation & atomic multi-locale report publish
-- (TASK-219 / PKG-8 Wave 55 · E508–E513 · §22, §46.6–§46.8, §48.1–§48.5, §64.1–§64.2, RP-01, RP-03)
--
-- Strictly additive: historical migrations 001–062 and legacy reports/report_versions remain untouched.

CREATE TABLE IF NOT EXISTS report_qa_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  business_report_id uuid NOT NULL,
  fact_version_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  render_artifact_id uuid REFERENCES report_render_artifacts(id),
  locale text NOT NULL CHECK (locale IN ('en-US', 'zh-CN')),
  artifact_kind text NOT NULL CHECK (artifact_kind IN ('pdf', 'online_document')),
  fact_hash text NOT NULL CHECK (fact_hash ~ '^[a-f0-9]{64}$'),
  candidate_sha256 text NOT NULL CHECK (candidate_sha256 ~ '^[a-f0-9]{64}$'),
  source_document_hash text CHECK (source_document_hash IS NULL OR source_document_hash ~ '^[a-f0-9]{64}$'),
  translation_snapshot_hash text NOT NULL CHECK (translation_snapshot_hash ~ '^[a-f0-9]{64}$'),
  template_version_id uuid REFERENCES report_template_versions(id),
  decision text NOT NULL CHECK (decision IN ('approve', 'return')),
  checklist jsonb NOT NULL DEFAULT '{}'::jsonb,
  verified_item_keys text[] NOT NULL DEFAULT '{}'::text[],
  notes text CHECK (notes IS NULL OR char_length(notes) <= 2000),
  reviewer_id uuid NOT NULL REFERENCES users(id),
  requested_by_snapshot uuid NOT NULL REFERENCES users(id),
  invalidated_at timestamptz,
  invalidation_reason text CHECK (invalidation_reason IS NULL OR char_length(invalidation_reason) <= 400),
  invalidated_by_fact_version_id uuid REFERENCES report_fact_versions(id),
  invalidated_by_variant_id uuid REFERENCES report_language_variants(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (variant_id, org_id) REFERENCES report_language_variants(id, org_id),
  FOREIGN KEY (fact_version_id, business_report_id, org_id) REFERENCES report_fact_versions(id, business_report_id, org_id),
  CHECK (reviewer_id <> requested_by_snapshot),
  CHECK ((invalidated_at IS NULL) = (invalidation_reason IS NULL))
);

CREATE INDEX IF NOT EXISTS idx_report_qa_reviews_variant
  ON report_qa_reviews (variant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_report_qa_reviews_report_locale
  ON report_qa_reviews (business_report_id, fact_version_id, locale, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_report_qa_reviews_active_approve
  ON report_qa_reviews (variant_id)
  WHERE decision = 'approve' AND invalidated_at IS NULL;

CREATE OR REPLACE FUNCTION guard_report_qa_reviews_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'report_qa_reviews rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.invalidated_at IS NOT NULL THEN
    RAISE EXCEPTION 'invalidated report_qa_reviews rows are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.business_report_id IS DISTINCT FROM OLD.business_report_id
     OR NEW.fact_version_id IS DISTINCT FROM OLD.fact_version_id
     OR NEW.variant_id IS DISTINCT FROM OLD.variant_id
     OR NEW.render_artifact_id IS DISTINCT FROM OLD.render_artifact_id
     OR NEW.locale IS DISTINCT FROM OLD.locale
     OR NEW.artifact_kind IS DISTINCT FROM OLD.artifact_kind
     OR NEW.fact_hash IS DISTINCT FROM OLD.fact_hash
     OR NEW.candidate_sha256 IS DISTINCT FROM OLD.candidate_sha256
     OR NEW.source_document_hash IS DISTINCT FROM OLD.source_document_hash
     OR NEW.translation_snapshot_hash IS DISTINCT FROM OLD.translation_snapshot_hash
     OR NEW.template_version_id IS DISTINCT FROM OLD.template_version_id
     OR NEW.decision IS DISTINCT FROM OLD.decision
     OR NEW.checklist IS DISTINCT FROM OLD.checklist
     OR NEW.verified_item_keys IS DISTINCT FROM OLD.verified_item_keys
     OR NEW.notes IS DISTINCT FROM OLD.notes
     OR NEW.reviewer_id IS DISTINCT FROM OLD.reviewer_id
     OR NEW.requested_by_snapshot IS DISTINCT FROM OLD.requested_by_snapshot
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'report_qa_reviews core snapshot columns are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.invalidated_at IS NULL THEN
    RAISE EXCEPTION 'report_qa_reviews may only transition cleanly to invalidated'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_report_qa_reviews_immutable ON report_qa_reviews;
CREATE TRIGGER trg_report_qa_reviews_immutable
  BEFORE UPDATE OR DELETE ON report_qa_reviews
  FOR EACH ROW EXECUTE FUNCTION guard_report_qa_reviews_immutable();

CREATE TABLE IF NOT EXISTS report_qa_return_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  business_report_id uuid NOT NULL,
  fact_version_id uuid NOT NULL,
  variant_id uuid,
  qa_review_id uuid REFERENCES report_qa_reviews(id),
  locale text CHECK (locale IS NULL OR locale IN ('en-US', 'zh-CN')),
  target_type text NOT NULL CHECK (target_type IN (
    'checkpoint_result',
    'measurement_point',
    'defect_record',
    'photo_evidence',
    'photo_edit_version',
    'translation_item',
    'customer_requirement'
  )),
  target_ref text NOT NULL CHECK (char_length(trim(target_ref)) BETWEEN 1 AND 240),
  task_id uuid REFERENCES inspection_tasks(id),
  item_code text,
  issue_category text NOT NULL CHECK (issue_category IN (
    'SIZE_OUT_OF_TOLERANCE',
    'DEFECTS',
    'INCOMPLETE',
    'MISSING_PHOTO',
    'BLURRY_PHOTO',
    'TRANSLATION_ISSUE',
    'DATA_PHOTO_MISMATCH',
    'CUSTOMER_INSTRUCTION_UNMET',
    'RETEST_PENDING'
  )),
  owner_role text NOT NULL CHECK (owner_role IN ('inspector', 'translator', 'photo_editor', 'warehouse_admin')),
  assigned_to uuid REFERENCES users(id),
  reason text NOT NULL CHECK (char_length(trim(reason)) BETWEEN 3 AND 1200),
  required_action text CHECK (required_action IS NULL OR char_length(required_action) <= 1200),
  before_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  after_snapshot jsonb,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'verified_by_qa')),
  created_by uuid NOT NULL REFERENCES users(id),
  resolved_by uuid REFERENCES users(id),
  resolved_at timestamptz,
  resolution_note text CHECK (resolution_note IS NULL OR char_length(resolution_note) <= 1200),
  verified_by uuid REFERENCES users(id),
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (fact_version_id, business_report_id, org_id) REFERENCES report_fact_versions(id, business_report_id, org_id),
  FOREIGN KEY (variant_id, org_id) REFERENCES report_language_variants(id, org_id),
  CHECK (status <> 'resolved' OR (resolved_by IS NOT NULL AND resolved_at IS NOT NULL)),
  CHECK (status <> 'verified_by_qa' OR (verified_by IS NOT NULL AND verified_at IS NOT NULL AND resolved_by IS NOT NULL)),
  CHECK (verified_by IS NULL OR verified_by <> resolved_by)
);

CREATE INDEX IF NOT EXISTS idx_report_qa_return_items_scope
  ON report_qa_return_items (business_report_id, fact_version_id, status);

CREATE INDEX IF NOT EXISTS idx_report_qa_return_items_variant
  ON report_qa_return_items (variant_id, status)
  WHERE variant_id IS NOT NULL;

CREATE OR REPLACE FUNCTION guard_report_qa_return_items_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'report_qa_return_items rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'verified_by_qa' THEN
    RAISE EXCEPTION 'verified report_qa_return_items rows are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.business_report_id IS DISTINCT FROM OLD.business_report_id
     OR NEW.fact_version_id IS DISTINCT FROM OLD.fact_version_id
     OR NEW.variant_id IS DISTINCT FROM OLD.variant_id
     OR NEW.qa_review_id IS DISTINCT FROM OLD.qa_review_id
     OR NEW.locale IS DISTINCT FROM OLD.locale
     OR NEW.target_type IS DISTINCT FROM OLD.target_type
     OR NEW.target_ref IS DISTINCT FROM OLD.target_ref
     OR NEW.task_id IS DISTINCT FROM OLD.task_id
     OR NEW.item_code IS DISTINCT FROM OLD.item_code
     OR NEW.issue_category IS DISTINCT FROM OLD.issue_category
     OR NEW.owner_role IS DISTINCT FROM OLD.owner_role
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.before_snapshot IS DISTINCT FROM OLD.before_snapshot
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'report_qa_return_items identity and before_snapshot columns are immutable'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_report_qa_return_items_guard ON report_qa_return_items;
CREATE TRIGGER trg_report_qa_return_items_guard
  BEFORE UPDATE OR DELETE ON report_qa_return_items
  FOR EACH ROW EXECUTE FUNCTION guard_report_qa_return_items_guard();

CREATE TABLE IF NOT EXISTS report_publish_releases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  business_report_id uuid NOT NULL,
  fact_version_id uuid NOT NULL,
  order_id uuid NOT NULL,
  release_code text NOT NULL UNIQUE CHECK (release_code ~ '^REL-[A-Z0-9-]{4,60}$'),
  release_kind text NOT NULL CHECK (release_kind IN ('initial_delivery', 'supplemental_locale', 'amendment')),
  delivered_locales text[] NOT NULL
    CHECK (cardinality(delivered_locales) BETWEEN 1 AND 2
       AND delivered_locales <@ ARRAY['en-US', 'zh-CN']::text[]),
  delivered_locale_key text NOT NULL CHECK (char_length(delivered_locale_key) BETWEEN 2 AND 40),
  fact_hash text NOT NULL CHECK (fact_hash ~ '^[a-f0-9]{64}$'),
  bundle_sha256 text NOT NULL CHECK (bundle_sha256 ~ '^[a-f0-9]{64}$'),
  published_variants_manifest jsonb NOT NULL,
  storage_policy_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  free_storage_started_at timestamptz,
  free_storage_until timestamptz,
  free_storage_item_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  outbox_event_id bigint REFERENCES outbox_events(id),
  published_by uuid NOT NULL REFERENCES users(id),
  published_at timestamptz NOT NULL DEFAULT now(),
  notes text CHECK (notes IS NULL OR char_length(notes) <= 1200),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (fact_version_id, business_report_id, org_id) REFERENCES report_fact_versions(id, business_report_id, org_id),
  FOREIGN KEY (order_id, org_id) REFERENCES orders(id, org_id),
  UNIQUE (business_report_id, fact_version_id, release_kind, delivered_locale_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_report_publish_releases_initial
  ON report_publish_releases (business_report_id)
  WHERE release_kind = 'initial_delivery';

CREATE INDEX IF NOT EXISTS idx_report_publish_releases_order
  ON report_publish_releases (order_id, published_at DESC);

CREATE OR REPLACE FUNCTION guard_report_publish_releases_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'report_publish_releases rows are append-only and immutable'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_report_publish_releases_immutable ON report_publish_releases;
CREATE TRIGGER trg_report_publish_releases_immutable
  BEFORE UPDATE OR DELETE ON report_publish_releases
  FOR EACH ROW EXECUTE FUNCTION guard_report_publish_releases_immutable();

CREATE TABLE IF NOT EXISTS report_publish_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  business_report_id uuid NOT NULL,
  fact_version_id uuid NOT NULL,
  release_kind text NOT NULL CHECK (release_kind IN ('initial_delivery', 'supplemental_locale', 'amendment')),
  target_locales text[] NOT NULL
    CHECK (cardinality(target_locales) BETWEEN 1 AND 2
       AND target_locales <@ ARRAY['en-US', 'zh-CN']::text[]),
  status text NOT NULL CHECK (status IN ('succeeded', 'failed')),
  failure_stage text CHECK (failure_stage IS NULL OR failure_stage IN ('precheck', 'storage_verify', 'db_commit')),
  error_code text,
  error_message text CHECK (error_message IS NULL OR char_length(error_message) <= 1000),
  release_id uuid REFERENCES report_publish_releases(id),
  attempted_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (fact_version_id, business_report_id, org_id) REFERENCES report_fact_versions(id, business_report_id, org_id),
  CHECK (status <> 'failed' OR (failure_stage IS NOT NULL AND error_code IS NOT NULL)),
  CHECK (status <> 'succeeded' OR release_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_report_publish_attempts_report
  ON report_publish_attempts (business_report_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_report_publish_attempts_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'report_publish_attempts rows are append-only and immutable'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_report_publish_attempts_immutable ON report_publish_attempts;
CREATE TRIGGER trg_report_publish_attempts_immutable
  BEFORE UPDATE OR DELETE ON report_publish_attempts
  FOR EACH ROW EXECUTE FUNCTION guard_report_publish_attempts_immutable();
