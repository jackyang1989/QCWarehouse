-- 061: Report business identity, frozen fact versions, per-locale language variants and idempotent render jobs
-- (TASK-217 / PKG-8 Wave 53 · E497–E501 · §22, §23, §44.2/§44.4, §45, §46.6, §48.2)
--
-- Strictly additive: the legacy reports / report_versions workflow is untouched.

-- Ensure composite (id, org_id) unique constraint on compiled_task_batches for tenant-safe foreign keys.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_compiled_task_batches_id_org'
      AND conrelid = 'compiled_task_batches'::regclass
  ) THEN
    ALTER TABLE compiled_task_batches
      ADD CONSTRAINT uq_compiled_task_batches_id_org UNIQUE (id, org_id);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS report_business_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  order_id uuid NOT NULL,
  order_line_id uuid NOT NULL,
  compiled_batch_id uuid,
  service_group_id uuid,
  report_kind text NOT NULL
    CHECK (report_kind IN ('product_inspection', 'sample_comparison', 'golden_sample_matching')),
  report_code text NOT NULL UNIQUE CHECK (report_code ~ '^RB-[A-Z0-9-]{4,60}$'),
  current_fact_version integer CHECK (current_fact_version IS NULL OR current_fact_version >= 1),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, org_id),
  FOREIGN KEY (order_id, org_id) REFERENCES orders(id, org_id),
  FOREIGN KEY (order_line_id, org_id) REFERENCES order_lines(id, org_id),
  FOREIGN KEY (compiled_batch_id, org_id) REFERENCES compiled_task_batches(id, org_id),
  FOREIGN KEY (service_group_id, org_id) REFERENCES commerce_service_groups(id, org_id)
);

-- One business report identity per order line + batch scope + report kind.
CREATE UNIQUE INDEX IF NOT EXISTS uq_report_business_scope
  ON report_business_reports (
    order_line_id,
    COALESCE(compiled_batch_id, '00000000-0000-0000-0000-000000000000'::uuid),
    report_kind
  );

CREATE INDEX IF NOT EXISTS idx_report_business_order
  ON report_business_reports (order_id, created_at);

CREATE OR REPLACE FUNCTION guard_report_business_identity()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'report_business_reports identities cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.order_id IS DISTINCT FROM OLD.order_id
     OR NEW.order_line_id IS DISTINCT FROM OLD.order_line_id
     OR NEW.compiled_batch_id IS DISTINCT FROM OLD.compiled_batch_id
     OR NEW.service_group_id IS DISTINCT FROM OLD.service_group_id
     OR NEW.report_kind IS DISTINCT FROM OLD.report_kind
     OR NEW.report_code IS DISTINCT FROM OLD.report_code
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'report_business_reports identity columns are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.current_fact_version IS NOT NULL
     AND (NEW.current_fact_version IS NULL OR NEW.current_fact_version < OLD.current_fact_version) THEN
    RAISE EXCEPTION 'report_business_reports.current_fact_version can only move forward'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_report_business_identity_guard ON report_business_reports;
CREATE TRIGGER trg_report_business_identity_guard
  BEFORE UPDATE OR DELETE ON report_business_reports
  FOR EACH ROW EXECUTE FUNCTION guard_report_business_identity();

CREATE TABLE IF NOT EXISTS report_fact_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_report_id uuid NOT NULL,
  org_id uuid NOT NULL REFERENCES organizations(id),
  fact_version integer NOT NULL CHECK (fact_version >= 1),
  schema_version text NOT NULL CHECK (char_length(schema_version) BETWEEN 1 AND 40),
  generator_version text NOT NULL CHECK (char_length(generator_version) BETWEEN 1 AND 60),
  template_semantic_version text NOT NULL CHECK (char_length(template_semantic_version) BETWEEN 1 AND 120),
  facts jsonb NOT NULL,
  fact_hash text NOT NULL CHECK (fact_hash ~ '^[a-f0-9]{64}$'),
  report_locale_set text[] NOT NULL
    CHECK (cardinality(report_locale_set) BETWEEN 1 AND 2
       AND report_locale_set <@ ARRAY['en-US', 'zh-CN']::text[]),
  primary_report_locale text NOT NULL CHECK (primary_report_locale IN ('en-US', 'zh-CN')),
  locale_set_source text NOT NULL
    CHECK (locale_set_source IN ('order_commercial_snapshot', 'quote_receivable_snapshot', 'platform_default')),
  status text NOT NULL DEFAULT 'frozen' CHECK (status IN ('frozen', 'superseded')),
  superseded_by uuid REFERENCES report_fact_versions(id),
  superseded_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (business_report_id, org_id) REFERENCES report_business_reports(id, org_id),
  UNIQUE (business_report_id, fact_version),
  UNIQUE (id, business_report_id, org_id),
  CHECK (primary_report_locale = ANY (report_locale_set)),
  CHECK ((status = 'superseded') = (superseded_at IS NOT NULL))
);

-- At most one frozen (current) fact version per business report.
CREATE UNIQUE INDEX IF NOT EXISTS uq_report_fact_versions_current
  ON report_fact_versions (business_report_id) WHERE status = 'frozen';

