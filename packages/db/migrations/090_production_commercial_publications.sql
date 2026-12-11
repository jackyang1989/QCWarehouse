CREATE TABLE production_commercial_publications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  commercial_approval_id uuid NOT NULL REFERENCES commercial_approval_packages(id),
  pricing_version_id uuid NOT NULL REFERENCES pricing_book_versions(id),
  sla_version_id uuid NOT NULL REFERENCES capacity_sla_policy_versions(id),
  candidate_git_sha text NOT NULL CHECK (candidate_git_sha ~ '^[0-9a-f]{40}$'),
  acceptance_sha256 text NOT NULL UNIQUE CHECK (acceptance_sha256 ~ '^[0-9a-f]{64}$'),
  acceptance_report_sha256 text NOT NULL CHECK (acceptance_report_sha256 ~ '^[0-9a-f]{64}$'),
  reviewed_by uuid NOT NULL REFERENCES users(id),
  reviewed_at timestamptz NOT NULL,
  published_by uuid NOT NULL REFERENCES users(id),
  published_at timestamptz NOT NULL DEFAULT now(),
  CHECK (reviewed_at <= published_at)
);

CREATE FUNCTION freeze_production_commercial_publication() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Production commercial publications are immutable' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_production_commercial_publication_immutable
BEFORE UPDATE OR DELETE ON production_commercial_publications
FOR EACH ROW EXECUTE FUNCTION freeze_production_commercial_publication();
