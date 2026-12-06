-- PKG-10 Wave 68 (TASK-231 · E574–E579 · COM/NTF)
-- Notification Automation Rules, Targeted/Scheduled/Broadcast/Correction Campaigns,
-- Opt-In WhatsApp Cloud API Adapter, Webhook Deduplication, and Cost Ledger.
-- Strictly additive migration; historical 001–072 remain untouched.

INSERT INTO integration_providers (
  provider_key, domain, display_name, lifecycle_state, environment, enabled,
  priority, is_primary, is_fallback, requires_icp, compliance_status, config, health_status
) VALUES (
  'whatsapp_cloud',
  'webhook',
  'Meta WhatsApp Cloud API',
  'configured',
  'sandbox',
  false,
  60,
  false,
  false,
  false,
  'pending',
  '{"no_icp_required":true,"external_docs":"https://developers.facebook.com/docs/whatsapp/cloud-api"}'::jsonb,
  'unconfigured'
) ON CONFLICT (provider_key) DO NOTHING;

INSERT INTO notification_templates (
  template_code, locale, version, status, subject_template, body_template, allowed_variables, published_at
) VALUES
  ('billing.payment_reminder', 'en-US', 1, 'published', 'Payment reminder{ref}', 'Outstanding payment notice{ref}. Review and pay safely at {link}.', '["ref","link"]'::jsonb, now()),
  ('billing.payment_reminder', 'zh-CN', 1, 'published', '待付款提醒{ref}', '您有一笔待结清应收账单{ref}。请前往 {link} 核对并安全支付。', '["ref","link"]'::jsonb, now()),
  ('order.inspection_started', 'en-US', 1, 'published', 'Inspection started{ref}', 'Warehouse inspection has started{ref}. Track live milestones at {link}.', '["ref","link"]'::jsonb, now()),
  ('order.inspection_started', 'zh-CN', 1, 'published', '仓库质检已开始{ref}', '您的委托订单{ref}已正式开始检验作业。可前往 {link} 查看实时进度。', '["ref","link"]'::jsonb, now()),
  ('qa.return_rejected', 'en-US', 1, 'published', 'QA review returned task for rework{ref}', 'A task{ref} was returned by independent QA. Open workbench details at {link}.', '["ref","link"]'::jsonb, now()),
  ('qa.return_rejected', 'zh-CN', 1, 'published', '独立 QA 审核退回重检{ref}', '任务{ref}已被独立 QA 退回修改与补充证据，请前往 {link} 处理。', '["ref","link"]'::jsonb, now()),
  ('dispatch.unlocked', 'en-US', 1, 'published', 'Outbound dispatch unlocked{ref}', 'Outbound payment and release gates cleared{ref}. Ready for scan handover at {link}.', '["ref","link"]'::jsonb, now()),
  ('dispatch.unlocked', 'zh-CN', 1, 'published', '出库交接已解锁放行{ref}', '出库账单与门禁已全部核验放行{ref}，可执行逐箱扫码交接，详情 {link}。', '["ref","link"]'::jsonb, now()),
  ('staff.task_assigned', 'en-US', 1, 'published', 'New task assigned{ref}', 'An inspection or warehouse task{ref} has been assigned to your queue. Open {link}.', '["ref","link"]'::jsonb, now()),
  ('staff.task_assigned', 'zh-CN', 1, 'published', '您有新的待执行分派任务{ref}', '您被分派了一项质检或仓内作业任务{ref}，请前往 {link} 及时处理。', '["ref","link"]'::jsonb, now()),
  ('device.critical_fault', 'en-US', 1, 'published', 'Critical device fault alert{ref}', 'A warehouse workstation or capture device reported a critical fault{ref}. Inspect at {link}.', '["ref","link"]'::jsonb, now()),
  ('device.critical_fault', 'zh-CN', 1, 'published', '关键设备异常告警{ref}', '仓库工位或采图设备上报严重故障{ref}，请尽快前往 {link} 排查或切换备用设备。', '["ref","link"]'::jsonb, now()),
  ('system.announcement', 'en-US', 1, 'published', 'Platform service announcement{ref}', 'Important platform notice{ref}. Review full details at {link}.', '["ref","link"]'::jsonb, now()),
  ('system.announcement', 'zh-CN', 1, 'published', '平台服务公告{ref}', '平台重要通知与运营公告{ref}，请前往 {link} 查看全文。', '["ref","link"]'::jsonb, now())
