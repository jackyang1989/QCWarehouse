-- §65.10 / §91.6: immutable provenance only. All workflow state belongs to
-- inspection_tasks, dispatch_work_items and report_correction_cases. No backfill:
-- old cases lacking a signed commission or original results remain unassigned.
CREATE TABLE report_reinspection_tasks (
  task_id uuid PRIMARY KEY REFERENCES inspection_tasks(id),
  correction_case_id uuid NOT NULL REFERENCES report_correction_cases(id),
  source_task_id uuid NOT NULL REFERENCES inspection_tasks(id),
  source_assignment_id uuid NOT NULL REFERENCES order_line_item_links(id),
  warehouse_item_id uuid NOT NULL REFERENCES warehouse_items(id),
  points jsonb NOT NULL CHECK (jsonb_typeof(points)='array' AND jsonb_array_length(points) BETWEEN 1 AND 60),
  authorized_by uuid NOT NULL REFERENCES users(id),
  authorized_at timestamptz NOT NULL DEFAULT now(),
  CHECK (source_task_id <> task_id),
  UNIQUE (correction_case_id, warehouse_item_id)
);

-- A published original remains QA_APPROVED forever. A later visit has an
-- explicit, sealed purpose, never a generic exemption to the assignment key.
-- This migration runs atomically. Rollback before use is transactional; after
-- dispatch, retain the mapping and use a forward compatibility fix. Never drop
-- issued history or turn the original VOID to restore an earlier application.
ALTER TABLE inspection_tasks ADD COLUMN reinspection_case_id uuid REFERENCES report_correction_cases(id);
ALTER TABLE report_reinspection_tasks ADD UNIQUE(task_id,correction_case_id);
ALTER TABLE inspection_tasks ADD CONSTRAINT reinspection_must_be_bound
  FOREIGN KEY(id,reinspection_case_id) REFERENCES report_reinspection_tasks(task_id,correction_case_id)
  DEFERRABLE INITIALLY DEFERRED;
CREATE UNIQUE INDEX one_original_active_task_item ON inspection_tasks(assignment_id)
  WHERE assignment_id IS NOT NULL AND state<>'VOID' AND reinspection_case_id IS NULL;
CREATE UNIQUE INDEX one_open_reinspection_item ON inspection_tasks(assignment_id)
  WHERE reinspection_case_id IS NOT NULL AND state NOT IN ('VOID','QA_APPROVED');
DROP INDEX one_active_task_item;
ALTER INDEX one_original_active_task_item RENAME TO one_active_task_item;

CREATE INDEX report_reinspection_source ON report_reinspection_tasks(source_task_id);
CREATE FUNCTION immutable_reinspection_origin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Reinspection provenance cannot be changed or deleted' USING ERRCODE='55000';
END $$;
CREATE TRIGGER report_reinspection_origin_sealed BEFORE UPDATE OR DELETE ON report_reinspection_tasks
  FOR EACH ROW EXECUTE FUNCTION immutable_reinspection_origin();

