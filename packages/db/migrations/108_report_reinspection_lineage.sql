-- A correction is a visit to one authorised item. The original group task,
-- every preceding visit, the report and the ordinary assignment stay immutable.
-- rt.source_task_id is the root; each sealed points[].task_id/id is the exact
-- predecessor in the disputed publication, not necessarily the root result.
CREATE FUNCTION report_reinspection_sources(p_case uuid,p_unit uuid)
RETURNS TABLE(root_id uuid,assignment_id uuid,warehouse_id uuid,points jsonb,modules text[])
LANGUAGE sql STABLE AS $$
  WITH sources AS (
    SELECT src.id root_id,a.id assignment_id,src.warehouse_id,
      CASE WHEN src.group_id IS NULL THEN src.compiled_modules
        ELSE ARRAY(SELECT m FROM unnest(src.compiled_modules) m WHERE m=ANY(spi.assigned_modules)) END modules,
      p,ir.id result_id
    FROM report_correction_cases c
    JOIN report_business_reports br ON br.id=c.business_report_id AND br.org_id=c.org_id AND br.order_id=c.order_id
    JOIN orders o ON o.id=br.order_id AND o.org_id=br.org_id AND o.paid_at IS NOT NULL
    JOIN report_publish_releases rel ON rel.id=c.affected_release_id AND rel.business_report_id=br.id
      AND rel.order_id=c.order_id AND rel.org_id=c.org_id
    JOIN report_fact_versions f ON f.id=rel.fact_version_id AND f.id=c.affected_fact_version_id
      AND f.business_report_id=br.id AND f.org_id=c.org_id AND f.fact_hash=rel.fact_hash
    JOIN order_line_item_links a ON a.order_line_id=br.order_line_id AND a.org_id=c.org_id
      AND a.item_id=p_unit AND a.unlinked_at IS NULL AND a.linked_at<=rel.published_at
    JOIN warehouse_items w ON w.id=a.item_id AND w.org_id=c.org_id
    LEFT JOIN storage_locations sl ON sl.id=w.location_id
    LEFT JOIN packages pkg ON pkg.id=w.package_id AND pkg.org_id=c.org_id
    JOIN inspection_tasks src ON src.order_line_id=br.order_line_id AND src.reinspection_case_id IS NULL
      AND src.state='QA_APPROVED' AND src.warehouse_id=coalesce(sl.warehouse_id,pkg.warehouse_id)
      AND (br.compiled_batch_id IS NULL OR br.compiled_batch_id=src.compiled_batch_id)
    LEFT JOIN inspection_groups g ON g.id=src.group_id AND g.order_line_id=br.order_line_id
    LEFT JOIN compiled_task_batches b ON b.id=src.compiled_batch_id AND b.order_line_id=br.order_line_id
      AND b.org_id=br.org_id AND b.order_id=br.order_id AND b.plan_version_id=src.sampling_plan_version_id
      AND b.service_type=g.purpose AND b.warehouse_id=src.warehouse_id AND b.status<>'cancelled'
    LEFT JOIN sampling_plan_items spi ON spi.plan_version_id=b.plan_version_id AND spi.org_id=b.org_id
      AND spi.assignment_id=a.id AND spi.warehouse_item_id=w.id AND spi.order_line_id=b.order_line_id
      AND spi.selection_role IN ('selected_for_inspection','replacement_in')
    CROSS JOIN LATERAL jsonb_array_elements(f.facts->'inspection_results') p
    LEFT JOIN inspection_results ir ON ir.id::text=p->>'id' AND ir.task_id::text=p->>'task_id'
      AND ir.component=p->>'component' AND ir.item_key=p->>'item_key' AND ir.method=p->>'method'
      AND ir.unit=p->>'unit' AND ir.typed_value=p->'typed_value' AND to_jsonb(ir.attempt)=p->'attempt'
      AND ir.status='RECORDED' AND ir.is_final
      AND ((ir.task_id=src.id AND NOT (p ? 'source_result_id') AND NOT (p ? 'source_task_id')) OR EXISTS (
        -- A projected reading must come from the same root and unit, via a
        -- completed, published amendment. An open case or a sibling is not proof.
        SELECT 1 FROM report_reinspection_tasks prev
        JOIN inspection_tasks visit ON visit.id=prev.task_id AND visit.state='QA_APPROVED'
          AND visit.reinspection_case_id=prev.correction_case_id AND visit.assignment_id=prev.source_assignment_id
        JOIN report_correction_cases prior ON prior.id=prev.correction_case_id AND prior.status='superseded'
          AND prior.org_id=c.org_id AND prior.business_report_id=br.id AND prior.id<>c.id
        JOIN report_publish_releases publication ON publication.id=prior.new_release_id
          AND publication.business_report_id=br.id AND publication.org_id=c.org_id
          AND publication.release_kind='amendment' AND publication.published_at<=rel.published_at
        JOIN report_fact_versions edition ON edition.id=publication.fact_version_id
          AND edition.business_report_id=br.id AND edition.fact_hash=publication.fact_hash AND edition.fact_version<=f.fact_version
        WHERE prev.task_id=ir.task_id AND prev.source_task_id=src.id AND prev.source_assignment_id=a.id
          AND prev.warehouse_item_id=w.id AND p->>'source_task_id'=src.id::text
          AND edition.facts#>>'{reinspection,case_id}'=prior.id::text
          AND edition.facts#>>'{reinspection,source_release_id}'=prior.affected_release_id::text
          AND edition.facts->'inspection_results' @> jsonb_build_array(p)
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(prev.points) old WHERE old->>'id'=p->>'source_result_id'
            AND old->>'item_key'=p->>'item_key' AND old->>'component'=p->>'component'
            AND old->>'method'=p->>'method' AND old->>'unit'=p->>'unit'
            AND (NOT (p ? 'previous_task_id') OR p->>'previous_task_id'=old->>'task_id'))
      ))
    WHERE c.id=p_case AND c.status IN ('reinspection_in_progress','awaiting_qa_revision')
      AND c.responsibility='platform_error' AND w.id=ANY(c.frozen_item_ids)
      AND w.custody_state IN ('stored','received') AND w.identity_state='identified' AND w.condition_state<>'restricted'
      AND (NOT w.label_readback_required OR w.label_readback_verified_at IS NOT NULL)
      AND f.facts->>'report_kind'=br.report_kind AND f.facts#>>'{scope,order_line_id}'=br.order_line_id::text
      AND f.facts#>>'{scope,order_id}'=br.order_id::text AND f.facts#>>'{scope,org_id}'=br.org_id::text
      AND f.facts#>>'{scope,compiled_batch_id}' IS NOT DISTINCT FROM br.compiled_batch_id::text
      AND coalesce(p->>'source_task_id',p->>'task_id')=src.id::text
      AND p->>'status'='RECORDED' AND jsonb_typeof(p->'typed_value')='number'
      AND NOT EXISTS (SELECT 1 FROM report_publish_releases later JOIN report_fact_versions lf ON lf.id=later.fact_version_id
        WHERE later.business_report_id=br.id AND later.release_kind='amendment' AND lf.fact_version>f.fact_version)
      AND NOT EXISTS (SELECT 1 FROM report_release_status_overrides ov WHERE ov.release_id=rel.id AND ov.status='revoked')
      AND ((br.report_kind='product_inspection' AND src.assignment_id=a.id
        AND f.facts->'tasks' @> jsonb_build_array(jsonb_build_object('id',src.id,'warehouse_item_id',w.id)))
       OR (g.id IS NOT NULL AND spi.id IS NOT NULL
        AND src.required_skill_code=(f.facts#>>'{scope,category_slug}') || ':' || g.purpose
        AND f.facts#>>'{scope,warehouse_id}'=src.warehouse_id::text
        AND (f.facts#>>'{scope,service_group_id}' IS NULL OR f.facts#>>'{scope,service_group_id}'=b.service_group_id::text)
        AND p->>'component' IN (w.id::text,w.code)
        AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id=g.id AND gm.order_line_id=br.order_line_id AND gm.assignment_id=a.id)
        AND f.facts->'tasks' @> jsonb_build_array(jsonb_build_object('id',src.id,'group_id',g.id,'warehouse_item_id',null))
        AND f.facts#>>'{sampling_disclosure,plan_version_id}'=b.plan_version_id::text
        AND (f.facts#>'{sampling_disclosure,inspected_item_codes}') ? w.code
        AND NOT (f.facts#>'{sampling_disclosure,uninspected_custody_items}' @> jsonb_build_array(jsonb_build_object('warehouse_item_id',w.id)))
        AND ((br.report_kind='sample_comparison' AND g.purpose='compare'
          AND (f.facts#>'{comparison,group_ids}') ? g.id::text
          AND f.facts#>'{comparison,members}' @> jsonb_build_array(jsonb_build_object('assignment_id',a.id,'item_id',w.id,'item_code',w.code))
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(f.facts#>'{comparison,assessments}') x
            WHERE x->>'task_id'=src.id::text AND x->>'group_id'=g.id::text
              AND x->>'comparability_status' IN ('comparable','comparable_with_size_note')
              AND x @> '{"same_lighting":true,"same_table_surface":true,"same_tape_calibration":true,"same_category_verified":true}')
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(f.facts#>'{comparison,side_by_side_evidence}') e
            WHERE e->>'task_id'=src.id::text AND e->>'group_id'=g.id::text AND (e->'member_item_ids') ? w.id::text
              AND jsonb_array_length(e->'member_item_ids')>=2))
         OR (br.report_kind='golden_sample_matching' AND g.purpose='reference_match'
          AND (f.facts#>'{golden_benchmark,reference_ids}') ? g.reference_id::text
          AND EXISTS (SELECT 1 FROM golden_sample_benchmarks gb
            JOIN reference_samples ref ON ref.id=g.reference_id AND ref.org_id=br.org_id AND ref.item_id=gb.item_id
            JOIN commerce_service_groups sg ON sg.id=b.service_group_id AND sg.org_id=br.org_id
              AND sg.reference_sample_id=g.reference_id AND sg.locked_benchmark_version=gb.version
            WHERE gb.org_id=br.org_id AND gb.reference_sample_id=g.reference_id AND gb.item_id<>w.id
              AND gb.state='active' AND gb.qa_approved_by IS NOT NULL AND gb.sealed_at IS NOT NULL
              AND gb.custody_receivable_settled AND ref.state='active' AND ref.expires_at>now()
              AND (gb.expires_at IS NULL OR gb.expires_at>now())
              AND f.facts#>'{golden_benchmark,benchmarks}' @> jsonb_build_array(jsonb_build_object(
                'id',gb.id,'item_id',gb.item_id,'reference_sample_id',g.reference_id,'version',gb.version,
                'archived_measurement_spec_hash',gb.archived_measurement_spec_hash,'measurement_snapshot',gb.measurement_snapshot))
              AND f.facts#>'{golden_benchmark,locked_benchmarks}' @> jsonb_build_array(jsonb_build_object(
                'benchmark_id',gb.id,'version',gb.version,'archived_measurement_spec_hash',gb.archived_measurement_spec_hash))))
        )))
  )
  SELECT root_id,assignment_id,warehouse_id,jsonb_agg(p ORDER BY p->>'item_key'),modules
    FROM sources GROUP BY root_id,assignment_id,warehouse_id,modules
    HAVING count(*) BETWEEN 1 AND 60 AND count(*)=count(result_id) AND count(*)=count(DISTINCT p->>'item_key')
      AND bool_and(length(p->>'component') BETWEEN 1 AND 40 AND length(p->>'item_key') BETWEEN 1 AND 64
        AND nullif(p->>'unit','') IS NOT NULL AND nullif(p->>'method','') IS NOT NULL);
