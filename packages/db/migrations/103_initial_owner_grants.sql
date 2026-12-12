-- TASK-178 / TASK-180A. No seed credentials and no grants on upgrade.
CREATE TABLE owner_setup_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  target_origin text NOT NULL,
  target_database text NOT NULL,
  target_fingerprint text NOT NULL CHECK (target_fingerprint ~ '^[a-f0-9]{64}$'),
  verified_email citext NOT NULL,
  grant_digest text UNIQUE CHECK (grant_digest ~ '^[a-f0-9]{64}$'),
  browser_digest text UNIQUE CHECK (browser_digest ~ '^[a-f0-9]{64}$'),
  pending_mfa bytea,
  state text NOT NULL CHECK (state IN ('issued', 'enrolling', 'revoked', 'consumed')),
  failed_mfa int NOT NULL DEFAULT 0 CHECK (failed_mfa BETWEEN 0 AND 5),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  completed_at timestamptz,
  completed_by uuid REFERENCES users(id),
  CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '15 minutes'),
  CHECK ((state='issued' AND grant_digest IS NOT NULL AND browser_digest IS NULL AND pending_mfa IS NULL)
    OR (state='enrolling' AND grant_digest IS NULL AND browser_digest IS NOT NULL AND pending_mfa IS NOT NULL)
    OR (state IN ('consumed','revoked') AND grant_digest IS NULL AND browser_digest IS NULL AND pending_mfa IS NULL)),
  CHECK ((state='consumed' AND completed_at IS NOT NULL AND completed_by IS NOT NULL)
    OR (state <> 'consumed' AND completed_at IS NULL AND completed_by IS NULL))
);
CREATE UNIQUE INDEX one_open_owner_grant ON owner_setup_grants ((true)) WHERE state IN ('issued','enrolling');
CREATE UNIQUE INDEX first_owner_grant_only ON owner_setup_grants ((true)) WHERE state = 'consumed';

CREATE FUNCTION protect_owner_setup_state() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.state IN ('consumed','revoked') OR
    (NEW.id, NEW.target_origin, NEW.target_database, NEW.target_fingerprint, NEW.verified_email, NEW.issued_at, NEW.expires_at)
    IS DISTINCT FROM
    (OLD.id, OLD.target_origin, OLD.target_database, OLD.target_fingerprint, OLD.verified_email, OLD.issued_at, OLD.expires_at)
    OR NEW.failed_mfa < OLD.failed_mfa
    OR (OLD.state='issued' AND NEW.state NOT IN ('enrolling','revoked'))
    OR (OLD.state='enrolling' AND NEW.state NOT IN ('enrolling','revoked','consumed'))
    OR (OLD.state='enrolling' AND NEW.state='enrolling' AND
        (OLD.browser_digest, OLD.pending_mfa) IS DISTINCT FROM (NEW.browser_digest, NEW.pending_mfa))
    THEN RAISE EXCEPTION 'First Owner authorization cannot be replayed or redirected' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER protect_owner_setup_state BEFORE UPDATE OR DELETE ON owner_setup_grants
  FOR EACH ROW EXECUTE FUNCTION protect_owner_setup_state();
CREATE FUNCTION freeze_first_owner_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Initial Owner receipt is immutable' USING ERRCODE = '55000';
END $$;
CREATE TRIGGER freeze_owner_bootstrap_audit BEFORE UPDATE OR DELETE ON owner_bootstrap_audit
  FOR EACH ROW EXECUTE FUNCTION freeze_first_owner_receipt();
