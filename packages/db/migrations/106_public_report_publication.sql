-- TASK-203/220 · M37/W05. No grants derived from customer records. Only an
-- externally verified company rights record may name a prior QA release.
CREATE TABLE owned_sample_report_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  release_id uuid NOT NULL REFERENCES report_publish_releases(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  rights_code text NOT NULL UNIQUE CHECK (rights_code ~ '^OWN-[A-Z0-9-]{5,40}$'),
  authorized_use text NOT NULL CHECK (authorized_use='owned_bilingual_measurement_excerpt'),
  proof_object_id uuid NOT NULL REFERENCES storage_objects(id),
  proof_sha256 text NOT NULL CHECK (proof_sha256 ~ '^[a-f0-9]{64}$'),
  bundle_sha256 text NOT NULL CHECK (bundle_sha256 ~ '^[a-f0-9]{64}$'),
  registered_by uuid NOT NULL REFERENCES users(id),
  verified_by uuid NOT NULL REFERENCES users(id) CHECK (verified_by <> registered_by),
  verified_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL CHECK (expires_at>verified_at),
  UNIQUE(release_id,proof_object_id)
);
CREATE TABLE owned_sample_report_withdrawals (
  grant_id uuid PRIMARY KEY REFERENCES owned_sample_report_grants(id),
  actor_id uuid NOT NULL REFERENCES users(id),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 4 AND 500),
  withdrawn_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public_report_candidates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE CHECK (code ~ '^SAMPLE-DEMO-[A-Z0-9]{12}$'),
  kind text NOT NULL CHECK (kind IN ('product_inspection','sample_comparison','golden_sample_matching')),
  revision integer NOT NULL CHECK (revision>0),
  source_kind text NOT NULL CHECK (source_kind IN ('synthetic','owned')),
  grant_id uuid REFERENCES owned_sample_report_grants(id),
  CHECK ((source_kind='owned')=(grant_id IS NOT NULL)),
  template_id uuid NOT NULL REFERENCES report_template_versions(id),
  template_ref text NOT NULL,
  renderer_version text NOT NULL,
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[a-f0-9]{64}$'),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  submitted_by uuid NOT NULL REFERENCES users(id),
  submitted_at timestamptz NOT NULL DEFAULT now(),
  submission_note text NOT NULL CHECK (length(trim(submission_note)) BETWEEN 4 AND 500),
  prior_id uuid REFERENCES public_report_candidates(id),
  UNIQUE (kind,revision)
);
CREATE TABLE public_report_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id uuid NOT NULL REFERENCES public_report_candidates(id),
  locale text NOT NULL CHECK (locale IN ('en-US','zh-CN')),
  format text NOT NULL CHECK (format IN ('html','pdf')),
  source_document_hash text NOT NULL CHECK (source_document_hash ~ '^[a-f0-9]{64}$'),
  output_sha256 text NOT NULL CHECK (output_sha256 ~ '^[a-f0-9]{64}$'),
  page_count int NOT NULL CHECK (page_count>0),
  storage_object_id uuid NOT NULL UNIQUE REFERENCES storage_objects(id),
  UNIQUE(candidate_id,locale,format), UNIQUE(id,output_sha256)
);
CREATE TABLE public_report_file_reads (
  file_id uuid NOT NULL, output_sha256 text NOT NULL,
  reviewer_id uuid NOT NULL REFERENCES users(id),
  opened_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (file_id,output_sha256) REFERENCES public_report_files(id,output_sha256),
  PRIMARY KEY(file_id,reviewer_id)
);
CREATE TABLE public_report_decisions (
  candidate_id uuid PRIMARY KEY REFERENCES public_report_candidates(id),
  decision text NOT NULL CHECK (decision IN ('publish','return')),
  manifest_sha256 text NOT NULL,
  reviewer_id uuid NOT NULL REFERENCES users(id),
  checklist jsonb NOT NULL DEFAULT '{}'::jsonb,
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 4 AND 500),
  decided_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public_report_retirements (
  candidate_id uuid PRIMARY KEY REFERENCES public_report_decisions(candidate_id),
  disposition text NOT NULL CHECK (disposition IN ('superseded','withdrawn')),
  actor_id uuid NOT NULL REFERENCES users(id),
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 4 AND 500),
  retired_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION check_public_report_decision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM public_report_candidates c WHERE c.id=NEW.candidate_id
    AND c.manifest_sha256=NEW.manifest_sha256 AND c.submitted_by<>NEW.reviewer_id
  ) OR (NEW.decision='publish' AND (
    NOT (NEW.checklist @> '{"rights":true,"privacy":true,"metadata":true,"links":true,"content":true}'::jsonb)
    OR (SELECT count(*) FROM public_report_files f JOIN public_report_file_reads r
        ON r.file_id=f.id AND r.output_sha256=f.output_sha256
        WHERE f.candidate_id=NEW.candidate_id AND r.reviewer_id=NEW.reviewer_id)<>4
  )) THEN RAISE EXCEPTION 'Independent sample review is incomplete' USING ERRCODE='55000'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER public_report_decision_guard BEFORE INSERT ON public_report_decisions
  FOR EACH ROW EXECUTE FUNCTION check_public_report_decision();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['owned_sample_report_grants','owned_sample_report_withdrawals',
    'public_report_candidates','public_report_files','public_report_file_reads',
    'public_report_decisions','public_report_retirements'] LOOP
    EXECUTE format('CREATE TRIGGER immutable_sample_history BEFORE UPDATE OR DELETE ON %I
      FOR EACH ROW EXECUTE FUNCTION reject_history_write()',t);
  END LOOP;
END;
$$;

CREATE VIEW eligible_owned_report_sources AS
 SELECT g.id,g.rights_code,g.expires_at,g.proof_sha256,g.verified_by,g.registered_by,
        rel.fact_version_id,br.report_kind AS kind
 FROM owned_sample_report_grants g
 JOIN report_publish_releases rel ON rel.id=g.release_id AND rel.org_id=g.org_id
   AND rel.bundle_sha256=g.bundle_sha256
 JOIN report_business_reports br ON br.id=rel.business_report_id AND br.org_id=g.org_id
 JOIN report_fact_versions fv ON fv.id=rel.fact_version_id AND fv.org_id=g.org_id
   AND fv.fact_hash=rel.fact_hash AND fv.status='frozen' AND fv.fact_version=br.current_fact_version
 JOIN storage_objects proof ON proof.id=g.proof_object_id AND proof.org_id=g.org_id
   AND proof.purpose='owned_sample_report_authority' AND proof.visibility='private'
   AND proof.status='ready' AND proof.is_immutable AND proof.verified_sha256=g.proof_sha256
   AND proof.expected_sha256=g.proof_sha256 AND proof.verified_at IS NOT NULL
 WHERE g.expires_at>clock_timestamp() AND g.verified_at<=clock_timestamp()
   AND NOT EXISTS (SELECT FROM owned_sample_report_withdrawals w WHERE w.grant_id=g.id)
   AND NOT EXISTS (SELECT FROM report_release_status_overrides o WHERE o.release_id=rel.id)
   AND NOT EXISTS (SELECT FROM report_correction_cases cc WHERE cc.business_report_id=br.id
     AND cc.status IN ('open','investigating','reinspection_in_progress','awaiting_qa_revision'))
   AND jsonb_array_length(rel.published_variants_manifest)>=2
   AND NOT EXISTS (
     SELECT FROM jsonb_array_elements(rel.published_variants_manifest) m
     WHERE NOT EXISTS (
       SELECT FROM report_qa_reviews q JOIN report_review_artifact_reads r
          ON r.render_artifact_id=q.render_artifact_id AND r.reviewer_id=q.reviewer_id
          AND r.output_sha256=q.candidate_sha256
       JOIN report_language_variants v ON v.id=q.variant_id AND v.published_sha256=q.candidate_sha256
       WHERE q.id::text=m->>'qa_review_id' AND q.variant_id::text=m->>'variant_id'
         AND q.org_id=rel.org_id AND q.fact_version_id=rel.fact_version_id
         AND q.candidate_sha256=m->>'sha256' AND q.decision='approve' AND q.invalidated_at IS NULL
     )
   );

CREATE VIEW public_report_states AS
 SELECT c.*,d.decision,d.decided_at,d.reviewer_id,d.reason AS decision_reason,
        r.reason AS retirement_reason,r.retired_at,
        CASE WHEN r.disposition IS NOT NULL THEN r.disposition
          WHEN d.decision='return' THEN 'returned'
          WHEN c.grant_id IS NOT NULL AND g.id IS NULL THEN 'blocked'
          WHEN d.decision='publish' THEN 'published' ELSE 'in_review' END AS state
 FROM public_report_candidates c
 LEFT JOIN public_report_decisions d ON d.candidate_id=c.id
 LEFT JOIN public_report_retirements r ON r.candidate_id=c.id
 LEFT JOIN eligible_owned_report_sources g ON g.id=c.grant_id;

-- At the end of the publishing transaction, reject a lost entitlement, a
-- moved template, or two visible generations even if an application check
-- ran before another transaction committed.
CREATE FUNCTION check_public_report_generation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c public_report_candidates%ROWTYPE;
BEGIN
  IF NEW.decision='publish' THEN
    SELECT * INTO STRICT c FROM public_report_candidates WHERE id=NEW.candidate_id;
    IF NOT EXISTS (SELECT FROM report_template_versions v JOIN report_templates t
      ON t.id=v.template_id AND t.active_version_id=v.id
      WHERE v.id=c.template_id AND v.status='published' AND t.status='active' AND t.template_kind=c.kind)
      OR (c.grant_id IS NOT NULL AND NOT EXISTS (SELECT FROM eligible_owned_report_sources g
        WHERE g.id=c.grant_id AND g.kind=c.kind AND NEW.reviewer_id NOT IN (g.registered_by,g.verified_by)))
      OR EXISTS (SELECT FROM public_report_states s WHERE s.id<>c.id AND s.kind=c.kind
        AND s.decision='publish' AND s.retired_at IS NULL)
      OR EXISTS (SELECT FROM public_sample_report_catalog f WHERE f.service_kind=c.kind AND f.status='active')
    THEN RAISE EXCEPTION 'Sample publication base or authorization changed' USING ERRCODE='55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE CONSTRAINT TRIGGER check_sample_generation AFTER INSERT ON public_report_decisions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_public_report_generation();
