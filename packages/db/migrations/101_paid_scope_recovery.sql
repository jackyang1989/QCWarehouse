-- TASK-204/205/210/217: add evidence; never change paid snapshots or report history.
CREATE TABLE paid_scope_recovery_events (
  event_no bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  order_id uuid NOT NULL,
  order_line_id uuid NOT NULL,
  service_group_id uuid NOT NULL,
  task_id uuid NOT NULL REFERENCES inspection_tasks(id),
  warehouse_id uuid REFERENCES warehouses(id),
  module_code text NOT NULL CHECK (module_code IN ('M02','M10')),
  previous_id uuid UNIQUE REFERENCES paid_scope_recovery_events(id),
  action text NOT NULL CHECK (action IN ('propose','approve','reject','withdraw','revoke','escalate')),
  actor_id uuid NOT NULL REFERENCES users(id),
  note text NOT NULL CHECK (char_length(trim(note)) BETWEEN 4 AND 1000),
  evidence_hash text NOT NULL CHECK (evidence_hash ~ '^[a-f0-9]{64}$'),
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence)='object'),
  exception_id uuid REFERENCES inspection_task_exceptions(id),
  ticket_id uuid REFERENCES tickets(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (order_id,org_id) REFERENCES orders(id,org_id),
  FOREIGN KEY (order_line_id,org_id) REFERENCES order_lines(id,org_id),
  FOREIGN KEY (service_group_id,org_id) REFERENCES commerce_service_groups(id,org_id),
  CHECK ((action='escalate') = (exception_id IS NOT NULL AND ticket_id IS NOT NULL)),
  CHECK (action NOT IN ('propose','approve') OR evidence ? 'scope')
);
CREATE UNIQUE INDEX paid_scope_recovery_root ON paid_scope_recovery_events(order_line_id,module_code) WHERE previous_id IS NULL;
CREATE INDEX paid_scope_recovery_history ON paid_scope_recovery_events(order_line_id,module_code,event_no DESC);
CREATE TRIGGER immutable_paid_scope_recovery BEFORE UPDATE OR DELETE ON paid_scope_recovery_events
  FOR EACH ROW EXECUTE FUNCTION reject_history_write();

CREATE FUNCTION check_paid_scope_recovery_chain() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prev paid_scope_recovery_events%ROWTYPE;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM inspection_tasks t JOIN order_lines l ON l.id=t.order_line_id
    JOIN orders o ON o.id=l.order_id AND o.org_id=l.org_id
    JOIN commerce_service_groups g ON g.org_id=l.org_id AND g.id::text=l.attributes->>'service_group_id'
       AND g.cart_id=o.commerce_cart_id AND g.converted_order_id=o.id
    WHERE t.id=NEW.task_id AND l.id=NEW.order_line_id AND l.org_id=NEW.org_id AND o.id=NEW.order_id
      AND g.id=NEW.service_group_id AND NEW.module_code=ANY(t.compiled_modules)
      AND t.state<>'VOID' AND o.paid_at IS NOT NULL
  ) THEN RAISE EXCEPTION 'Invalid paid scope origin' USING ERRCODE='23514'; END IF;
  IF NEW.previous_id IS NOT NULL THEN
    SELECT * INTO STRICT prev FROM paid_scope_recovery_events WHERE id=NEW.previous_id;
    IF prev.order_line_id<>NEW.order_line_id OR prev.module_code<>NEW.module_code OR prev.service_group_id<>NEW.service_group_id
      OR prev.order_id<>NEW.order_id OR prev.org_id<>NEW.org_id THEN
      RAISE EXCEPTION 'Cross-scope recovery decision' USING ERRCODE='23514';
    END IF;
  END IF;
  IF NEW.action IN ('approve','reject','withdraw','revoke') THEN
    IF NEW.previous_id IS NULL OR (NEW.action='revoke' AND prev.action<>'approve') OR
        (NEW.action<>'revoke' AND prev.action<>'propose') OR NEW.evidence IS DISTINCT FROM prev.evidence OR
        NEW.evidence_hash<>prev.evidence_hash OR prev.task_id<>NEW.task_id OR prev.warehouse_id IS DISTINCT FROM NEW.warehouse_id
        OR (NEW.action IN ('approve','reject') AND NEW.actor_id=prev.actor_id)
        OR (NEW.action='withdraw' AND NEW.actor_id<>prev.actor_id) THEN
      RAISE EXCEPTION 'Invalid paid scope review transition' USING ERRCODE='23514';
    END IF;
  ELSIF prev.action IN ('propose','approve') THEN
    RAISE EXCEPTION 'Finish the outstanding scope decision first' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER validate_paid_scope_recovery BEFORE INSERT ON paid_scope_recovery_events
  FOR EACH ROW EXECUTE FUNCTION check_paid_scope_recovery_chain();