$$;

-- Keep 107's immutable origin, deferred composite FK and partial uniqueness.
-- Only the member selection changes. Never attach a second task to the group.
CREATE OR REPLACE FUNCTION require_reinspection_origin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM report_correction_cases c
    CROSS JOIN LATERAL report_reinspection_sources(c.id,NEW.warehouse_item_id) origin
    JOIN inspection_tasks src ON src.id=origin.root_id AND src.id=NEW.source_task_id
    JOIN inspection_tasks t ON t.id=NEW.task_id AND t.order_line_id=src.order_line_id
      AND t.template_version_id=src.template_version_id AND t.warehouse_id=src.warehouse_id
      AND t.compiled_batch_id IS NOT DISTINCT FROM src.compiled_batch_id
      AND t.sampling_plan_version_id IS NOT DISTINCT FROM src.sampling_plan_version_id
      AND t.measurement_template_version_id IS NOT DISTINCT FROM src.measurement_template_version_id
      AND t.required_skill_code IS NOT DISTINCT FROM src.required_skill_code
      AND t.required_device_roles IS NOT DISTINCT FROM src.required_device_roles
      AND t.calibration_verified IS NOT DISTINCT FROM src.calibration_verified
      AND t.reinspection_case_id=c.id AND t.assignment_id=origin.assignment_id AND t.group_id IS NULL
      AND t.state='READY' AND t.assignee_id IS NULL
      AND t.compiled_modules=ARRAY(SELECT m FROM unnest(origin.modules) m WHERE m IN ('M02','M05','measurements'))
    JOIN receivable_obligations ro ON ro.id=c.rework_obligation_id AND ro.order_id=c.order_id AND ro.org_id=c.org_id
      AND ro.source_ref_type='report_correction' AND ro.source_ref_id=c.id::text AND ro.rework_zero_fee
      AND ro.amount_cents=0 AND ro.state='paid' AND ro.purpose='customer_reinspection'
      AND ro.free_authorization->>'kind'='platform_rework_zero_fee'
    WHERE c.id=NEW.correction_case_id AND c.status='reinspection_in_progress'
      AND origin.assignment_id=NEW.source_assignment_id AND origin.points=NEW.points AND c.opened_by<>NEW.authorized_by
  ) THEN
    RAISE EXCEPTION 'Unverified reinspection scope' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