CREATE OR REPLACE FUNCTION guard_report_fact_versions_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'report_fact_versions rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.business_report_id IS DISTINCT FROM OLD.business_report_id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.fact_version IS DISTINCT FROM OLD.fact_version
     OR NEW.schema_version IS DISTINCT FROM OLD.schema_version
     OR NEW.generator_version IS DISTINCT FROM OLD.generator_version
     OR NEW.template_semantic_version IS DISTINCT FROM OLD.template_semantic_version
     OR NEW.facts IS DISTINCT FROM OLD.facts
     OR NEW.fact_hash IS DISTINCT FROM OLD.fact_hash
     OR NEW.report_locale_set IS DISTINCT FROM OLD.report_locale_set
     OR NEW.primary_report_locale IS DISTINCT FROM OLD.primary_report_locale
     OR NEW.locale_set_source IS DISTINCT FROM OLD.locale_set_source
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'report_fact_versions frozen facts are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'superseded' THEN
    RAISE EXCEPTION 'superseded report_fact_versions rows are immutable'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_report_fact_versions_immutable ON report_fact_versions;
CREATE TRIGGER trg_report_fact_versions_immutable
  BEFORE UPDATE OR DELETE ON report_fact_versions
  FOR EACH ROW EXECUTE FUNCTION guard_report_fact_versions_immutable();

CREATE TABLE IF NOT EXISTS report_language_variants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_report_id uuid NOT NULL,
  fact_version_id uuid NOT NULL,
  org_id uuid NOT NULL REFERENCES organizations(id),
  locale text NOT NULL CHECK (locale IN ('en-US', 'zh-CN')),
  artifact_kind text NOT NULL CHECK (artifact_kind IN ('pdf', 'online_document')),
  generation_revision integer NOT NULL CHECK (generation_revision >= 1),
  origin text NOT NULL CHECK (origin IN ('initial_delivery', 'supplemental_request')),
  render_template_version text NOT NULL CHECK (char_length(render_template_version) BETWEEN 1 AND 120),
  terminology_versions jsonb NOT NULL DEFAULT '{}'::jsonb,
  terminology_hash text NOT NULL CHECK (terminology_hash ~ '^[a-f0-9]{64}$'),
  translation_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb,
  translation_snapshot_hash text NOT NULL CHECK (translation_snapshot_hash ~ '^[a-f0-9]{64}$'),
  blockers jsonb NOT NULL DEFAULT '[]'::jsonb,
  render_status text NOT NULL
    CHECK (render_status IN ('pending_translation', 'ready_to_render', 'rendering', 'rendered', 'render_failed', 'superseded')),
  candidate_storage_object_id uuid REFERENCES storage_objects(id),
  candidate_sha256 text CHECK (candidate_sha256 IS NULL OR candidate_sha256 ~ '^[a-f0-9]{64}$'),
  page_count integer CHECK (page_count IS NULL OR page_count >= 1),
  rendered_at timestamptz,
  qa_status text NOT NULL DEFAULT 'not_ready'
    CHECK (qa_status IN ('not_ready', 'pending_qa', 'qa_approved', 'qa_returned')),
  qa_reviewed_by uuid REFERENCES users(id),
  qa_reviewed_at timestamptz,
  published_storage_object_id uuid REFERENCES storage_objects(id),
  published_sha256 text CHECK (published_sha256 IS NULL OR published_sha256 ~ '^[a-f0-9]{64}$'),
  published_at timestamptz,
  superseded_at timestamptz,
  requested_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, org_id),
  FOREIGN KEY (fact_version_id, business_report_id, org_id) REFERENCES report_fact_versions(id, business_report_id, org_id),
  UNIQUE (fact_version_id, locale, artifact_kind, generation_revision),
  CHECK ((candidate_storage_object_id IS NULL) = (candidate_sha256 IS NULL)),
  CHECK (render_status <> 'rendered' OR (candidate_storage_object_id IS NOT NULL AND rendered_at IS NOT NULL)),
  CHECK (artifact_kind <> 'pdf' OR render_status <> 'rendered' OR page_count IS NOT NULL),
  CHECK (qa_status <> 'qa_approved' OR (qa_reviewed_by IS NOT NULL AND qa_reviewed_at IS NOT NULL AND candidate_sha256 IS NOT NULL)),
  CHECK (qa_reviewed_by IS NULL OR qa_reviewed_by <> requested_by),
  CHECK (published_at IS NULL OR (qa_status = 'qa_approved' AND published_sha256 = candidate_sha256
         AND published_storage_object_id = candidate_storage_object_id)),
  CHECK ((render_status = 'superseded') = (superseded_at IS NOT NULL)),
  CHECK (published_at IS NULL OR render_status <> 'superseded')
);

-- Only one live (non-superseded) generation per fact version, locale and artifact kind.
CREATE UNIQUE INDEX IF NOT EXISTS uq_report_language_variants_live
  ON report_language_variants (fact_version_id, locale, artifact_kind)
  WHERE render_status <> 'superseded';

