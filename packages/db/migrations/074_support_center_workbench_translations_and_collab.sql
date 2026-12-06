-- PKG-10 Wave 69 (TASK-232 · E586–E591 · 专业异步客服中心)
-- Additive schema for Three-Pane Support Workbench, Taxonomy & Quick Replies,
-- Bidirectional Ticket Message Translations with High-Risk Freeze & Immutability,
-- Internal Collaboration Tasks, Ticket Drafts, Append-Only Merges & Lifecycle Audit.
-- Zero modifications to historical 001–073 migrations or existing contracts.

ALTER TABLE tickets
  ADD COLUMN IF NOT EXISTS priority text NOT NULL DEFAULT 'normal'
    CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  ADD COLUMN IF NOT EXISTS support_team text NOT NULL DEFAULT 'customer_support'
    CHECK (support_team IN ('customer_support', 'warehouse_ops', 'qc_qa', 'logistics_billing', 'finance', 'super_admin')),
  ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES warehouses(id),
  ADD COLUMN IF NOT EXISTS waiting_reason text
    CHECK (waiting_reason IS NULL OR char_length(waiting_reason) <= 200),
  ADD COLUMN IF NOT EXISTS next_follow_up_at timestamptz,
  ADD COLUMN IF NOT EXISTS escalation_user_id uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS first_human_reply_at timestamptz,
  ADD COLUMN IF NOT EXISTS reopen_count integer NOT NULL DEFAULT 0 CHECK (reopen_count >= 0),
  ADD COLUMN IF NOT EXISTS closed_at timestamptz,
  ADD COLUMN IF NOT EXISTS closed_reason text CHECK (closed_reason IS NULL OR char_length(closed_reason) <= 500),
  ADD COLUMN IF NOT EXISTS merged_into_ticket_id uuid REFERENCES tickets(id),
  ADD COLUMN IF NOT EXISTS merged_at timestamptz,
  ADD COLUMN IF NOT EXISTS merged_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS external_contact_channel text
    CHECK (external_contact_channel IS NULL OR external_contact_channel IN ('portal', 'public_inquiry', 'email_manual', 'whatsapp_manual', 'system_exception', 'staff_proactive')),
  ADD COLUMN IF NOT EXISTS external_reference text
    CHECK (external_reference IS NULL OR char_length(external_reference) <= 160),
  ADD COLUMN IF NOT EXISTS actual_communicated_at timestamptz,
  ADD COLUMN IF NOT EXISTS actual_communicated_at_unknown boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS taxonomy_code text,
  ADD CONSTRAINT tickets_merged_self_chk CHECK (merged_into_ticket_id IS NULL OR merged_into_ticket_id <> id);

CREATE INDEX IF NOT EXISTS idx_tickets_state_priority_due
  ON tickets (state, priority, next_action_at);

CREATE INDEX IF NOT EXISTS idx_tickets_assignee_state
  ON tickets (assignee_id, state)
  WHERE assignee_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tickets_merged_target
  ON tickets (merged_into_ticket_id)
  WHERE merged_into_ticket_id IS NOT NULL;

ALTER TABLE ticket_events
  ADD COLUMN IF NOT EXISTS visibility text NOT NULL DEFAULT 'public'
    CHECK (visibility IN ('public', 'internal')),
  ADD COLUMN IF NOT EXISTS source_channel text NOT NULL DEFAULT 'portal'
    CHECK (source_channel IN ('portal', 'email_manual', 'whatsapp_manual', 'system', 'staff_portal')),
  ADD COLUMN IF NOT EXISTS actual_communicated_at timestamptz,
  ADD COLUMN IF NOT EXISTS actual_communicated_at_unknown boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS external_reference text
    CHECK (external_reference IS NULL OR char_length(external_reference) <= 160),
  ADD COLUMN IF NOT EXISTS delivered_locale text
    CHECK (delivered_locale IS NULL OR delivered_locale IN ('en-US', 'zh-CN')),
  ADD COLUMN IF NOT EXISTS delivered_body_snapshot text,
  ADD COLUMN IF NOT EXISTS high_risk_flags text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS translation_confirmed_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS translation_confirmed_at timestamptz;

UPDATE ticket_events
SET visibility = 'internal'
WHERE kind IN ('internal_note', 'state_change') AND visibility <> 'internal';

