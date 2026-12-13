-- A scoped upload is not a signature until the physical transaction commits.
-- Pending media may still be removed by the normal abandoned-upload sweeper:
-- retain the non-secret authorization audit without keeping orphan files alive.
CREATE TABLE outbound_pickup_uploads (
  media_id uuid PRIMARY KEY,
  pass_id uuid NOT NULL,
  carton_id uuid NOT NULL,
  issued_by uuid NOT NULL REFERENCES users,
  session_digest text NOT NULL CHECK(session_digest ~ '^[a-f0-9]{64}$'),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(pass_id,carton_id) REFERENCES outbound_pickup_passes(id,carton_id),
  UNIQUE(media_id,pass_id)
);
CREATE TRIGGER immutable_pickup_upload BEFORE UPDATE OR DELETE ON outbound_pickup_uploads
  FOR EACH ROW EXECUTE FUNCTION protect_pickup_records();

CREATE TABLE outbound_pickup_signatures (
  media_id uuid PRIMARY KEY REFERENCES media_assets,
  pass_id uuid NOT NULL UNIQUE REFERENCES outbound_pickup_handoffs(pass_id)
    DEFERRABLE INITIALLY DEFERRED,
  original_sha256 text NOT NULL UNIQUE CHECK(original_sha256 ~ '^[a-f0-9]{64}$'),
  stored_sha256 text NOT NULL UNIQUE CHECK(stored_sha256 ~ '^[a-f0-9]{64}$'),
  FOREIGN KEY(media_id,pass_id) REFERENCES outbound_pickup_uploads(media_id,pass_id)
);
CREATE TRIGGER immutable_pickup_signature BEFORE UPDATE OR DELETE ON outbound_pickup_signatures
  FOR EACH ROW EXECUTE FUNCTION protect_pickup_records();

CREATE FUNCTION require_signed_pickup_upload() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF cardinality(NEW.evidence_ids)<>1 THEN
    RAISE EXCEPTION 'A pickup requires its own signed receipt' USING ERRCODE='55000';
  END IF;
  INSERT INTO outbound_pickup_signatures(media_id,pass_id,original_sha256,stored_sha256)
    SELECT m.id,t.id,m.sha256,encode(sha256(f.data),'hex')
    FROM outbound_pickup_uploads x
    JOIN outbound_pickup_passes t ON t.id=x.pass_id AND t.carton_id=x.carton_id AND t.action='issue'
    JOIN outbound_pickup_appointments a ON a.id=t.appointment_id
    JOIN media_assets m ON m.id=x.media_id AND m.kind='dispatch' AND m.status='ready'
      AND m.shipment_id=NEW.shipment_id AND m.org_id=a.org_id AND m.uploaded_by=x.issued_by
      AND m.width>0 AND m.height>0 AND m.created_at<=x.issued_at
    JOIN private_files f ON f.key=m.object_key AND f.mime=m.mime AND octet_length(f.data)=m.size_bytes
    WHERE x.pass_id=NEW.pass_id AND x.carton_id=NEW.carton_id AND x.media_id=NEW.evidence_ids[1]
      AND x.issued_by=NEW.handed_by AND x.issued_at>=GREATEST(a.starts_at,t.issued_at)
      AND x.issued_at<a.expires_at AND NEW.handed_at>=x.issued_at
      AND EXISTS(SELECT FROM audit_events e WHERE e.entity_id=m.id AND e.entity_type='media_assets'
        AND e.actor_type='staff' AND e.actor_id=NEW.handed_by AND e.action='complete_media_upload'
        AND e.after->>'sha256'=m.sha256 AND e.at>=x.issued_at AND e.at<=NEW.handed_at)
      AND NOT EXISTS(SELECT FROM outbound_pick_pack_cartons c WHERE m.id=ANY(c.seal_photo_media_ids));
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pickup evidence is not the current verified upload' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER pickup_requires_verified_upload BEFORE INSERT ON outbound_pickup_handoffs
  FOR EACH ROW EXECUTE FUNCTION require_signed_pickup_upload();

CREATE FUNCTION protect_pickup_media_link() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT FROM outbound_pickup_uploads x WHERE x.media_id=OLD.id) AND (
    NEW.id IS DISTINCT FROM OLD.id OR NEW.uploaded_by IS DISTINCT FROM OLD.uploaded_by
    OR NEW.sha256 IS DISTINCT FROM OLD.sha256 OR NEW.kind IS DISTINCT FROM OLD.kind
    OR NEW.object_key IS DISTINCT FROM OLD.object_key OR NEW.org_id IS DISTINCT FROM OLD.org_id
    OR (OLD.shipment_id IS NOT NULL AND NEW.shipment_id IS DISTINCT FROM OLD.shipment_id)
    OR (NEW.shipment_id IS NOT NULL AND NOT EXISTS(
      SELECT FROM shipments s JOIN outbound_pickup_uploads x ON x.pass_id=s.pickup_pass_id
       WHERE x.media_id=OLD.id AND s.id=NEW.shipment_id))) THEN
    RAISE EXCEPTION 'Pickup signature media cannot be reassigned' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER keep_pickup_evidence_binding BEFORE UPDATE ON media_assets
  FOR EACH ROW EXECUTE FUNCTION protect_pickup_media_link();
