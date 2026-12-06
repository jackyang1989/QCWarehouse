-- PKG-8 Wave 60 (TASK-221 · E530–E532 · RP-05 / §91.6)
-- Post-Publish Report Correction Cases, Non-Overwriting Release Status Overrides,
-- Golden Sample Benchmark Freeze/Impact Tracking, and Notification Disclaimers.
-- Strictly additive: historical 001–067 and report_publish_releases remain immutable.

CREATE TABLE report_correction_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_code text NOT NULL UNIQUE CHECK (case_code ~ '^RCOR-[A-Z0-9-]{4,48}$'),
  org_id uuid NOT NULL REFERENCES organizations(id),
  business_report_id uuid NOT NULL REFERENCES report_business_reports(id),
  order_id uuid NOT NULL REFERENCES orders(id),
  affected_release_id uuid NOT NULL REFERENCES report_publish_releases(id),
  affected_fact_version_id uuid NOT NULL REFERENCES report_fact_versions(id),
  correction_kind text NOT NULL CHECK (
    correction_kind IN (
      'editorial_errata',
      'major_factual_error',
      'wrong_identity_binding',
      'wrong_media_or_leak',
      'reinspection_required'
    )
  ),
  severity text NOT NULL CHECK (severity IN ('minor', 'major', 'critical')),
  responsibility text NOT NULL CHECK (responsibility IN ('platform_error', 'customer_requested', 'external_change')),
  status text NOT NULL DEFAULT 'open' CHECK (
    status IN (
      'open',
      'investigating',
      'reinspection_in_progress',
      'awaiting_qa_revision',
      'revoked',
      'superseded',
      'closed_with_limitations'
    )
  ),
  reason text NOT NULL CHECK (char_length(reason) >= 3 AND char_length(reason) <= 1000),
  scope_summary text NOT NULL DEFAULT '' CHECK (char_length(scope_summary) <= 1000),
  physical_custody_at_open text NOT NULL CHECK (
    physical_custody_at_open IN ('in_warehouse', 'partially_outbound', 'fully_outbound')
  ),
  reinspection_blocked_reason text CHECK (reinspection_blocked_reason IS NULL OR char_length(reinspection_blocked_reason) <= 600),
  rework_obligation_id uuid REFERENCES receivable_obligations(id),
  paused_clock_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  frozen_item_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  frozen_benchmark_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  revoked_share_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  new_release_id uuid REFERENCES report_publish_releases(id),
  resolution_note text CHECK (resolution_note IS NULL OR char_length(resolution_note) <= 1000),
  opened_by uuid NOT NULL REFERENCES users(id),
  assigned_to uuid REFERENCES users(id),
  revoked_at timestamptz,
  revoked_by uuid REFERENCES users(id),
  revoked_approved_by uuid REFERENCES users(id),
  closed_by uuid REFERENCES users(id),
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (revoked_approved_by IS NULL OR revoked_approved_by <> opened_by)
);

CREATE INDEX idx_report_correction_cases_report_status
  ON report_correction_cases (business_report_id, status, created_at DESC);

CREATE INDEX idx_report_correction_cases_org_status
  ON report_correction_cases (org_id, status, created_at DESC);

CREATE OR REPLACE FUNCTION guard_report_correction_cases()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'report_correction_cases rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.case_code IS DISTINCT FROM OLD.case_code
    OR NEW.org_id IS DISTINCT FROM OLD.org_id
    OR NEW.business_report_id IS DISTINCT FROM OLD.business_report_id
    OR NEW.order_id IS DISTINCT FROM OLD.order_id
    OR NEW.affected_release_id IS DISTINCT FROM OLD.affected_release_id
    OR NEW.affected_fact_version_id IS DISTINCT FROM OLD.affected_fact_version_id
    OR NEW.physical_custody_at_open IS DISTINCT FROM OLD.physical_custody_at_open
    OR NEW.opened_by IS DISTINCT FROM OLD.opened_by
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'report_correction_cases immutable identity and release baseline fields cannot change'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.status IN ('superseded', 'closed_with_limitations') THEN
    RAISE EXCEPTION 'Terminal report_correction_cases row (%) is immutable and cannot be updated', OLD.status
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_report_correction_cases_guard
  BEFORE UPDATE OR DELETE ON report_correction_cases
  FOR EACH ROW
  EXECUTE FUNCTION guard_report_correction_cases();


