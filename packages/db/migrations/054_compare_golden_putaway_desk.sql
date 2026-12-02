-- PKG-7 Wave 46 (TASK-216 · E483–E488): Comparison & Golden Sample Field Desk,
-- Vault Sealing & Callout Locks, Bin Capacity/Weight Conservation & Putaway Workbench.
-- Strictly additive migration; historical migrations 001–053 remain untouched.

-- 1. Comparison Group Same-Condition Comparability Assessment (PAGE-H18)
CREATE TABLE IF NOT EXISTS comparison_assessments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL UNIQUE REFERENCES inspection_tasks(id) ON DELETE RESTRICT,
  group_id uuid NOT NULL REFERENCES inspection_groups(id) ON DELETE RESTRICT,
  org_id uuid NOT NULL REFERENCES organizations(id),
  order_id uuid NOT NULL,
  warehouse_id uuid REFERENCES warehouses(id),

  same_lighting boolean NOT NULL DEFAULT false,
  same_table_surface boolean NOT NULL DEFAULT false,
  same_tape_calibration boolean NOT NULL DEFAULT false,
  same_category_verified boolean NOT NULL DEFAULT false,
  size_variance_mode text NOT NULL DEFAULT 'same_size' CHECK (
    size_variance_mode IN ('same_size', 'cross_size_natural_variance_noted', 'blocked_incomparable')
  ),
  comparability_status text NOT NULL DEFAULT 'pending' CHECK (
    comparability_status IN ('pending', 'comparable', 'comparable_with_size_note', 'incomparable_blocked')
  ),
  incomparability_reason text,
  member_count_expected int NOT NULL CHECK (member_count_expected >= 1),
  member_count_ready int NOT NULL CHECK (member_count_ready >= 0),
  notes_zh text,
  notes_en text,

  assessed_by uuid NOT NULL REFERENCES users(id),
  assessed_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  FOREIGN KEY (order_id, org_id) REFERENCES orders(id, org_id)
);

CREATE INDEX IF NOT EXISTS idx_comp_assess_group
  ON comparison_assessments (group_id, comparability_status);

-- 2. Side-by-Side Comparison Frame & Visual Diff Evidence Ledger
CREATE TABLE IF NOT EXISTS comparison_side_by_side_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL REFERENCES inspection_tasks(id) ON DELETE RESTRICT,
  group_id uuid NOT NULL REFERENCES inspection_groups(id) ON DELETE RESTRICT,
  org_id uuid NOT NULL REFERENCES organizations(id),
  media_asset_id uuid NOT NULL REFERENCES media_assets(id) ON DELETE RESTRICT,
  member_item_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],
  check_key text,
  diff_summary_zh text NOT NULL CHECK (char_length(trim(diff_summary_zh)) >= 2),
  diff_summary_en text,
  severity text NOT NULL DEFAULT 'attention' CHECK (severity IN ('attention', 'material_issue', 'uncertain')),
  recorded_by uuid NOT NULL REFERENCES users(id),
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_comp_ev_task
  ON comparison_side_by_side_evidence (task_id, recorded_at DESC);

-- 3. Golden Sample Field Candidate, QA Approval, Vault Seal & Callout Lock Ledger (TASK-228A aligned)
CREATE TABLE IF NOT EXISTS golden_sample_benchmarks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  benchmark_code text NOT NULL UNIQUE,
  org_id uuid NOT NULL REFERENCES organizations(id),
  item_id uuid NOT NULL REFERENCES warehouse_items(id) ON DELETE RESTRICT,
  reference_sample_id uuid REFERENCES reference_samples(id),
  order_id uuid,
  task_id uuid REFERENCES inspection_tasks(id),
  warehouse_id uuid REFERENCES warehouses(id),
  vault_location_id uuid REFERENCES storage_locations(id),
  category_slug text NOT NULL,
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),

  state text NOT NULL DEFAULT 'candidate' CHECK (
    state IN ('candidate', 'qa_approved', 'sealed', 'contract_pending_payment', 'active', 'frozen', 'expired', 'retired', 'retrieved')
  ),
  seal_code text UNIQUE,
  seal_photo_media_id uuid REFERENCES media_assets(id),
  archived_measurement_spec_hash text NOT NULL,
  measurement_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,

  proposed_by uuid NOT NULL REFERENCES users(id),
  proposed_at timestamptz NOT NULL DEFAULT now(),
  qa_approved_by uuid REFERENCES users(id),
  qa_approved_at timestamptz,
  sealed_by uuid REFERENCES users(id),
  sealed_at timestamptz,

  custody_contract_id text,
  custody_receivable_settled boolean NOT NULL DEFAULT false,
  expires_at timestamptz,
  frozen_reason text,
  active_callout_task_id uuid REFERENCES inspection_tasks(id),
  active_callout_at timestamptz,

  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  UNIQUE (item_id, version),
  CONSTRAINT golden_benchmarks_sod_qa CHECK (qa_approved_by IS NULL OR qa_approved_by <> proposed_by)
);