CREATE INDEX IF NOT EXISTS idx_report_language_variants_report
  ON report_language_variants (business_report_id, locale, artifact_kind, generation_revision DESC);

CREATE OR REPLACE FUNCTION guard_report_language_variants()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'report_language_variants rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.business_report_id IS DISTINCT FROM OLD.business_report_id
     OR NEW.fact_version_id IS DISTINCT FROM OLD.fact_version_id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.locale IS DISTINCT FROM OLD.locale
     OR NEW.artifact_kind IS DISTINCT FROM OLD.artifact_kind
     OR NEW.generation_revision IS DISTINCT FROM OLD.generation_revision
     OR NEW.origin IS DISTINCT FROM OLD.origin
     OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'report_language_variants identity columns are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.published_at IS NOT NULL OR OLD.render_status = 'superseded' THEN
    RAISE EXCEPTION 'published or superseded report_language_variants are immutable'
      USING ERRCODE = '55000';
  END IF;
  -- Once a candidate artifact exists, its inputs and bytes are frozen; changes require a new generation_revision.
  IF OLD.candidate_sha256 IS NOT NULL AND (
       NEW.candidate_sha256 IS DISTINCT FROM OLD.candidate_sha256
       OR NEW.candidate_storage_object_id IS DISTINCT FROM OLD.candidate_storage_object_id
       OR NEW.page_count IS DISTINCT FROM OLD.page_count
       OR NEW.translation_snapshot IS DISTINCT FROM OLD.translation_snapshot
       OR NEW.translation_snapshot_hash IS DISTINCT FROM OLD.translation_snapshot_hash
       OR NEW.terminology_versions IS DISTINCT FROM OLD.terminology_versions
       OR NEW.terminology_hash IS DISTINCT FROM OLD.terminology_hash
       OR NEW.render_template_version IS DISTINCT FROM OLD.render_template_version) THEN
    RAISE EXCEPTION 'report_language_variants candidate inputs are frozen once rendered'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_report_language_variants_guard ON report_language_variants;
CREATE TRIGGER trg_report_language_variants_guard
  BEFORE UPDATE OR DELETE ON report_language_variants
  FOR EACH ROW EXECUTE FUNCTION guard_report_language_variants();

CREATE TABLE IF NOT EXISTS report_render_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  variant_id uuid NOT NULL,
  org_id uuid NOT NULL REFERENCES organizations(id),
  idempotency_key text NOT NULL UNIQUE CHECK (idempotency_key ~ '^[a-f0-9]{64}$'),
  input_fact_hash text NOT NULL CHECK (input_fact_hash ~ '^[a-f0-9]{64}$'),
  input_translation_hash text NOT NULL CHECK (input_translation_hash ~ '^[a-f0-9]{64}$'),
  input_template_version text NOT NULL,
  attempt_no integer NOT NULL CHECK (attempt_no >= 1),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'claimed', 'succeeded', 'failed', 'cancelled')),
  worker_id text,
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  failure_stage text CHECK (failure_stage IS NULL OR failure_stage IN ('build_document', 'render', 'upload', 'verify')),
  error_code text,
  error_message text CHECK (error_message IS NULL OR char_length(error_message) <= 1000),
  completed_at timestamptz,
  requested_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (variant_id, org_id) REFERENCES report_language_variants(id, org_id),
  UNIQUE (variant_id, attempt_no),
  CHECK (status <> 'claimed' OR (worker_id IS NOT NULL AND claimed_at IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK (status <> 'failed' OR (failure_stage IS NOT NULL AND error_code IS NOT NULL AND completed_at IS NOT NULL)),
  CHECK (status <> 'succeeded' OR completed_at IS NOT NULL)
);

-- One active (queued/claimed) render job per variant prevents duplicate concurrent rendering.
CREATE UNIQUE INDEX IF NOT EXISTS uq_report_render_jobs_active
  ON report_render_jobs (variant_id) WHERE status IN ('queued', 'claimed');

CREATE INDEX IF NOT EXISTS idx_report_render_jobs_queue
  ON report_render_jobs (status, created_at) WHERE status IN ('queued', 'claimed');

CREATE OR REPLACE FUNCTION guard_report_render_jobs_terminal()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'report_render_jobs rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.status IN ('succeeded', 'failed', 'cancelled') THEN
    RAISE EXCEPTION 'terminal report_render_jobs rows are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.variant_id IS DISTINCT FROM OLD.variant_id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.input_fact_hash IS DISTINCT FROM OLD.input_fact_hash
     OR NEW.input_translation_hash IS DISTINCT FROM OLD.input_translation_hash
     OR NEW.input_template_version IS DISTINCT FROM OLD.input_template_version
     OR NEW.attempt_no IS DISTINCT FROM OLD.attempt_no THEN
    RAISE EXCEPTION 'report_render_jobs inputs are immutable'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_report_render_jobs_terminal ON report_render_jobs;
CREATE TRIGGER trg_report_render_jobs_terminal
  BEFORE UPDATE OR DELETE ON report_render_jobs
  FOR EACH ROW EXECUTE FUNCTION guard_report_render_jobs_terminal();
