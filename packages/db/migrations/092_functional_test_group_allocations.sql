ALTER TABLE sampling_plan_items ADD COLUMN functional_test_groups integer[] NOT NULL DEFAULT '{}';
ALTER TABLE inspection_tasks ADD COLUMN functional_test_groups integer[] NOT NULL DEFAULT '{}';

ALTER TABLE sampling_plan_items ADD CONSTRAINT sampling_functional_test_groups_valid CHECK (
  array_position(functional_test_groups, NULL) IS NULL AND 0 < ALL(functional_test_groups)
);
ALTER TABLE inspection_tasks ADD CONSTRAINT inspection_functional_test_groups_valid CHECK (
  array_position(functional_test_groups, NULL) IS NULL AND 0 < ALL(functional_test_groups)
);