CREATE TABLE report_release_status_overrides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  business_report_id uuid NOT NULL REFERENCES report_business_reports(id),
  release_id uuid NOT NULL REFERENCES report_publish_releases(id),
  correction_case_id uuid NOT NULL REFERENCES report_correction_cases(id),
  status text NOT NULL CHECK (status IN ('under_revision', 'revoked', 'superseded_by_revision')),
  replacement_release_id uuid REFERENCES report_publish_releases(id),
  reason text NOT NULL CHECK (char_length(reason) >= 3 AND char_length(reason) <= 600),
  approved_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_report_release_status_overrides_release
  ON report_release_status_overrides (release_id, created_at DESC, id DESC);

CREATE INDEX idx_report_release_status_overrides_report
  ON report_release_status_overrides (business_report_id, created_at DESC, id DESC);

CREATE OR REPLACE FUNCTION guard_report_release_status_overrides_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'report_release_status_overrides is append-only; UPDATE and DELETE are forbidden'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_report_release_status_overrides_append_only
  BEFORE UPDATE OR DELETE ON report_release_status_overrides
  FOR EACH ROW
  EXECUTE FUNCTION guard_report_release_status_overrides_append_only();


CREATE TABLE report_correction_benchmark_impacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  correction_case_id uuid NOT NULL REFERENCES report_correction_cases(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  benchmark_id uuid NOT NULL REFERENCES golden_sample_benchmarks(id),
  previous_benchmark_state text NOT NULL,
  action_taken text NOT NULL DEFAULT 'frozen' CHECK (action_taken IN ('frozen', 'restored', 'retired')),
  referencing_order_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  referencing_report_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  resolved_at timestamptz,
  resolved_by uuid REFERENCES users(id),
  resolution_note text CHECK (resolution_note IS NULL OR char_length(resolution_note) <= 600),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (correction_case_id, benchmark_id)
);

CREATE INDEX idx_report_correction_benchmark_impacts_bench
  ON report_correction_benchmark_impacts (benchmark_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_report_correction_benchmark_impacts()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'report_correction_benchmark_impacts rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.correction_case_id IS DISTINCT FROM OLD.correction_case_id
    OR NEW.org_id IS DISTINCT FROM OLD.org_id
    OR NEW.benchmark_id IS DISTINCT FROM OLD.benchmark_id
    OR NEW.previous_benchmark_state IS DISTINCT FROM OLD.previous_benchmark_state
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'report_correction_benchmark_impacts immutable baseline fields cannot change'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.action_taken IN ('restored', 'retired') AND NEW.action_taken IS DISTINCT FROM OLD.action_taken THEN
    RAISE EXCEPTION 'Resolved benchmark impact decision (%) cannot be overwritten', OLD.action_taken
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_report_correction_benchmark_impacts_guard
  BEFORE UPDATE OR DELETE ON report_correction_benchmark_impacts
  FOR EACH ROW
  EXECUTE FUNCTION guard_report_correction_benchmark_impacts();


CREATE TABLE report_correction_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  correction_case_id uuid NOT NULL REFERENCES report_correction_cases(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  recipient_kind text NOT NULL CHECK (recipient_kind IN ('customer_account', 'known_share_recipient')),
  recipient_label text NOT NULL CHECK (char_length(recipient_label) >= 1 AND char_length(recipient_label) <= 200),
  delivery_channel text NOT NULL CHECK (delivery_channel IN ('in_app_and_email', 'manual_customer_notice')),
  outbox_event_id bigint REFERENCES outbox_events(id),
  external_recall_disclaimer text NOT NULL CHECK (char_length(external_recall_disclaimer) >= 10),
  notified_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_report_correction_notifications_case
  ON report_correction_notifications (correction_case_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_report_correction_notifications_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'report_correction_notifications is append-only; UPDATE and DELETE are forbidden'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_report_correction_notifications_append_only
  BEFORE UPDATE OR DELETE ON report_correction_notifications
  FOR EACH ROW
  EXECUTE FUNCTION guard_report_correction_notifications_append_only();
