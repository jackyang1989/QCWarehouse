-- 064_customer_reports_shares_samples_and_verification.sql
-- PKG-8 Wave 56 (TASK-220 · E517–E519): Customer Report Center, Controlled Sharing,
-- QR Verification Events, Supplemental Locale Requests, and Explicitly Test-Badged Public Samples.
-- Strictly additive migration; historical 001–063 remain untouched.

CREATE TABLE business_report_shares (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  business_report_id uuid NOT NULL,
  release_id uuid NOT NULL REFERENCES report_publish_releases(id),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  token_preview text NOT NULL CHECK (char_length(token_preview) >= 4 AND char_length(token_preview) <= 24),
  allowed_locales text[] NOT NULL CHECK (
    cardinality(allowed_locales) >= 1
    AND cardinality(allowed_locales) <= 2
    AND allowed_locales <@ ARRAY['en-US'::text, 'zh-CN'::text]
  ),
  recipient_label text CHECK (recipient_label IS NULL OR char_length(recipient_label) <= 120),
  allow_pdf_download boolean NOT NULL DEFAULT true,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES users(id),
  revoke_reason text CHECK (revoke_reason IS NULL OR char_length(revoke_reason) <= 300),
  access_count integer NOT NULL DEFAULT 0 CHECK (access_count >= 0),
  last_accessed_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  FOREIGN KEY (business_report_id, org_id) REFERENCES report_business_reports(id, org_id)
);

CREATE INDEX idx_business_report_shares_org_report
  ON business_report_shares (org_id, business_report_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_business_report_shares()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'business_report_shares rows cannot be physically deleted; revoke instead'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.id <> OLD.id
    OR NEW.org_id <> OLD.org_id
    OR NEW.business_report_id <> OLD.business_report_id
    OR NEW.release_id <> OLD.release_id
    OR NEW.token_hash <> OLD.token_hash
    OR NEW.token_preview <> OLD.token_preview
    OR NEW.allowed_locales <> OLD.allowed_locales
    OR NEW.allow_pdf_download <> OLD.allow_pdf_download
    OR NEW.expires_at <> OLD.expires_at
    OR NEW.created_by <> OLD.created_by
    OR NEW.created_at <> OLD.created_at
  THEN
    RAISE EXCEPTION 'business_report_shares identity fields are immutable'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'revoked business_report_shares cannot be modified or unrevoked'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.access_count < OLD.access_count THEN
    RAISE EXCEPTION 'business_report_shares.access_count cannot decrease'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_business_report_shares_guard
  BEFORE UPDATE OR DELETE ON business_report_shares
  FOR EACH ROW
  EXECUTE FUNCTION guard_business_report_shares();


CREATE TABLE customer_report_locale_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  business_report_id uuid NOT NULL,
  order_id uuid NOT NULL,
  requested_locale text NOT NULL CHECK (requested_locale IN ('en-US', 'zh-CN')),
  status text NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested', 'in_progress', 'fulfilled', 'cancelled', 'rejected')),
  reason text CHECK (reason IS NULL OR char_length(reason) <= 500),
  requested_by uuid NOT NULL REFERENCES users(id),
  requested_at timestamptz NOT NULL DEFAULT now(),
  fulfilled_release_id uuid REFERENCES report_publish_releases(id),
  fulfilled_at timestamptz,
  handled_by uuid REFERENCES users(id),
  notes text CHECK (notes IS NULL OR char_length(notes) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'fulfilled') = (fulfilled_release_id IS NOT NULL AND fulfilled_at IS NOT NULL)),
  FOREIGN KEY (business_report_id, org_id) REFERENCES report_business_reports(id, org_id),
  FOREIGN KEY (order_id, org_id) REFERENCES orders(id, org_id)
);

CREATE UNIQUE INDEX uq_customer_report_locale_requests_active
  ON customer_report_locale_requests (business_report_id, requested_locale)
  WHERE status IN ('requested', 'in_progress');

CREATE INDEX idx_customer_report_locale_requests_org
  ON customer_report_locale_requests (org_id, business_report_id, requested_at DESC);

CREATE OR REPLACE FUNCTION guard_customer_report_locale_requests()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'customer_report_locale_requests cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.id <> OLD.id
    OR NEW.org_id <> OLD.org_id
    OR NEW.business_report_id <> OLD.business_report_id
    OR NEW.order_id <> OLD.order_id
    OR NEW.requested_locale <> OLD.requested_locale
    OR NEW.requested_by <> OLD.requested_by
    OR NEW.requested_at <> OLD.requested_at
    OR NEW.created_at <> OLD.created_at
  THEN
    RAISE EXCEPTION 'customer_report_locale_requests identity fields are immutable'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.status IN ('fulfilled', 'cancelled', 'rejected') THEN
    RAISE EXCEPTION 'terminal customer_report_locale_requests row (%) is immutable', OLD.status
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_customer_report_locale_requests_guard
  BEFORE UPDATE OR DELETE ON customer_report_locale_requests
  FOR EACH ROW
  EXECUTE FUNCTION guard_customer_report_locale_requests();


