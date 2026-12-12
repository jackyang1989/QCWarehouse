ALTER TABLE inspection_tasks
  ADD COLUMN carton_package_id uuid REFERENCES packages(id),
  DROP CONSTRAINT inspection_tasks_check,
  ADD CONSTRAINT inspection_tasks_subject_check
    CHECK (num_nonnulls(assignment_id, group_id, carton_package_id) = 1),
  ADD CONSTRAINT inspection_tasks_carton_scope_check
    CHECK (carton_package_id IS NULL OR (
      compiled_batch_id IS NULL AND compiled_modules = ARRAY['M08']::text[]
    ));

CREATE UNIQUE INDEX inspection_tasks_active_carton_idx
  ON inspection_tasks (carton_package_id)
  WHERE carton_package_id IS NOT NULL AND state <> 'VOID';
