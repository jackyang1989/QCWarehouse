-- TASK-224 / 225: mutable labels and receipts must keep their original
-- dispatch identity. Only backfill verified links, never infer from user or date.
CREATE TABLE outbound_attachment_scopes (
  media_id uuid NOT NULL,
  dispatch_id uuid NOT NULL REFERENCES outbound_carton_dispatches(id),
  job_id uuid NOT NULL REFERENCES outbound_pick_pack_jobs(id),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  purpose text NOT NULL CHECK (purpose IN ('label','voucher')),
  linked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(media_id,dispatch_id,purpose)
);

INSERT INTO outbound_attachment_scopes(media_id,dispatch_id,job_id,warehouse_id,org_id,purpose)
SELECT link.media_id,d.id,d.job_id,d.warehouse_id,d.org_id,link.purpose
FROM outbound_carton_dispatches d CROSS JOIN LATERAL (
  SELECT unnest(d.external_label_media_ids) media_id,'label' purpose
  UNION SELECT unnest(d.cost_voucher_media_ids),'voucher'
) link ON CONFLICT DO NOTHING;

CREATE FUNCTION record_outbound_attachment_scopes() RETURNS trigger LANGUAGE plpgsql AS $scope$
BEGIN
  INSERT INTO outbound_attachment_scopes(media_id,dispatch_id,job_id,warehouse_id,org_id,purpose)
  SELECT link.media_id,NEW.id,NEW.job_id,NEW.warehouse_id,NEW.org_id,link.purpose
  FROM (
    SELECT unnest(NEW.external_label_media_ids) media_id,'label' purpose
    UNION SELECT unnest(NEW.cost_voucher_media_ids),'voucher'
  ) link ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$scope$;

CREATE TRIGGER trg_record_outbound_attachment_scopes
AFTER INSERT OR UPDATE OF external_label_media_ids, cost_voucher_media_ids ON outbound_carton_dispatches
FOR EACH ROW EXECUTE FUNCTION record_outbound_attachment_scopes();

CREATE FUNCTION prevent_outbound_attachment_scope_rewrite() RETURNS trigger LANGUAGE plpgsql AS $scope$
BEGIN
  RAISE EXCEPTION 'outbound attachment scopes are append-only' USING ERRCODE='55000';
END;
$scope$;

CREATE TRIGGER trg_outbound_attachment_scope_append_only
BEFORE UPDATE OR DELETE ON outbound_attachment_scopes
FOR EACH ROW EXECUTE FUNCTION prevent_outbound_attachment_scope_rewrite();
