-- TASK-217/219: append-only private proofs. Revisions, including amended
-- versions, never overwrite the object an independent reviewer inspected.
CREATE TABLE legacy_report_candidates (
  id uuid PRIMARY KEY,
  version_id uuid NOT NULL REFERENCES report_versions(id),
  revision integer NOT NULL CHECK (revision > 0),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  pdf_sha256 text NOT NULL CHECK (pdf_sha256 ~ '^[a-f0-9]{64}$'),
  evidence_manifest jsonb NOT NULL CHECK (jsonb_typeof(evidence_manifest)='object'),
  pdf_bytes bytea NOT NULL CHECK (octet_length(pdf_bytes) > 0),
  page_count integer NOT NULL CHECK (page_count > 0),
  renderer_version text NOT NULL,
  prepared_by uuid NOT NULL REFERENCES users(id),
  prepared_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (version_id,revision)
);
CREATE TABLE legacy_report_candidate_reads (
  candidate_id uuid NOT NULL REFERENCES legacy_report_candidates(id),
  reviewer_id uuid NOT NULL REFERENCES users(id),
  opened_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (candidate_id,reviewer_id)
);
CREATE TRIGGER immutable_legacy_report_candidates BEFORE UPDATE OR DELETE ON legacy_report_candidates
  FOR EACH ROW EXECUTE FUNCTION reject_history_write();
CREATE TRIGGER immutable_legacy_report_candidate_reads BEFORE UPDATE OR DELETE ON legacy_report_candidate_reads
  FOR EACH ROW EXECUTE FUNCTION reject_history_write();

-- Record a read only after the authorized, independently verified byte stream
-- is available. A read of a replaced artifact never authorizes a new digest.
CREATE TABLE report_review_artifact_reads (
  render_artifact_id uuid NOT NULL REFERENCES report_render_artifacts(id),
  reviewer_id uuid NOT NULL REFERENCES users(id),
  output_sha256 text NOT NULL CHECK (output_sha256 ~ '^[a-f0-9]{64}$'),
  opened_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (render_artifact_id, reviewer_id)
);
CREATE TRIGGER immutable_report_review_reads BEFORE UPDATE OR DELETE ON report_review_artifact_reads
  FOR EACH ROW EXECUTE FUNCTION reject_history_write();

-- The release and every language variant commit together. A direct variant
-- UPDATE cannot manufacture a published file without its exact QA manifest.
CREATE FUNCTION require_report_release_manifest() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.published_at IS NULL OR (TG_OP='UPDATE' AND OLD.published_at IS NOT NULL) THEN RETURN NULL; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM report_publish_releases r
    JOIN report_qa_reviews q ON q.variant_id=NEW.id AND q.fact_version_id=r.fact_version_id
      AND q.decision='approve' AND q.invalidated_at IS NULL AND q.reviewer_id=NEW.qa_reviewed_by
      AND q.candidate_sha256=NEW.published_sha256 AND q.fact_hash=r.fact_hash
      AND q.translation_snapshot_hash=NEW.translation_snapshot_hash
    JOIN report_render_artifacts a ON a.id=q.render_artifact_id AND a.variant_id=NEW.id
      AND a.output_sha256=q.candidate_sha256 AND a.storage_object_id=NEW.published_storage_object_id
      AND a.source_document_hash=q.source_document_hash AND a.template_version_id=q.template_version_id
    JOIN report_review_artifact_reads seen ON seen.render_artifact_id=a.id
      AND seen.reviewer_id=q.reviewer_id AND seen.output_sha256=a.output_sha256
    WHERE r.business_report_id=NEW.business_report_id AND r.fact_version_id=NEW.fact_version_id
      AND NEW.locale=ANY(r.delivered_locales)
      AND r.published_variants_manifest @> jsonb_build_array(jsonb_build_object(
        'variant_id',NEW.id,'sha256',a.output_sha256,'storage_object_id',a.storage_object_id,
        'locale',NEW.locale,'artifact_kind',NEW.artifact_kind,'render_artifact_id',a.id,'qa_review_id',q.id))
  ) THEN
    RAISE EXCEPTION 'publishing requires an atomic QA-approved release' USING ERRCODE='55000';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER require_report_release_manifest
  AFTER INSERT OR UPDATE ON report_language_variants DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION require_report_release_manifest();