CREATE TABLE support_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9_]{2,48}$'),
  legacy_category text NOT NULL CHECK (
    legacy_category IN (
      'identity_unclear', 'receipt_mismatch', 'measurement_dispute', 'return_info_incomplete',
      'damage_or_loss', 'payment_refund', 'privacy_share', 'non_standard_quote',
      'recovery', 'delivery_issue', 'tracking_exception', 'disposal'
    )
  ),
  name_en text NOT NULL CHECK (char_length(name_en) >= 2 AND char_length(name_en) <= 80),
  name_zh text NOT NULL CHECK (char_length(name_zh) >= 2 AND char_length(name_zh) <= 80),
  default_team text NOT NULL DEFAULT 'customer_support'
    CHECK (default_team IN ('customer_support', 'warehouse_ops', 'qc_qa', 'logistics_billing', 'finance', 'super_admin')),
  default_priority text NOT NULL DEFAULT 'normal' CHECK (default_priority IN ('low', 'normal', 'high', 'urgent')),
  response_sla_minutes integer NOT NULL DEFAULT 1440 CHECK (response_sla_minutes BETWEEN 15 AND 43200),
  sort_order integer NOT NULL DEFAULT 100,
  enabled boolean NOT NULL DEFAULT true,
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO support_categories (
  code, legacy_category, name_en, name_zh, default_team, default_priority, response_sla_minutes, sort_order
) VALUES
  ('presales', 'non_standard_quote', 'Pre-Sales & Quotes', '售前（服务/价格/交期）', 'customer_support', 'normal', 1440, 10),
  ('order_change', 'non_standard_quote', 'Order Modification & Cancellation', '订单（修改/取消/追加）', 'customer_support', 'normal', 720, 20),
  ('receiving_exception', 'receipt_mismatch', 'Receiving, Shortages & Misshipments', '收货（未知/错货/缺件/破损）', 'warehouse_ops', 'high', 480, 30),
  ('inspection_retest', 'measurement_dispute', 'Inspection, Defects & Retest', '质检（尺寸/缺陷/复测/补拍）', 'qc_qa', 'high', 480, 40),
  ('report_revision', 'measurement_dispute', 'Report Clarification & Revision', '报告（解释/下载/修订）', 'qc_qa', 'high', 480, 50),
  ('storage_golden', 'disposal', 'Storage Clocks & Golden Samples', '仓储（期限/确认样）', 'warehouse_ops', 'normal', 1440, 60),
  ('logistics_shipping', 'delivery_issue', 'Logistics, Packing & Freight', '物流（地址/运费/异常）', 'logistics_billing', 'normal', 720, 70),
  ('billing_refund', 'payment_refund', 'Billing, Payments & Refunds', '财务（账单/支付/退款）', 'finance', 'high', 480, 80),
  ('account_security', 'recovery', 'Account Login, Security & Recovery', '账户（登录/安全/恢复）', 'super_admin', 'urgent', 240, 90),
  ('complaint_feedback', 'damage_or_loss', 'Complaints & Service Feedback', '投诉及建议', 'customer_support', 'urgent', 240, 100)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE support_quick_replies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL CHECK (code ~ '^[A-Z0-9._-]{3,48}$'),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  category_code text REFERENCES support_categories(code),
  title_en text NOT NULL CHECK (char_length(title_en) >= 2 AND char_length(title_en) <= 120),
  title_zh text NOT NULL CHECK (char_length(title_zh) >= 2 AND char_length(title_zh) <= 120),
  body_en text NOT NULL CHECK (char_length(body_en) >= 4 AND char_length(body_en) <= 2000),
  body_zh text NOT NULL CHECK (char_length(body_zh) >= 4 AND char_length(body_zh) <= 2000),
  variables jsonb NOT NULL DEFAULT '[]'::jsonb,
  high_risk boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (code, version)
);