ON CONFLICT (template_code, locale, version) DO NOTHING;

CREATE TABLE notification_automation_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_code text NOT NULL CHECK (rule_code ~ '^[A-Z0-9._-]{3,64}$'),
  event_type text NOT NULL CHECK (char_length(event_type) >= 2 AND char_length(event_type) <= 80),
  version integer NOT NULL CHECK (version >= 1),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'retired')),
  is_mandatory_transactional boolean NOT NULL DEFAULT false,
  audience_resolver text NOT NULL CHECK (
    audience_resolver IN (
      'order_owner_customer',
      'ticket_assignee_staff',
      'support_queue_staff',
      'warehouse_admins_scoped',
      'active_super_admins',
      'target_staff_user',
      'finance_admins'
    )
  ),
  channels text[] NOT NULL CHECK (
    cardinality(channels) >= 1 AND channels <@ ARRAY['in_app', 'email', 'whatsapp']::text[]
  ),
  template_code text NOT NULL CHECK (char_length(template_code) >= 2 AND char_length(template_code) <= 80),
  locale_fallback text NOT NULL DEFAULT 'en-US' CHECK (locale_fallback IN ('en-US', 'zh-CN')),
  delay_minutes integer NOT NULL DEFAULT 0 CHECK (delay_minutes >= 0 AND delay_minutes <= 43200),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts >= 1 AND max_attempts <= 20),
  quiet_hours jsonb NOT NULL DEFAULT '{"enabled":false,"start_hour":22,"end_hour":8,"timezone":"Asia/Shanghai"}'::jsonb,
  merge_window_minutes integer NOT NULL DEFAULT 0 CHECK (merge_window_minutes >= 0 AND merge_window_minutes <= 1440),
  stop_conditions text[] NOT NULL DEFAULT '{}'::text[],
  escalation_role text CHECK (escalation_role IS NULL OR escalation_role IN ('support', 'warehouse_admin', 'finance', 'super_admin')),
  rate_limit_per_hour integer NOT NULL DEFAULT 60 CHECK (rate_limit_per_hour >= 1 AND rate_limit_per_hour <= 10000),
  enabled boolean NOT NULL DEFAULT true,
  note text CHECK (note IS NULL OR char_length(note) <= 500),
  created_by uuid REFERENCES users(id),
  approved_by uuid REFERENCES users(id),
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (rule_code, version),
  CHECK (approved_by IS NULL OR approved_by IS DISTINCT FROM created_by),
  CHECK (NOT (is_mandatory_transactional AND enabled = false)),
  CHECK ((status = 'published') = (published_at IS NOT NULL))
);

CREATE UNIQUE INDEX uq_notification_automation_rules_published
  ON notification_automation_rules (rule_code)
  WHERE status = 'published';

CREATE INDEX idx_notification_automation_rules_event
  ON notification_automation_rules (event_type, status, enabled);