-- Reject an accidental cross-case, cross-sample or unrelated point assignment
-- even when a caller bypasses the regular compiler.
CREATE FUNCTION require_reinspection_origin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM report_correction_cases c
    JOIN report_business_reports br ON br.id=c.business_report_id AND br.org_id=c.org_id AND br.order_id=c.order_id
    JOIN report_publish_releases r ON r.id=c.affected_release_id AND r.business_report_id=br.id
      AND r.order_id=br.order_id AND r.org_id=c.org_id
    JOIN report_fact_versions f ON f.id=c.affected_fact_version_id AND f.id=r.fact_version_id AND f.business_report_id=br.id
      AND f.org_id=c.org_id AND f.fact_hash=r.fact_hash
    JOIN inspection_tasks src ON src.id=NEW.source_task_id AND src.order_line_id=br.order_line_id
      AND (br.compiled_batch_id IS NULL OR br.compiled_batch_id=src.compiled_batch_id)
    JOIN inspection_tasks t ON t.id=NEW.task_id AND t.order_line_id=src.order_line_id
      AND t.template_version_id=src.template_version_id AND t.warehouse_id=src.warehouse_id
      AND t.compiled_batch_id IS NOT DISTINCT FROM src.compiled_batch_id
      AND src.reinspection_case_id IS NULL AND t.reinspection_case_id=c.id
      AND t.assignment_id=src.assignment_id AND t.state='READY' AND t.assignee_id IS NULL
    JOIN order_line_item_links a ON a.id=NEW.source_assignment_id AND a.id=t.assignment_id AND a.org_id=br.org_id
      AND a.order_line_id=br.order_line_id AND a.unlinked_at IS NULL AND a.linked_at<=r.published_at
    JOIN warehouse_items w ON w.id=NEW.warehouse_item_id AND w.id=a.item_id AND w.org_id=br.org_id
    LEFT JOIN storage_locations sl ON sl.id=w.location_id
    LEFT JOIN packages pkg ON pkg.id=w.package_id AND pkg.org_id=w.org_id
    JOIN receivable_obligations ro ON ro.id=c.rework_obligation_id AND ro.order_id=br.order_id AND ro.org_id=br.org_id
      AND ro.source_ref_type='report_correction' AND ro.source_ref_id=c.id::text AND ro.rework_zero_fee
      AND ro.amount_cents=0 AND ro.state='paid' AND ro.purpose='customer_reinspection'
    WHERE c.id=NEW.correction_case_id AND c.status='reinspection_in_progress' AND c.responsibility='platform_error'
      AND c.opened_by<>NEW.authorized_by AND src.state='QA_APPROVED'
      AND w.custody_state IN ('received','stored') AND w.id=ANY(c.frozen_item_ids)
      AND COALESCE(sl.warehouse_id,pkg.warehouse_id)=t.warehouse_id
      AND f.facts->'tasks' @> jsonb_build_array(jsonb_build_object('id',src.id,'warehouse_item_id',w.id))
      AND f.facts->'inspection_results' @> NEW.points
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.points) p WHERE NOT EXISTS (
        SELECT 1 FROM inspection_results ir WHERE ir.id::text=p->>'id' AND ir.task_id=src.id
          AND ir.task_id::text=p->>'task_id' AND ir.item_key=p->>'item_key' AND ir.unit=p->>'unit'
          AND length(ir.component) BETWEEN 1 AND 64 AND ir.component=p->>'component' AND ir.method=p->>'method' AND ir.typed_value=p->'typed_value'
          AND ir.status='RECORDED' AND jsonb_typeof(ir.typed_value)='number'))
  ) THEN
    RAISE EXCEPTION 'Unverified reinspection scope' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER report_reinspection_origin_check BEFORE INSERT ON report_reinspection_tasks
  FOR EACH ROW EXECUTE FUNCTION require_reinspection_origin();

CREATE FUNCTION retain_reinspection_purpose() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.reinspection_case_id IS DISTINCT FROM OLD.reinspection_case_id OR
     (OLD.reinspection_case_id IS NOT NULL AND
      (NEW.assignment_id,NEW.warehouse_id,NEW.template_version_id,NEW.order_line_id,NEW.compiled_batch_id)
      IS DISTINCT FROM
      (OLD.assignment_id,OLD.warehouse_id,OLD.template_version_id,OLD.order_line_id,OLD.compiled_batch_id))
  THEN RAISE EXCEPTION 'Reinspection binding is permanent' USING ERRCODE='55000'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER keep_reinspection_purpose BEFORE UPDATE OF reinspection_case_id,assignment_id,warehouse_id,template_version_id,order_line_id,compiled_batch_id
  ON inspection_tasks FOR EACH ROW EXECUTE FUNCTION retain_reinspection_purpose();
