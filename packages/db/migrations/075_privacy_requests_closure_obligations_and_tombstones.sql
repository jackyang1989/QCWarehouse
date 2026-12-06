-- PKG-10 Wave 70 (TASK-233 · E595–E600):
-- Authoritative privacy requests queue, category execution tasks, private export bundles,
-- controlled receiving-code alias history, and post-restore revocation tombstone expansion.
-- Strictly additive: 001..074 untouched.

-- 1) Versioned data retention & erasure policy catalog
CREATE TABLE IF NOT EXISTS privacy_retention_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category_code text NOT NULL UNIQUE CHECK (category_code ~ '^[a-z][a-z0-9_]{1,63}$'),
  title_en text NOT NULL,
  title_zh text NOT NULL,
  exportable boolean NOT NULL DEFAULT true,
  erasable_mode text NOT NULL CHECK (
    erasable_mode IN ('auto_erase', 'deidentify', 'legal_retain', 'manual_external')
  ),
  default_retention_days integer CHECK (default_retention_days IS NULL OR default_retention_days > 0),
  policy_basis_note text NOT NULL,
  requires_legal_approval boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'retired')),
  approved_by uuid REFERENCES users(id),
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO privacy_retention_policies (
  category_code, title_en, title_zh, exportable, erasable_mode,
  default_retention_days, policy_basis_note, requires_legal_approval, status
) VALUES
  (
    'sessions_and_tokens',
    'Sessions, OTP challenges & recovery tokens',
    '登录会话、验证码挑战与恢复令牌',
    false, 'auto_erase', 30,
    'Revoked immediately upon closure/erasure and tombstoned against old backup restore.',
    false, 'active'
  ),
  (
    'report_shares_and_payment_links',
    'Report share links & signed payment links',
    '报告外部分享链接与免登录付款链接',
    true, 'auto_erase', 30,
    'Public bearer share tokens and unpaid payment links are revoked immediately on closure/request.',
    false, 'active'
  ),
  (
    'anonymous_drafts_and_claims',
    'Anonymous estimate drafts & active carts',
    '匿名估价草稿与待结账购物车',
    true, 'auto_erase', 30,
    'Unconverted estimate drafts and unpaid carts belonging to the closed account are purged.',
    false, 'active'
  ),
  (
    'notifications_and_whatsapp',
    'WhatsApp contact, consent & queued reminders',
    'WhatsApp 联系方式、授权与待发提醒队列',
    true, 'auto_erase', 180,
    'Optional messaging consent is withdrawn and queued optional reminders suppressed immediately.',
    false, 'active'
  ),
  (
    'ai_cache_and_queues',
    'Tenant AI translation cache & pending jobs',
    '租户 AI 翻译缓存与待执行队列',
    true, 'auto_erase', 90,
    'Pending AI jobs are cancelled and tenant translation cache invalidated with replay tombstones.',
    false, 'active'
  ),
  (
    'profile_and_pii_deidentification',
    'Profile contacts, login emails & address book',
    '账号资料、登录邮箱与地址簿',
    true, 'deidentify', 365,
    'Direct contact identifiers are deactivated/de-identified while historical shipping snapshots stay frozen.',
    true, 'active'
  ),
  (
    'financial_and_tax_records',
    'Orders, payments, refunds, disputes & invoices',
    '订单结算、实付流水、退款争议与商业凭证',
    true, 'legal_retain', 2555,
    'Minimum statutory accounting/dispute retention period subject to legal-jurisdiction policy approval.',
    true, 'active'
  ),
  (
    'media_and_ocr_retention_check',
    'Inspection evidence media, OCR scans & report hashes',
    '质检影像证据、OCR 扫描件与正式报告哈希',
    true, 'legal_retain', 1095,
    'Published report evidence and legal-hold assets are protected; unreferenced artifacts follow retention policy.',
    true, 'active'
  ),
  (
    'external_processors_manual_checklist',
    'External processors (Stripe / Resend / Kuaidi100 / Meta / Backups)',
    '外部处理方（Stripe / Resend / 快递100 / Meta / 离线备份）人工清理清单',
    false, 'manual_external', 30,
    'External third-party records and immutable backups follow manual erasure checklist & natural expiry + replay.',
    true, 'active'
  )
ON CONFLICT (category_code) DO NOTHING;