CREATE OR REPLACE FUNCTION guard_notification_automation_rules()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'notification_automation_rules cannot be deleted; retire old versions instead'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1 FROM notification_automation_rules existing
    WHERE existing.rule_code = NEW.rule_code
      AND existing.id IS DISTINCT FROM NEW.id
      AND existing.is_mandatory_transactional = true
  ) THEN
    IF NEW.is_mandatory_transactional = false
      OR NEW.enabled = false
      OR NOT (NEW.channels && ARRAY['in_app', 'email']::text[])
    THEN
      RAISE EXCEPTION 'mandatory notification_automation_rules cannot be disabled, downgraded, or stripped of core channels'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.status = 'published' AND OLD.is_mandatory_transactional = true AND NEW.status <> 'published' THEN
    IF NOT EXISTS (
      SELECT 1 FROM notification_automation_rules replacement
      WHERE replacement.rule_code = OLD.rule_code
        AND replacement.id <> OLD.id
        AND replacement.is_mandatory_transactional = true
        AND replacement.enabled = true
        AND (replacement.channels && ARRAY['in_app', 'email']::text[])
    ) THEN
      RAISE EXCEPTION 'mandatory published notification rule cannot be retired without an enabled mandatory replacement'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.status = 'published' AND NEW.status = 'published' THEN
    IF NEW.event_type IS DISTINCT FROM OLD.event_type
      OR NEW.is_mandatory_transactional IS DISTINCT FROM OLD.is_mandatory_transactional
      OR NEW.audience_resolver IS DISTINCT FROM OLD.audience_resolver
      OR NEW.channels IS DISTINCT FROM OLD.channels
      OR NEW.template_code IS DISTINCT FROM OLD.template_code
      OR NEW.delay_minutes IS DISTINCT FROM OLD.delay_minutes
      OR NEW.stop_conditions IS DISTINCT FROM OLD.stop_conditions
      OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
      OR NEW.enabled IS DISTINCT FROM OLD.enabled
    THEN
      RAISE EXCEPTION 'published notification_automation_rules are immutable; create a new version draft instead'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_notification_automation_rules_guard
  BEFORE INSERT OR UPDATE OR DELETE ON notification_automation_rules
  FOR EACH ROW
  EXECUTE FUNCTION guard_notification_automation_rules();

INSERT INTO notification_automation_rules (
  rule_code, event_type, version, status, is_mandatory_transactional,
  audience_resolver, channels, template_code, locale_fallback,
  delay_minutes, max_attempts, merge_window_minutes, stop_conditions, escalation_role,
  enabled, note, published_at
) VALUES
  (
    'RULE.ACCOUNT.REGISTERED', 'account.registered', 1, 'published', true,
    'order_owner_customer', ARRAY['in_app', 'email'], 'account.registered', 'en-US',
    0, 5, 0, ARRAY[]::text[], NULL,
    true, 'Mandatory welcome & receiving code notice via in_app + transactional email (WhatsApp off by default).', now()
  ),
  (
    'RULE.SECURITY.ALERT', 'account.security_alert', 1, 'published', true,
    'order_owner_customer', ARRAY['in_app', 'email'], 'email.delivery_failed', 'en-US',
    0, 5, 0, ARRAY[]::text[], 'super_admin',
    true, 'Mandatory security & bounce protection alert.', now()
  ),
  (
    'RULE.BILLING.REMINDER_24H', 'billing.payment_reminder', 1, 'published', false,
    'order_owner_customer', ARRAY['in_app', 'email'], 'billing.payment_reminder', 'en-US',
    1440, 3, 60, ARRAY['statement_paid', 'statement_cancelled', 'statement_superseded'], 'support',
    true, '24h follow-up reminder; escalates at 72h to support queue; auto-stops on settlement or cancellation.', now()
  ),
  (
    'RULE.QA.RETURN_REJECTED', 'qa.return_rejected', 1, 'published', true,
    'target_staff_user', ARRAY['in_app', 'email'], 'qa.return_rejected', 'zh-CN',
    0, 5, 0, ARRAY['task_approved'], 'warehouse_admin',
    true, 'Immediate staff alert on QA rejection.', now()
  ),
  (
    'RULE.DISPATCH.UNLOCKED', 'dispatch.unlocked', 1, 'published', true,
    'warehouse_admins_scoped', ARRAY['in_app'], 'dispatch.unlocked', 'zh-CN',
    0, 5, 10, ARRAY['carton_handed_over'], NULL,
    true, 'Warehouse dispatch workbench handover unlock alert.', now()
  )
