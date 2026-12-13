-- A proposal is never an effective grant. Initial publications and historical
-- versions remain unchanged; no legacy assignments or grants are backfilled.
CREATE TABLE rbac_role_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role_id uuid NOT NULL REFERENCES rbac_roles(id),
  base_version integer NOT NULL CHECK (base_version > 0),
  display_name_zh text NOT NULL CHECK (char_length(trim(display_name_zh)) BETWEEN 1 AND 80),
  display_name_en text NOT NULL CHECK (char_length(trim(display_name_en)) BETWEEN 1 AND 80),
  permissions text[] NOT NULL CHECK (cardinality(permissions) BETWEEN 1 AND 100),
  reason text NOT NULL CHECK (char_length(trim(reason)) BETWEEN 4 AND 500),
  proposed_by uuid NOT NULL REFERENCES users(id),
  proposed_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','withdrawn')),
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  decision_reason text CHECK (char_length(trim(decision_reason)) BETWEEN 4 AND 500),
  impact_hash text CHECK (impact_hash ~ '^[a-f0-9]{64}$'),
  CHECK (
    (status='pending' AND decided_by IS NULL AND decided_at IS NULL AND decision_reason IS NULL AND impact_hash IS NULL)
    OR
    (status<>'pending' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND decision_reason IS NOT NULL
      AND impact_hash IS NOT NULL AND (status='withdrawn')=(decided_by=proposed_by))
  )
);

CREATE UNIQUE INDEX rbac_role_one_pending ON rbac_role_revisions (role_id) WHERE status='pending';
CREATE UNIQUE INDEX rbac_role_one_approval ON rbac_role_revisions (role_id,base_version) WHERE status='approved';
CREATE INDEX rbac_role_decision_history ON rbac_role_revisions (role_id,proposed_at DESC,id);

-- A correction is a new proposal, not an edit to the reviewed document.
CREATE FUNCTION guard_rbac_role_revision_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.status='pending' AND NEW.status<>'pending'
     AND ROW(OLD.id,OLD.role_id,OLD.base_version,OLD.display_name_zh,OLD.display_name_en,
             OLD.permissions,OLD.reason,OLD.proposed_by,OLD.proposed_at)
         IS NOT DISTINCT FROM
         ROW(NEW.id,NEW.role_id,NEW.base_version,NEW.display_name_zh,NEW.display_name_en,
             NEW.permissions,NEW.reason,NEW.proposed_by,NEW.proposed_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Role proposals and their final decisions are immutable' USING ERRCODE='55000';
END;
$$;

CREATE TRIGGER rbac_role_revision_history
  BEFORE UPDATE OR DELETE ON rbac_role_revisions
  FOR EACH ROW EXECUTE FUNCTION guard_rbac_role_revision_history();

CREATE FUNCTION guard_published_rbac_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Published role history is immutable' USING ERRCODE='55000';
END;
$$;

CREATE TRIGGER rbac_role_version_history
  BEFORE UPDATE OR DELETE ON rbac_role_versions
  FOR EACH ROW EXECUTE FUNCTION guard_published_rbac_version();