INSERT INTO support_quick_replies (
  code, version, category_code, title_en, title_zh, body_en, body_zh, variables, high_risk, enabled
) VALUES
  (
    'QR.INSPECTION.RETEST_STARTED', 1, 'inspection_retest',
    'Measurement Retest Initiated', '测量复测已安排',
    'We verified your report feedback for {order_no} and initiated a physical warehouse retest. We will publish an audited report revision once independent QA verifies the updated measurements.',
    '我们已核实您关于订单 {order_no} 的质检反馈并下发仓库实物复测任务。复测经独立 QA 复核后将发布正式修订报告并通知您。',
    '["order_no"]'::jsonb, true, true
  ),
  (
    'QR.ORDER.OUTBOUND_RETEST_LIMIT', 1, 'inspection_retest',
    'Items Dispatched — Retest Unavailable', '实物已出库无法物理复测',
    'Items on order {order_no} have already left our warehouse under carrier handover. Physical re-measurement is no longer possible, and we will assist based on archived evidence photos and records.',
    '订单 {order_no} 对应实物已完成出库交接，无法进行在库实物复测。我们将基于已归档的现场照片与检验记录协助处理您的诉求。',
    '["order_no"]'::jsonb, true, true
  ),
  (
    'QR.BILLING.REFUND_ESCALATED', 1, 'billing_refund',
    'Refund Request Forwarded to Finance', '退款申请已转交财务审核',
    'Your refund request on {order_no} ({case_no}) has been submitted to Finance for original-merchant verification. Actual settlement is confirmed only after payment processor confirmation.',
    '订单 {order_no}（工单 {case_no}）的退款申请已正式提交财务复核，将严格按原支付商户路径退回，并以渠道最终回执为准。',
    '["order_no","case_no"]'::jsonb, true, true
  ),
  (
    'QR.RECEIVING.PARCEL_CHECKED', 1, 'receiving_exception',
    'Warehouse Receiving Check Update', '仓库收货核验进展同步',
    'Our warehouse team checked parcel records for {case_no}. Please confirm the discrepancy option in your customer portal or reply with any seller tracking proof.',
    '仓库团队已完成工单 {case_no} 关联包裹核验。请在客户门户选择后续差异处理方式，或补充卖家发货凭证以便进一步跟进。',
    '["case_no"]'::jsonb, false, true
  ),
  (
    'QR.GENERAL.FOLLOW_UP', 1, 'presales',
    'Support Case Follow-Up', '客服工单进度跟进',
    'Thank you for contacting QC Warehouse support regarding {case_no}. Our team is actively reviewing your request and will post the next update shortly.',
    '感谢联系 QC Warehouse 客服团队（工单 {case_no}），我们正在核查您的问题并会尽快更新处理结果。',
    '["case_no"]'::jsonb, false, true
  ),
  (
    'QR.CASE.RESOLVED_CONFIRM', 1, 'complaint_feedback',
    'Resolution Summary & Confirmation', '处理完结确认提醒',
    'Case {case_no} has been resolved as outlined above. If anything still needs attention, please reopen this case or submit a follow-up.',
    '工单 {case_no} 已按上述说明完成处理。如仍有疑问，您可以直接点击重开或继续回复我们。',
    '["case_no"]'::jsonb, false, true
  )
ON CONFLICT (code, version) DO NOTHING;

CREATE TABLE ticket_message_translations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_event_id uuid NOT NULL REFERENCES ticket_events(id) ON DELETE RESTRICT,
  ticket_id uuid NOT NULL REFERENCES tickets(id) ON DELETE RESTRICT,
  org_id uuid REFERENCES organizations(id),
  direction text NOT NULL CHECK (direction IN ('inbound_customer', 'outbound_staff')),
  source_locale text NOT NULL CHECK (source_locale IN ('en-US', 'zh-CN')),
  target_locale text NOT NULL CHECK (target_locale IN ('en-US', 'zh-CN')),
  source_text_snapshot text NOT NULL,
  machine_translation text,
  human_revised_translation text,
  effective_translation text,
  translation_status text NOT NULL DEFAULT 'pending' CHECK (
    translation_status IN ('pending', 'machine_ready', 'human_confirmed', 'failed', 'manual_only')
  ),
  ai_job_id uuid REFERENCES ai_translation_jobs(id),
  provider_model text,
  glossary_version text,
  confidence numeric(4, 3),
  high_risk_flags text[] NOT NULL DEFAULT '{}'::text[],
  requires_human_confirmation boolean NOT NULL DEFAULT false,
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz,
  usage_cost_cents integer CHECK (usage_cost_cents IS NULL OR usage_cost_cents >= 0),
  cost_basis text NOT NULL DEFAULT 'unknown' CHECK (
    cost_basis IN ('actual', 'estimated', 'unknown') AND ((cost_basis = 'unknown') = (usage_cost_cents IS NULL))
  ),
  frozen_sent_snapshot text,
  frozen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (ticket_event_id, target_locale)
);