ON CONFLICT (rule_code, version) DO NOTHING;

CREATE TABLE notification_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_code text NOT NULL UNIQUE CHECK (campaign_code ~ '^CMP-[A-Z0-9-]{4,40}$'),
  source_kind text NOT NULL CHECK (source_kind IN ('manual_targeted', 'group_targeted', 'announcement', 'correction')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'scheduled', 'sending', 'completed', 'partial_failure', 'cancelled')),
  audience_mode text NOT NULL CHECK (
    audience_mode IN ('explicit_users', 'customer_group', 'staff_role_warehouse', 'all_customers', 'all_staff')
  ),
  audience_spec jsonb NOT NULL DEFAULT '{}'::jsonb,
  frozen_recipient_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  channels text[] NOT NULL CHECK (
    cardinality(channels) >= 1 AND channels <@ ARRAY['in_app', 'email', 'whatsapp']::text[]
  ),
  category text NOT NULL DEFAULT 'system' CHECK (category IN ('orders', 'reports', 'parcels', 'billing', 'support', 'security', 'system', 'announcements')),
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  template_code text,
  template_version integer,
  subject_en text NOT NULL CHECK (char_length(subject_en) >= 1 AND char_length(subject_en) <= 240),
  subject_zh text NOT NULL CHECK (char_length(subject_zh) >= 1 AND char_length(subject_zh) <= 240),
  body_en text NOT NULL CHECK (char_length(body_en) >= 1 AND char_length(body_en) <= 4000),
  body_zh text NOT NULL CHECK (char_length(body_zh) >= 1 AND char_length(body_zh) <= 4000),
  entity_type text,
  entity_id text,
  associated_todo_kind text,
  associated_todo_id text,
  scheduled_at timestamptz,
  timezone text NOT NULL DEFAULT 'Asia/Shanghai',
  preview_recipient_count integer NOT NULL DEFAULT 0 CHECK (preview_recipient_count >= 0),
  actual_sent_count integer NOT NULL DEFAULT 0 CHECK (actual_sent_count >= 0),
  skipped_count integer NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
  skipped_reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
  corrects_notification_id uuid REFERENCES notification_masters(id),
  retracted_at timestamptz,
  retracted_by uuid REFERENCES users(id),
  retract_reason text CHECK (retract_reason IS NULL OR char_length(retract_reason) <= 500),
  created_by uuid NOT NULL REFERENCES users(id),
  approved_by uuid REFERENCES users(id),
  cancelled_by uuid REFERENCES users(id),
  cancelled_at timestamptz,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_notification_campaigns_status_sched
  ON notification_campaigns (status, scheduled_at ASC)
  WHERE status = 'scheduled';

CREATE INDEX idx_notification_campaigns_creator
  ON notification_campaigns (created_by, created_at DESC);

CREATE OR REPLACE FUNCTION guard_notification_campaigns()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'notification_campaigns audit rows cannot be deleted'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.status IN ('sending', 'completed', 'partial_failure') THEN
    IF NEW.subject_en IS DISTINCT FROM OLD.subject_en
      OR NEW.subject_zh IS DISTINCT FROM OLD.subject_zh
      OR NEW.body_en IS DISTINCT FROM OLD.body_en
      OR NEW.body_zh IS DISTINCT FROM OLD.body_zh
      OR NEW.frozen_recipient_ids IS DISTINCT FROM OLD.frozen_recipient_ids
      OR NEW.channels IS DISTINCT FROM OLD.channels
      OR NEW.audience_mode IS DISTINCT FROM OLD.audience_mode
      OR NEW.created_by IS DISTINCT FROM OLD.created_by
    THEN
      RAISE EXCEPTION 'published or dispatched notification_campaigns snapshots cannot be altered'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_notification_campaigns_guard
  BEFORE UPDATE OR DELETE ON notification_campaigns
  FOR EACH ROW
  EXECUTE FUNCTION guard_notification_campaigns();