-- 2) Formal 10-state Privacy Requests queue (separated from ordinary ticket closure)
CREATE TABLE IF NOT EXISTS privacy_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  public_no text NOT NULL UNIQUE CHECK (public_no ~ '^PRV-[A-Z0-9]{4,32}$'),
  user_id uuid NOT NULL REFERENCES users(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  linked_ticket_id uuid REFERENCES tickets(id),
  request_kind text NOT NULL CHECK (
    request_kind IN ('access_export', 'rectification', 'erasure_closure', 'consent_withdrawal')
  ),
  status text NOT NULL DEFAULT 'received' CHECK (
    status IN (
      'received',
      'identity_verification_pending',
      'investigating',
      'obligations_blocking',
      'approval_pending',
      'processing',
      'completed',
      'partially_retained',
      'withdrawn',
      'failed_retryable'
    )
  ),
  identity_verified_at timestamptz,
  identity_verification_method text,
  requested_note text CHECK (requested_note IS NULL OR char_length(requested_note) <= 2000),
  obligations_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  impact_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  retention_summary jsonb NOT NULL DEFAULT '[]'::jsonb,
  requested_by uuid NOT NULL REFERENCES users(id),
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz,
  review_note text CHECK (review_note IS NULL OR char_length(review_note) <= 1000),
  approved_by uuid REFERENCES users(id),
  approved_at timestamptz,
  approval_note text CHECK (approval_note IS NULL OR char_length(approval_note) <= 1000),
  executed_by uuid REFERENCES users(id),
  executed_at timestamptz,
  withdrawn_at timestamptz,
  withdraw_reason text CHECK (withdraw_reason IS NULL OR char_length(withdraw_reason) <= 500),
  failure_reason text CHECK (failure_reason IS NULL OR char_length(failure_reason) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (approved_by IS NULL OR reviewed_by IS DISTINCT FROM approved_by),
  CHECK (status <> 'approval_pending' OR reviewed_by IS NOT NULL),
  CHECK (approved_at IS NULL OR approved_by IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_privacy_requests_org_status
  ON privacy_requests (org_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_privacy_requests_user
  ON privacy_requests (user_id, created_at DESC);

CREATE OR REPLACE FUNCTION guard_privacy_requests()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'privacy_requests audit records cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.status IN ('completed', 'partially_retained', 'withdrawn') THEN
    IF NEW.status IS DISTINCT FROM OLD.status
      OR NEW.request_kind IS DISTINCT FROM OLD.request_kind
      OR NEW.org_id IS DISTINCT FROM OLD.org_id
      OR NEW.user_id IS DISTINCT FROM OLD.user_id
      OR NEW.obligations_snapshot IS DISTINCT FROM OLD.obligations_snapshot
      OR NEW.retention_summary IS DISTINCT FROM OLD.retention_summary
      OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
      OR NEW.executed_at IS DISTINCT FROM OLD.executed_at
    THEN
      RAISE EXCEPTION 'terminal privacy_requests records are immutable'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_privacy_requests_guard ON privacy_requests;
CREATE TRIGGER trg_privacy_requests_guard
  BEFORE DELETE OR UPDATE ON privacy_requests
  FOR EACH ROW EXECUTE FUNCTION guard_privacy_requests();

-- 3) Per-category execution & verification ledger
CREATE TABLE IF NOT EXISTS privacy_request_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES privacy_requests(id) ON DELETE RESTRICT,
  task_category text NOT NULL CHECK (
    task_category IN (
      'sessions_and_tokens',
      'report_shares_and_payment_links',
      'anonymous_drafts_and_claims',
      'notifications_and_whatsapp',
      'ai_cache_and_queues',
      'profile_and_pii_deidentification',
      'media_and_ocr_retention_check',
      'external_processors_manual_checklist'
    )
  ),
  status text NOT NULL DEFAULT 'pending' CHECK (
    status IN (
      'pending',
      'running',
      'completed',
      'retained_legal_exception',
      'manual_action_required',
      'failed',
      'skipped'
    )
  ),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  affected_count integer NOT NULL DEFAULT 0 CHECK (affected_count >= 0),
  retained_count integer NOT NULL DEFAULT 0 CHECK (retained_count >= 0),
  verification_evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_summary text,
  assigned_to uuid REFERENCES users(id),
  due_at timestamptz,
  executed_by uuid REFERENCES users(id),
  executed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (request_id, task_category)
);

CREATE INDEX IF NOT EXISTS idx_privacy_request_tasks_req
  ON privacy_request_tasks (request_id, status);

CREATE OR REPLACE FUNCTION guard_privacy_request_tasks()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'privacy_request_tasks execution evidence cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_privacy_request_tasks_guard ON privacy_request_tasks;
CREATE TRIGGER trg_privacy_request_tasks_guard
  BEFORE DELETE ON privacy_request_tasks
  FOR EACH ROW EXECUTE FUNCTION guard_privacy_request_tasks();

-- 4) Private short-lived async customer data export bundles
CREATE TABLE IF NOT EXISTS privacy_export_bundles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid REFERENCES privacy_requests(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES users(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  status text NOT NULL DEFAULT 'queued' CHECK (
    status IN ('queued', 'generating', 'ready', 'failed', 'revoked', 'expired')
  ),
  storage_object_id uuid REFERENCES storage_objects(id) ON DELETE RESTRICT,
  private_file_key text,
  token_hash text UNIQUE CHECK (token_hash IS NULL OR token_hash ~ '^[a-f0-9]{64}$'),
  payload_sha256 text CHECK (payload_sha256 IS NULL OR payload_sha256 ~ '^[a-f0-9]{64}$'),
  byte_size integer CHECK (byte_size IS NULL OR byte_size >= 0),
  included_categories text[] NOT NULL DEFAULT '{}'::text[],
  excluded_categories_notice jsonb NOT NULL DEFAULT '[]'::jsonb,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES users(id),
  download_count integer NOT NULL DEFAULT 0 CHECK (download_count >= 0),
  last_downloaded_at timestamptz,
  error_summary text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_privacy_export_bundles_org
  ON privacy_export_bundles (org_id, status, created_at DESC);

CREATE OR REPLACE FUNCTION guard_privacy_export_bundles()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'privacy_export_bundles records cannot be deleted'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_privacy_export_bundles_guard ON privacy_export_bundles;
CREATE TRIGGER trg_privacy_export_bundles_guard
  BEFORE DELETE ON privacy_export_bundles
  FOR EACH ROW EXECUTE FUNCTION guard_privacy_export_bundles();

-- 5) Backfill customer_receiving_code_history for any registered customer missing a history entry (§110 / T98)
INSERT INTO customer_receiving_code_history (org_id, user_id, receiving_code, status, rotation_reason)
SELECT
  crp.org_id,
  crp.user_id,
  crp.receiving_code,
  CASE WHEN u.status = 'closed' THEN 'revoked' ELSE 'active' END,
  'Initial backfill for privacy & receiving-code non-reuse governance'
FROM customer_receiving_profiles crp
JOIN users u ON u.id = crp.user_id
WHERE NOT EXISTS (
  SELECT 1 FROM customer_receiving_code_history h WHERE h.receiving_code = crp.receiving_code
)
  AND NOT EXISTS (
    SELECT 1 FROM customer_receiving_code_history h WHERE h.org_id = crp.org_id AND h.status = 'active'
  )
ON CONFLICT (receiving_code) DO NOTHING;

-- 6) Expand controlled recovery_revocation_tombstones domain + add 55000 delete/key guard
ALTER TABLE recovery_revocation_tombstones
  DROP CONSTRAINT IF EXISTS recovery_revocation_tombstones_entity_type_check;

ALTER TABLE recovery_revocation_tombstones
  ADD CONSTRAINT recovery_revocation_tombstones_entity_type_check
  CHECK (entity_type = ANY (ARRAY[
    'device_revocation',
    'staff_session_revocation',
    'report_share_revocation',
    'media_controlled_delete',
    'customer_account_closure',
    'customer_session_revocation',
    'payment_link_revocation',
    'whatsapp_consent_revocation',
    'ai_cache_purge',
    'privacy_deidentification'
  ]));

ALTER TABLE recovery_revocation_tombstones
  ADD COLUMN IF NOT EXISTS policy_retention_basis text,
  ADD COLUMN IF NOT EXISTS expires_at timestamptz;

CREATE OR REPLACE FUNCTION guard_recovery_revocation_tombstones()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'recovery_revocation_tombstones cannot be deleted cleanly outside policy expiry sweep'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.entity_type IS DISTINCT FROM OLD.entity_type
    OR NEW.entity_id IS DISTINCT FROM OLD.entity_id
  THEN
    RAISE EXCEPTION 'tombstone target identity cannot be reassigned'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_recovery_revocation_tombstones_guard ON recovery_revocation_tombstones;
CREATE TRIGGER trg_recovery_revocation_tombstones_guard
  BEFORE DELETE OR UPDATE ON recovery_revocation_tombstones
  FOR EACH ROW EXECUTE FUNCTION guard_recovery_revocation_tombstones();