CREATE INDEX idx_ticket_message_translations_ticket
  ON ticket_message_translations (ticket_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_ticket_message_translations()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ticket_message_translations records cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.frozen_at IS NOT NULL THEN
    IF NEW.source_text_snapshot IS DISTINCT FROM OLD.source_text_snapshot
      OR NEW.frozen_sent_snapshot IS DISTINCT FROM OLD.frozen_sent_snapshot
      OR NEW.frozen_at IS DISTINCT FROM OLD.frozen_at
      OR NEW.target_locale IS DISTINCT FROM OLD.target_locale
      OR NEW.human_revised_translation IS DISTINCT FROM OLD.human_revised_translation
      OR NEW.effective_translation IS DISTINCT FROM OLD.effective_translation
      OR NEW.translation_status IS DISTINCT FROM OLD.translation_status
      OR NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by
      OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at
    THEN
      RAISE EXCEPTION 'frozen ticket message translation delivery snapshots are immutable'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_ticket_message_translations_guard
  BEFORE UPDATE OR DELETE ON ticket_message_translations
  FOR EACH ROW
  EXECUTE FUNCTION guard_ticket_message_translations();

CREATE TABLE ticket_collaborations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid NOT NULL REFERENCES tickets(id) ON DELETE RESTRICT,
  org_id uuid REFERENCES organizations(id),
  collab_type text NOT NULL CHECK (
    collab_type IN (
      'reinspection_retest',
      'report_correction',
      'scope_supplement_quote',
      'refund_request',
      'warehouse_verification',
      'outbound_limitation_review',
      'finance_check',
      'general_internal'
    )
  ),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'completed', 'blocked', 'cancelled')),
  title text NOT NULL CHECK (char_length(title) >= 2 AND char_length(title) <= 200),
  instructions text NOT NULL CHECK (char_length(instructions) >= 2 AND char_length(instructions) <= 2000),
  assigned_role text CHECK (assigned_role IS NULL OR assigned_role IN ('receiver', 'inspector', 'reviewer', 'warehouse_admin', 'support', 'finance', 'super_admin')),
  assigned_user_id uuid REFERENCES users(id),
  due_at timestamptz,
  linked_entity_type text,
  linked_entity_id text,
  outcome_summary text CHECK (outcome_summary IS NULL OR char_length(outcome_summary) <= 2000),
  created_by uuid NOT NULL REFERENCES users(id),
  completed_by uuid REFERENCES users(id),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_ticket_collaborations_ticket
  ON ticket_collaborations (ticket_id, created_at DESC);

CREATE TABLE ticket_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  staff_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mode text NOT NULL DEFAULT 'public_reply' CHECK (mode IN ('public_reply', 'internal_note')),
  body text NOT NULL DEFAULT '',
  target_locale text CHECK (target_locale IS NULL OR target_locale IN ('en-US', 'zh-CN')),
  translated_preview text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (ticket_id, staff_user_id)
);

CREATE TABLE ticket_merge_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_ticket_id uuid NOT NULL UNIQUE REFERENCES tickets(id) ON DELETE RESTRICT,
  target_ticket_id uuid NOT NULL REFERENCES tickets(id) ON DELETE RESTRICT,
  org_id uuid NOT NULL REFERENCES organizations(id),
  reason text NOT NULL CHECK (char_length(reason) >= 2 AND char_length(reason) <= 500),
  merged_by uuid NOT NULL REFERENCES users(id),
  merged_at timestamptz NOT NULL DEFAULT now(),
  CHECK (source_ticket_id <> target_ticket_id)
);

CREATE OR REPLACE FUNCTION guard_ticket_merge_links_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'ticket_merge_links are append-only; ticket merge audit rows cannot be updated or deleted'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_ticket_merge_links_append_only
  BEFORE UPDATE OR DELETE ON ticket_merge_links
  FOR EACH ROW
  EXECUTE FUNCTION guard_ticket_merge_links_append_only();

CREATE TABLE ticket_lifecycle_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid NOT NULL REFERENCES tickets(id) ON DELETE RESTRICT,
  event_type text NOT NULL CHECK (char_length(event_type) >= 2 AND char_length(event_type) <= 64),
  actor_id uuid REFERENCES users(id),
  from_state text,
  to_state text,
  from_assignee_id uuid REFERENCES users(id),
  to_assignee_id uuid REFERENCES users(id),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_ticket_lifecycle_history_ticket
  ON ticket_lifecycle_history (ticket_id, created_at ASC);

CREATE OR REPLACE FUNCTION guard_ticket_lifecycle_history_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'ticket_lifecycle_history is append-only; lifecycle history cannot be updated or deleted'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_ticket_lifecycle_history_append_only
  BEFORE UPDATE OR DELETE ON ticket_lifecycle_history
  FOR EACH ROW
  EXECUTE FUNCTION guard_ticket_lifecycle_history_append_only();