CREATE TABLE customer_whatsapp_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES users(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  e164_phone_ciphertext bytea NOT NULL,
  masked_phone text NOT NULL CHECK (char_length(masked_phone) >= 4 AND char_length(masked_phone) <= 32),
  country_code text NOT NULL CHECK (country_code ~ '^\+[1-9][0-9]{0,3}$'),
  phone_hash text NOT NULL CHECK (phone_hash ~ '^[a-f0-9]{64}$'),
  verification_status text NOT NULL DEFAULT 'unverified' CHECK (
    verification_status IN ('unverified', 'pending', 'verified', 'revoked')
  ),
  consent_status text NOT NULL DEFAULT 'not_granted' CHECK (
    consent_status IN ('not_granted', 'granted', 'withdrawn')
  ),
  consent_purpose text CHECK (consent_purpose IS NULL OR consent_purpose IN ('transactional_alerts', 'order_and_billing', 'support_follow_up')),
  consent_source text CHECK (consent_source IS NULL OR char_length(consent_source) <= 120),
  consent_policy_version text CHECK (consent_policy_version IS NULL OR char_length(consent_policy_version) <= 40),
  consent_granted_at timestamptz,
  consent_withdrawn_at timestamptz,
  last_inbound_message_at timestamptz,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_customer_whatsapp_contacts_org
  ON customer_whatsapp_contacts (org_id, verification_status, consent_status);

CREATE INDEX idx_customer_whatsapp_contacts_hash
  ON customer_whatsapp_contacts (phone_hash);

CREATE TABLE whatsapp_channel_config (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  config_code text NOT NULL UNIQUE CHECK (config_code ~ '^[A-Z0-9_-]{3,40}$'),
  enabled boolean NOT NULL DEFAULT false,
  environment text NOT NULL DEFAULT 'sandbox' CHECK (environment IN ('sandbox', 'live')),
  business_account_id text CHECK (business_account_id IS NULL OR char_length(business_account_id) <= 80),
  phone_number_id text CHECK (phone_number_id IS NULL OR char_length(phone_number_id) <= 80),
  api_version text NOT NULL DEFAULT 'v21.0' CHECK (api_version ~ '^v[0-9]{2}\.[0-9]$'),
  display_phone_masked text CHECK (display_phone_masked IS NULL OR char_length(display_phone_masked) <= 32),
  public_support_contact_enabled boolean NOT NULL DEFAULT false,
  public_support_phone_masked text CHECK (public_support_phone_masked IS NULL OR char_length(public_support_phone_masked) <= 32),
  verification_status text NOT NULL DEFAULT 'unconfigured' CHECK (
    verification_status IN ('unconfigured', 'pending_verification', 'verified', 'suspended')
  ),
  monthly_budget_cents integer CHECK (monthly_budget_cents IS NULL OR monthly_budget_cents >= 0),
  rate_limit_per_minute integer NOT NULL DEFAULT 30 CHECK (rate_limit_per_minute BETWEEN 1 AND 6000),
  docs_url text NOT NULL DEFAULT 'https://developers.facebook.com/docs/whatsapp/cloud-api',
  docs_verified_date date NOT NULL DEFAULT DATE '2026-12-06',
  last_verified_at timestamptz,
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT (enabled AND verification_status <> 'verified'))
);

INSERT INTO whatsapp_channel_config (
  config_code, enabled, environment, api_version, verification_status
) VALUES (
  'WHATSAPP-CLOUD-DEFAULT', false, 'sandbox', 'v21.0', 'unconfigured'
) ON CONFLICT (config_code) DO NOTHING;