CREATE INDEX IF NOT EXISTS idx_gsb_org_state
  ON golden_sample_benchmarks (org_id, state, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_gsb_warehouse_vault
  ON golden_sample_benchmarks (warehouse_id, vault_location_id, state);

CREATE OR REPLACE FUNCTION guard_golden_sample_benchmarks_protect()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'golden_sample_benchmarks rows are audit-retained and cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.benchmark_code IS DISTINCT FROM OLD.benchmark_code
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.item_id IS DISTINCT FROM OLD.item_id
     OR NEW.category_slug IS DISTINCT FROM OLD.category_slug
     OR NEW.version IS DISTINCT FROM OLD.version
     OR NEW.archived_measurement_spec_hash IS DISTINCT FROM OLD.archived_measurement_spec_hash
     OR NEW.measurement_snapshot IS DISTINCT FROM OLD.measurement_snapshot
     OR NEW.proposed_by IS DISTINCT FROM OLD.proposed_by
     OR NEW.proposed_at IS DISTINCT FROM OLD.proposed_at THEN
    RAISE EXCEPTION 'Frozen benchmark identity and measurement snapshot cannot be mutated'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.qa_approved_at IS NOT NULL THEN
    IF NEW.qa_approved_by IS DISTINCT FROM OLD.qa_approved_by
       OR NEW.qa_approved_at IS DISTINCT FROM OLD.qa_approved_at THEN
      RAISE EXCEPTION 'QA approval attribution on golden_sample_benchmarks cannot be altered'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF OLD.sealed_at IS NOT NULL THEN
    IF NEW.sealed_by IS DISTINCT FROM OLD.sealed_by
       OR NEW.sealed_at IS DISTINCT FROM OLD.sealed_at
       OR NEW.seal_photo_media_id IS DISTINCT FROM OLD.seal_photo_media_id THEN
      RAISE EXCEPTION 'Initial vault seal attribution and evidence on golden_sample_benchmarks are immutable'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF NEW.state = 'active'
     AND (NEW.custody_receivable_settled IS DISTINCT FROM true OR NULLIF(trim(COALESCE(NEW.custody_contract_id, '')), '') IS NULL) THEN
    RAISE EXCEPTION 'Golden sample benchmark cannot enter active state without settled custody contract'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_golden_sample_benchmarks_protect ON golden_sample_benchmarks;
CREATE TRIGGER trg_golden_sample_benchmarks_protect
  BEFORE UPDATE OR DELETE ON golden_sample_benchmarks
  FOR EACH ROW EXECUTE FUNCTION guard_golden_sample_benchmarks_protect();

-- 4. Append-Only Golden Sample Vault Callout & Reseal Audit Events
CREATE TABLE IF NOT EXISTS golden_sample_callout_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  benchmark_id uuid NOT NULL REFERENCES golden_sample_benchmarks(id) ON DELETE RESTRICT,
  org_id uuid NOT NULL REFERENCES organizations(id),
  warehouse_id uuid REFERENCES warehouses(id),
  task_id uuid REFERENCES inspection_tasks(id),
  event_type text NOT NULL CHECK (
    event_type IN ('callout_checked_out', 'seal_verified', 'resealed_to_vault', 'anomaly_frozen')
  ),
  seal_code_before text,
  seal_code_after text,
  vault_location_id uuid REFERENCES storage_locations(id),
  evidence_media_id uuid REFERENCES media_assets(id),
  note text,
  actor_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gsce_benchmark_time
  ON golden_sample_callout_events (benchmark_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_golden_callout_events_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'golden_sample_callout_events is append-only and cannot be updated or deleted'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_golden_callout_events_immutable ON golden_sample_callout_events;
CREATE TRIGGER trg_golden_callout_events_immutable
  BEFORE UPDATE OR DELETE ON golden_sample_callout_events
  FOR EACH ROW EXECUTE FUNCTION guard_golden_callout_events_immutable();

-- 5. Additive Physical Weight & Container Conservation Columns on warehouse_items
ALTER TABLE warehouse_items
  ADD COLUMN IF NOT EXISTS measured_weight_g int CHECK (measured_weight_g IS NULL OR measured_weight_g > 0),
  ADD COLUMN IF NOT EXISTS container_id uuid REFERENCES warehouse_containers(id);

CREATE INDEX IF NOT EXISTS idx_wi_container
  ON warehouse_items (container_id)
  WHERE container_id IS NOT NULL;