CREATE TABLE report_verification_events (
  id bigserial PRIMARY KEY,
  report_code text NOT NULL CHECK (char_length(report_code) >= 2 AND char_length(report_code) <= 80),
  business_report_id uuid REFERENCES report_business_reports(id),
  matched_release_id uuid REFERENCES report_publish_releases(id),
  matched_fact_version_id uuid REFERENCES report_fact_versions(id),
  submitted_pdf_sha256 text CHECK (submitted_pdf_sha256 IS NULL OR submitted_pdf_sha256 ~ '^[a-f0-9]{64}$'),
  checked_locale text CHECK (checked_locale IS NULL OR checked_locale IN ('en-US', 'zh-CN')),
  result_status text NOT NULL CHECK (
    result_status IN ('valid_current', 'valid_superseded', 'revoked', 'hash_mismatch', 'not_found')
  ),
  verification_channel text NOT NULL DEFAULT 'public_qr'
    CHECK (verification_channel IN ('public_qr', 'public_web', 'customer_portal', 'api')),
  ip_hash text CHECK (ip_hash IS NULL OR ip_hash ~ '^[a-f0-9]{64}$'),
  user_agent_preview text CHECK (user_agent_preview IS NULL OR char_length(user_agent_preview) <= 160),
  checked_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_report_verification_events_code_time
  ON report_verification_events (report_code, checked_at DESC);

CREATE OR REPLACE FUNCTION guard_report_verification_events_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'report_verification_events is append-only; UPDATE and DELETE are forbidden'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_report_verification_events_append_only
  BEFORE UPDATE OR DELETE ON report_verification_events
  FOR EACH ROW
  EXECUTE FUNCTION guard_report_verification_events_append_only();


CREATE TABLE public_sample_report_catalog (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sample_code text NOT NULL UNIQUE CHECK (sample_code ~ '^SAMPLE-[A-Z0-9-]{4,60}$'),
  service_kind text NOT NULL CHECK (
    service_kind IN ('product_inspection', 'sample_comparison', 'golden_sample_matching')
  ),
  locale text NOT NULL CHECK (locale IN ('en-US', 'zh-CN')),
  category_code text NOT NULL DEFAULT 'apparel' CHECK (char_length(category_code) >= 2 AND char_length(category_code) <= 60),
  is_test_sample boolean NOT NULL DEFAULT true CHECK (is_test_sample = true),
  sample_badge_en text NOT NULL CHECK (char_length(sample_badge_en) >= 4 AND char_length(sample_badge_en) <= 120),
  sample_badge_zh text NOT NULL CHECK (char_length(sample_badge_zh) >= 2 AND char_length(sample_badge_zh) <= 120),
  template_version_ref text NOT NULL CHECK (char_length(template_version_ref) >= 1 AND char_length(template_version_ref) <= 120),
  source_document_hash text NOT NULL CHECK (source_document_hash ~ '^[a-f0-9]{64}$'),
  online_html_object_id uuid NOT NULL REFERENCES storage_objects(id),
  online_html_sha256 text NOT NULL CHECK (online_html_sha256 ~ '^[a-f0-9]{64}$'),
  pdf_object_id uuid NOT NULL REFERENCES storage_objects(id),
  pdf_sha256 text NOT NULL CHECK (pdf_sha256 ~ '^[a-f0-9]{64}$'),
  pdf_page_count integer NOT NULL CHECK (pdf_page_count >= 1),
  renderer_version text NOT NULL CHECK (char_length(renderer_version) >= 1 AND char_length(renderer_version) <= 80),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded')),
  seeded_by uuid REFERENCES users(id),
  seeded_at timestamptz NOT NULL DEFAULT now(),
  superseded_at timestamptz,
  CHECK ((status = 'superseded') = (superseded_at IS NOT NULL))
);

CREATE UNIQUE INDEX uq_public_sample_report_catalog_active
  ON public_sample_report_catalog (service_kind, locale)
  WHERE status = 'active';

CREATE OR REPLACE FUNCTION guard_public_sample_report_catalog()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'public_sample_report_catalog rows cannot be deleted; mark superseded instead'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.status = 'superseded' THEN
    RAISE EXCEPTION 'superseded public_sample_report_catalog row is immutable'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.id <> OLD.id
    OR NEW.sample_code <> OLD.sample_code
    OR NEW.service_kind <> OLD.service_kind
    OR NEW.locale <> OLD.locale
    OR NEW.category_code <> OLD.category_code
    OR NEW.is_test_sample <> OLD.is_test_sample
    OR NEW.sample_badge_en <> OLD.sample_badge_en
    OR NEW.sample_badge_zh <> OLD.sample_badge_zh
    OR NEW.template_version_ref <> OLD.template_version_ref
    OR NEW.source_document_hash <> OLD.source_document_hash
    OR NEW.online_html_object_id <> OLD.online_html_object_id
    OR NEW.online_html_sha256 <> OLD.online_html_sha256
    OR NEW.pdf_object_id <> OLD.pdf_object_id
    OR NEW.pdf_sha256 <> OLD.pdf_sha256
    OR NEW.pdf_page_count <> OLD.pdf_page_count
    OR NEW.renderer_version <> OLD.renderer_version
    OR NEW.seeded_by IS DISTINCT FROM OLD.seeded_by
    OR NEW.seeded_at <> OLD.seeded_at
    OR NEW.status <> 'superseded'
    OR NEW.superseded_at IS NULL
  THEN
    RAISE EXCEPTION 'public_sample_report_catalog only allows active -> superseded transition'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_public_sample_report_catalog_guard
  BEFORE UPDATE OR DELETE ON public_sample_report_catalog
  FOR EACH ROW
  EXECUTE FUNCTION guard_public_sample_report_catalog();