CREATE TABLE whatsapp_approved_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_name text NOT NULL CHECK (template_name ~ '^[a-z0-9_]{2,120}$'),
  locale text NOT NULL CHECK (locale IN ('en_US', 'zh_CN', 'en-US', 'zh-CN')),
  category text NOT NULL CHECK (category IN ('UTILITY', 'AUTHENTICATION', 'MARKETING')),
  meta_status text NOT NULL CHECK (meta_status IN ('PENDING', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED')),
  variable_count integer NOT NULL DEFAULT 0 CHECK (variable_count >= 0 AND variable_count <= 20),
  body_preview text NOT NULL CHECK (char_length(body_preview) >= 2 AND char_length(body_preview) <= 1024),
  meta_template_id text,
  last_synced_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (template_name, locale)
);

CREATE TABLE whatsapp_webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_hash text NOT NULL UNIQUE CHECK (event_hash ~ '^[a-f0-9]{64}$'),
  provider_message_id text,
  event_kind text NOT NULL CHECK (event_kind IN ('status', 'inbound_message', 'template_status', 'unknown')),
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);

CREATE OR REPLACE FUNCTION guard_whatsapp_webhook_events()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'whatsapp_webhook_events log rows are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.event_hash IS DISTINCT FROM OLD.event_hash
    OR NEW.payload IS DISTINCT FROM OLD.payload
    OR NEW.event_kind IS DISTINCT FROM OLD.event_kind
  THEN
    RAISE EXCEPTION 'whatsapp_webhook_events payload and hash cannot be modified'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_whatsapp_webhook_events_guard
  BEFORE UPDATE OR DELETE ON whatsapp_webhook_events
  FOR EACH ROW
  EXECUTE FUNCTION guard_whatsapp_webhook_events();

CREATE TABLE notification_channel_cost_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_delivery_id uuid NOT NULL REFERENCES notification_channel_deliveries(id) ON DELETE RESTRICT,
  channel text NOT NULL CHECK (channel IN ('in_app', 'email', 'whatsapp')),
  provider text NOT NULL CHECK (char_length(provider) >= 2 AND char_length(provider) <= 64),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  amount_cents integer CHECK (amount_cents IS NULL OR amount_cents >= 0),
  cost_basis text NOT NULL CHECK (cost_basis IN ('actual_provider_bill', 'estimated_rate', 'unknown')),
  pricing_category text,
  is_test boolean NOT NULL DEFAULT false,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((cost_basis = 'unknown') = (amount_cents IS NULL))
);

CREATE INDEX idx_notification_channel_cost_ledger_channel
  ON notification_channel_cost_ledger (channel, recorded_at DESC);

CREATE OR REPLACE FUNCTION guard_notification_channel_cost_ledger_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'notification_channel_cost_ledger is append-only; cost rows cannot be updated or deleted'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_notification_channel_cost_ledger_append_only
  BEFORE UPDATE OR DELETE ON notification_channel_cost_ledger
  FOR EACH ROW
  EXECUTE FUNCTION guard_notification_channel_cost_ledger_append_only();

CREATE TABLE whatsapp_consent_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contact_id uuid NOT NULL REFERENCES customer_whatsapp_contacts(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES users(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  action text NOT NULL CHECK (action IN ('granted', 'withdrawn', 'reset_on_phone_change')),
  purpose text CHECK (purpose IS NULL OR purpose IN ('transactional_alerts', 'order_and_billing', 'support_follow_up')),
  policy_version text CHECK (policy_version IS NULL OR char_length(policy_version) <= 40),
  source text CHECK (source IS NULL OR char_length(source) <= 120),
  phone_hash text NOT NULL CHECK (phone_hash ~ '^[a-f0-9]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_whatsapp_consent_events_user
  ON whatsapp_consent_events (user_id, recorded_at DESC);

CREATE OR REPLACE FUNCTION guard_whatsapp_consent_events_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'whatsapp_consent_events is append-only; consent history cannot be updated or deleted'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_whatsapp_consent_events_append_only
  BEFORE UPDATE OR DELETE ON whatsapp_consent_events
  FOR EACH ROW
  EXECUTE FUNCTION guard_whatsapp_consent_events_append_only();
