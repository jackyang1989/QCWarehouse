import { z } from "zod";
import type { DB } from "../db";
import { requireStaffMfa } from "./auth";
import { Problem, audit, code, guard, lock, one, role, uuid, type Actor } from "./common";
import { emitCommunicationEvent, recomputeNotificationMasterStatus, SCOPED_SUPPORT_FILTER_SQL } from "./communications";
import { retryEmailDelivery } from "./email";
import { requireStaffPermission } from "./rbac-admin";
import { dispatchWhatsAppDelivery, evaluateWhatsAppSendEligibility } from "./whatsapp-cloud";

export const createAutomationRuleSchema = z.object({
  rule_code: z.string().regex(/^[A-Z0-9._-]{3,64}$/),
  event_type: z.string().trim().min(2).max(80),
  is_mandatory_transactional: z.boolean().default(false),
  audience_resolver: z.enum([
    "order_owner_customer",
    "ticket_assignee_staff",
    "support_queue_staff",
    "warehouse_admins_scoped",
    "active_super_admins",
    "target_staff_user",
    "finance_admins",
  ]),
  channels: z.array(z.enum(["in_app", "email", "whatsapp"])).min(1).max(3),
  template_code: z.string().trim().min(2).max(80),
  locale_fallback: z.enum(["en-US", "zh-CN"]).default("en-US"),
  delay_minutes: z.number().int().min(0).max(43200).default(0),
  max_attempts: z.number().int().min(1).max(20).default(5),
  quiet_hours: z
    .object({
      enabled: z.boolean(),
      start_hour: z.number().int().min(0).max(23),
      end_hour: z.number().int().min(0).max(23),
      timezone: z.string().trim().min(2).max(64),
    })
    .optional(),
  merge_window_minutes: z.number().int().min(0).max(1440).default(0),
  stop_conditions: z.array(z.string().trim().min(1).max(64)).max(16).default([]),
  escalation_role: z.enum(["support", "warehouse_admin", "finance", "super_admin"]).nullable().optional(),
  rate_limit_per_hour: z.number().int().min(1).max(10000).default(60),
  enabled: z.boolean().default(true),
  note: z.string().trim().max(500).optional(),
});

export const createCampaignSchema = z.object({
  source_kind: z.enum(["manual_targeted", "group_targeted", "announcement", "correction"]).default("manual_targeted"),
  audience_mode: z.enum(["explicit_users", "customer_group", "staff_role_warehouse", "all_customers", "all_staff"]),
  recipient_user_ids: z.array(z.uuid()).max(500).optional(),
  customer_org_ids: z.array(z.uuid()).max(200).optional(),
  customer_whatsapp_verified: z.boolean().optional(),
  staff_roles: z.array(z.string().trim().min(2).max(40)).optional(),
  warehouse_id: z.uuid().optional(),
  channels: z.array(z.enum(["in_app", "email", "whatsapp"])).min(1).max(3),
  category: z.enum(["orders", "reports", "parcels", "billing", "support", "security", "system", "announcements"]).default("system"),
  priority: z.enum(["low", "normal", "high", "urgent"]).default("normal"),
  template_code: z.string().trim().max(80).optional(),
  subject_en: z.string().trim().min(1).max(240),
  subject_zh: z.string().trim().min(1).max(240),
  body_en: z.string().trim().min(1).max(4000),
  body_zh: z.string().trim().min(1).max(4000),
  entity_type: z.string().trim().max(40).optional(),
  entity_id: z.string().trim().max(64).optional(),
  associated_todo_kind: z.string().trim().max(64).optional(),
  associated_todo_id: z.string().trim().max(64).optional(),
  scheduled_at: z.string().datetime().optional(),
  timezone: z.string().trim().min(2).max(64).default("Asia/Shanghai"),
  corrects_notification_id: z.uuid().optional(),
});

export async function getAdminNotificationCenterOverview(db: Pick<DB, "query">, actor: Actor) {
  await requireStaffPermission(db, actor, "notifications.read_scoped");

  const counts = await db.query<{
    logical_notifications: number;
    total_recipients: number;
    total_channel_deliveries: number;
    total_attempts: number;
    suppressed_count: number;
    failed_backlog: number;
    unknown_count: number;
  }>(
    `SELECT
       (SELECT count(*)::int FROM notification_masters) AS logical_notifications,
       (SELECT count(*)::int FROM notification_recipients) AS total_recipients,
       (SELECT count(*)::int FROM notification_channel_deliveries) AS total_channel_deliveries,
       (SELECT count(*)::int FROM notification_delivery_attempts) AS total_attempts,
       (SELECT count(*)::int FROM notification_channel_deliveries WHERE state = 'suppressed') AS suppressed_count,
       (SELECT count(*)::int FROM notification_channel_deliveries WHERE state IN ('bounced', 'complained', 'failed')) AS failed_backlog,
       (SELECT count(*)::int FROM notification_channel_deliveries WHERE state = 'unknown') AS unknown_count`,
  );
  const channelBreakdown = await db.query<{ channel: string; state: string; cnt: number }>(
    `SELECT channel, state, count(*)::int AS cnt
     FROM notification_channel_deliveries
     GROUP BY channel, state
     ORDER BY channel ASC, state ASC`,
  );
  const campaigns = await db.query<{ status: string; cnt: number }>(
    `SELECT status, count(*)::int AS cnt FROM notification_campaigns GROUP BY status`,
  );
  const costSummary = await db.query<{
    channel: string;
    cost_basis: string;
    currency: string;
    known_amount_cents: number | null;
    delivery_count: number;
  }>(
    `SELECT channel, cost_basis, currency,
            CASE WHEN cost_basis = 'unknown' THEN NULL ELSE COALESCE(SUM(amount_cents), 0)::int END AS known_amount_cents,
            count(*)::int AS delivery_count
     FROM notification_channel_cost_ledger
     GROUP BY channel, cost_basis, currency`,
  );
  const waCfg = await db.query<{ enabled: boolean; verification_status: string; environment: string; monthly_budget_cents: number | null }>(
    `SELECT enabled, verification_status, environment, monthly_budget_cents
     FROM whatsapp_channel_config WHERE config_code = 'WHATSAPP-CLOUD-DEFAULT'`,
  );

  return {
    summary: counts.rows[0],
    channel_breakdown: channelBreakdown.rows,
    campaigns_by_status: campaigns.rows,
    cost_summary: costSummary.rows,
    whatsapp_health: waCfg.rows[0] ?? {
      enabled: false,
      verification_status: "unconfigured",
      environment: "sandbox",
      monthly_budget_cents: null,
    },
  };
}

const RULE_PUBLISH_MFA_MINUTES = 15;
type RuleRow = {
  id: string; rule_code: string; version: number; status: string; created_by: string | null;
  event_type: string; audience_resolver: string; is_mandatory_transactional: boolean; enabled: boolean; channels: string[];
};

function guardRequiredDestination(previous: Pick<RuleRow, "is_mandatory_transactional" | "event_type" | "audience_resolver"> | undefined,
  target: Pick<RuleRow, "event_type" | "audience_resolver">) {
  guard(!previous?.is_mandatory_transactional ||
    (previous.event_type === target.event_type && previous.audience_resolver === target.audience_resolver),
    "MANDATORY_NOTIFICATION_RULE", "A required notification cannot be redirected to another event or audience.", 409);
}

export async function listNotificationAutomationRules(db: DB, actor: Actor, sessionHash: string) {
  const effective = await requireStaffPermission(db, actor, "notifications.read_scoped");
  const canCreate = effective.permissions.includes("notifications.templates");
  let mfaFresh = false;
  if (canCreate) {
    try {
      await requireStaffMfa(db, actor, sessionHash, RULE_PUBLISH_MFA_MINUTES);
      mfaFresh = true;
    } catch (error) {
      if (!(error instanceof Problem && error.code === "STAFF_REAUTH_REQUIRED")) throw error;
    }
  }
  const rows = (await db.query<RuleRow>(
    `SELECT * FROM notification_automation_rules ORDER BY event_type ASC, version DESC`,
  )).rows;
  // Never expose template bodies or unpublished candidates through rule access.
  const templates = canCreate ? (await db.query<{ template_code: string; locales: string[] }>(
    `SELECT template_code, array_agg(locale ORDER BY locale) AS locales
     FROM notification_templates WHERE status='published' GROUP BY template_code ORDER BY template_code`,
  )).rows : [];
  const active = new Map(rows.filter(r => r.status === "published").map(r => [r.rule_code, r]));
  const required = new Set(rows.filter(r => r.is_mandatory_transactional).map(r => r.rule_code));
  const rules = rows.map(row => {
    const previous = active.get(row.rule_code);
    const own = row.created_by === actor.id;
    let blocked: string | null = null;
    if (canCreate && row.status !== "retired") {
      if (previous && row.version < previous.version) blocked = "VERSION_CONFLICT";
      else {
        try {
          guardRequiredDestination(previous, row);
          guardNotificationRuleClass(row, previous?.is_mandatory_transactional, required.has(row.rule_code));
        } catch (error) {
          if (!(error instanceof Problem && error.code === "MANDATORY_NOTIFICATION_RULE")) throw error;
          blocked = error.code;
        }
      }
    }
    const canVersion = canCreate && !blocked && (row.status === "published" || row.status === "draft");
    if (row.status === "draft" && canCreate && !blocked) {
      if (own) blocked = "SELF_REVIEW_FORBIDDEN";
      else if (!mfaFresh) blocked = "STAFF_REAUTH_REQUIRED";
    }
    return { ...row, is_author: own, can_create_version: canVersion, publish_blocker: blocked,
      can_publish: canCreate && row.status === "draft" && !blocked && !!row.created_by };
  });
  return { viewer_id: actor.id, can_create: canCreate, mfa_fresh: mfaFresh, templates, rules };
}

function guardNotificationRuleClass(
  rule: { is_mandatory_transactional: boolean; enabled: boolean; channels: string[] },
  activeMandatory: boolean | null | undefined,
  priorMandatory: boolean | null,
) {
  // 073 protects even mandatory drafts. Staging one against an active optional
  // rule would make that row impossible to retire, blocking every replacement.
  guard(
    activeMandatory !== false || !rule.is_mandatory_transactional,
    "MANDATORY_NOTIFICATION_RULE",
    "A published optional notification rule cannot become mandatory under the same rule code.",
    409,
  );
  guard(
    rule.is_mandatory_transactional
      ? rule.enabled && rule.channels.some((ch) => ch === "in_app" || ch === "email")
      : !priorMandatory,
    "MANDATORY_NOTIFICATION_RULE",
    "Mandatory notification rules must stay mandatory and enabled, retaining in_app or email.",
    409,
  );
}

export async function createNotificationAutomationRuleDraft(db: DB, actor: Actor, rawInput: unknown) {
  await requireStaffPermission(db, actor, "notifications.templates");
  const parsed = createAutomationRuleSchema.parse(rawInput ?? {});
  await lock(db, `notification_rule:${parsed.rule_code}`);
  const history = await one<{ has_mandatory: boolean | null; active_mandatory: boolean | null; next_version: number }>(
    db,
    `SELECT bool_or(is_mandatory_transactional) AS has_mandatory,
            bool_or(is_mandatory_transactional) FILTER (WHERE status='published') AS active_mandatory,
            COALESCE(MAX(version), 0)::int + 1 AS next_version
     FROM notification_automation_rules WHERE rule_code=$1`,
    [parsed.rule_code],
  );
  guardNotificationRuleClass(parsed, history.active_mandatory, history.has_mandatory);
  const nextVer = history.next_version;
  const row = await one(
    db,
    `INSERT INTO notification_automation_rules (
       rule_code, event_type, version, status, is_mandatory_transactional,
       audience_resolver, channels, template_code, locale_fallback,
       delay_minutes, max_attempts, quiet_hours, merge_window_minutes,
       stop_conditions, escalation_role, rate_limit_per_hour, enabled, note, created_by
     ) VALUES (
       $1, $2, $3, 'draft', $4,
       $5, $6::text[], $7, $8,
       $9, $10, $11::jsonb, $12,
       $13::text[], $14, $15, $16, $17, $18
     )
     RETURNING *`,
    [
      parsed.rule_code,
      parsed.event_type,
      nextVer,
      parsed.is_mandatory_transactional,
      parsed.audience_resolver,
      parsed.channels,
      parsed.template_code,
      parsed.locale_fallback,
      parsed.delay_minutes,
      parsed.max_attempts,
      JSON.stringify(parsed.quiet_hours ?? { enabled: false, start_hour: 22, end_hour: 8, timezone: "Asia/Shanghai" }),
      parsed.merge_window_minutes,
      parsed.stop_conditions,
      parsed.escalation_role ?? null,
      parsed.rate_limit_per_hour,
      parsed.enabled,
      parsed.note ?? null,
      actor.id,
    ],
  );
  await audit(db, actor, "create_notification_rule_draft", "notification_automation_rules", String(row.id), {
    rule_code: parsed.rule_code,
    version: nextVer,
  });
  return row;
}

export async function publishNotificationAutomationRule(
  db: DB,
  actor: Actor,
  ruleId: string,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "notifications.templates");
  await requireStaffMfa(db, actor, sessionHash, RULE_PUBLISH_MFA_MINUTES);

  const target = await one<RuleRow & { observed_active_id: string | null }>(db, `SELECT r.id, r.rule_code, r.version, r.event_type, r.audience_resolver, r.status, r.created_by,
                r.is_mandatory_transactional, r.channels, r.enabled,
                (SELECT a.id FROM notification_automation_rules a
                   WHERE a.rule_code=r.rule_code AND a.status='published') AS observed_active_id
         FROM notification_automation_rules r WHERE r.id=$1 FOR UPDATE OF r`, [ruleId]);
  guard(target.status === "draft", "INVALID_STATE", "Only draft notification rules can be published.", 409);
  guard(target.created_by !== actor.id, "SELF_REVIEW_FORBIDDEN", "Rule creator cannot self-approve publishing.", 403);
  await lock(db, `notification_rule:${target.rule_code}`);
  // A concurrent approval must not silently replace a different active version.
  // Keep the original publish timestamp in JSON to retain PostgreSQL microseconds.
  const previous = (await db.query<{
    id: string; version: number; event_type: string; audience_resolver: string;
    is_mandatory_transactional: boolean; created_by: string | null; approved_by: string | null; published_at: string;
  }>(`SELECT id, version, event_type, audience_resolver, is_mandatory_transactional, created_by,
           approved_by, to_jsonb(published_at) AS published_at
     FROM notification_automation_rules WHERE rule_code=$1 AND status='published' FOR UPDATE`, [target.rule_code])).rows[0];
  guard((previous?.id ?? null) === target.observed_active_id && (!previous || target.version > previous.version),
    "VERSION_CONFLICT", "The active notification rule changed. Review a newer draft.", 409);
  guardRequiredDestination(previous, target);
  const priorMandatory = (
    await db.query<{ has_mandatory: boolean | null }>(
      `SELECT bool_or(is_mandatory_transactional) AS has_mandatory FROM notification_automation_rules WHERE rule_code = $1 AND id <> $2`,
      [target.rule_code, target.id],
    )
  ).rows[0]?.has_mandatory;
  guardNotificationRuleClass(target, previous?.is_mandatory_transactional, priorMandatory ?? null);

  if (previous) {
    // 073 reserves published_at for the active row. Retain the original
    // approval and timestamp in immutable audit history in this transaction.
    const retirement = await db.query(
      `WITH retired AS (
         UPDATE notification_automation_rules SET status='retired', published_at=NULL, updated_at=now()
         WHERE id=$1 AND status='published' RETURNING id
       )
       INSERT INTO audit_events(actor_type,actor_id,action,entity_type,entity_id,before,after)
       SELECT 'staff',$2,'retire_notification_rule','notification_automation_rules',id,$3::jsonb,$4::jsonb FROM retired`,
      [previous.id, actor.id, { rule_code: target.rule_code, status: "published", ...previous },
        { status: "retired", replacement_id: target.id, replacement_version: target.version }],
    );
    guard(retirement.rowCount === 1, "VERSION_CONFLICT", "Notification rule retirement was not recorded.", 409);
  }
  const published = await one(
    db,
    `UPDATE notification_automation_rules
     SET status = 'published', approved_by = $2, published_at = now(), updated_at = now()
     WHERE id = $1 AND status='draft'
     RETURNING *`,
    [ruleId, actor.id],
  );
  await audit(db, actor, "publish_notification_rule", "notification_automation_rules", target.id, {
    rule_code: target.rule_code, version: target.version, replaced_id: previous?.id ?? null,
  });
  return published;
}

async function resolveAudienceUsers(
  db: Pick<DB, "query">,
  parsed: z.infer<typeof createCampaignSchema>,
): Promise<
  Array<{
    user_id: string;
    kind: "customer" | "staff";
    org_id: string | null;
    locale: string | null;
    eligible: boolean;
    skip_reason: string | null;
  }>
> {
  if (parsed.audience_mode === "explicit_users") {
    const ids = [...new Set(parsed.recipient_user_ids ?? [])];
    guard(ids.length > 0, "INVALID_REQUEST", "Select at least one authorized recipient user.", 422);
    const rows = (
      await db.query<{
        id: string;
        status: string;
        locale: string | null;
        is_staff: boolean;
        org_id: string | null;
      }>(
        `SELECT u.id, u.status, u.locale,
                EXISTS (SELECT 1 FROM staff_roles sr WHERE sr.user_id = u.id) AS is_staff,
                (SELECT m.org_id FROM memberships m WHERE m.user_id = u.id LIMIT 1) AS org_id
         FROM users u
         WHERE u.id = ANY($1::uuid[])`,
        [ids],
      )
    ).rows;
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.map((id) => {
      const r = byId.get(id);
      if (!r) return { user_id: id, kind: "customer", org_id: null, locale: null, eligible: false, skip_reason: "USER_NOT_FOUND" };
      if (r.status !== "active") return { user_id: id, kind: r.is_staff ? "staff" : "customer", org_id: r.org_id, locale: r.locale, eligible: false, skip_reason: `USER_${r.status.toUpperCase()}` };
      return { user_id: id, kind: r.is_staff ? "staff" : "customer", org_id: r.org_id, locale: r.locale, eligible: true, skip_reason: null };
    });
  }

  if (parsed.audience_mode === "customer_group") {
    const orgIds = [...new Set(parsed.customer_org_ids ?? [])];
    const hasFilter = orgIds.length > 0 || parsed.customer_whatsapp_verified !== undefined;
    guard(
      hasFilter,
      "INVALID_REQUEST",
      "Specify at least one customer segment filter (customer_org_ids or customer_whatsapp_verified) for customer_group, or use all_customers.",
      422,
    );
    const rows = (
      await db.query<{ id: string; status: string; locale: string | null; org_id: string }>(
        `SELECT DISTINCT u.id, u.status, u.locale, crp.org_id
         FROM customer_receiving_profiles crp
         JOIN users u ON u.id = crp.user_id
         LEFT JOIN customer_whatsapp_contacts cwc ON cwc.user_id = u.id
         WHERE ($1::int = 0 OR crp.org_id = ANY($2::uuid[]))
           AND ($3::boolean IS NULL OR (coalesce(cwc.verification_status, 'unverified') = 'verified') = $3)`,
        [orgIds.length, orgIds, parsed.customer_whatsapp_verified ?? null],
      )
    ).rows;
    return rows.map((r) => ({
      user_id: r.id,
      kind: "customer" as const,
      org_id: r.org_id,
      locale: r.locale,
      eligible: r.status === "active",
      skip_reason: r.status === "active" ? null : `USER_${r.status.toUpperCase()}`,
    }));
  }

  if (parsed.audience_mode === "all_customers") {
    const rows = (
      await db.query<{ id: string; status: string; locale: string | null; org_id: string }>(
        `SELECT DISTINCT u.id, u.status, u.locale, crp.org_id
         FROM customer_receiving_profiles crp
         JOIN users u ON u.id = crp.user_id`,
      )
    ).rows;
    return rows.map((r) => ({
      user_id: r.id,
      kind: "customer" as const,
      org_id: r.org_id,
      locale: r.locale,
      eligible: r.status === "active",
      skip_reason: r.status === "active" ? null : `USER_${r.status.toUpperCase()}`,
    }));
  }

  // Staff role/warehouse or all_staff
  const filterRoles = parsed.audience_mode === "staff_role_warehouse" ? parsed.staff_roles ?? [] : [];
  if (parsed.audience_mode === "staff_role_warehouse") {
    guard(
      filterRoles.length > 0 || Boolean(parsed.warehouse_id),
      "INVALID_REQUEST",
      "Specify staff_roles or warehouse_id for staff_role_warehouse, or use all_staff.",
      422,
    );
  }
  const rows = (
    await db.query<{ id: string; status: string; locale: string | null }>(
      `SELECT DISTINCT u.id, u.status, u.locale
       FROM staff_roles sr
       JOIN users u ON u.id = sr.user_id
       LEFT JOIN staff_profiles sp ON sp.user_id = u.id
       WHERE ($1::int = 0 OR sr.role = ANY($2::text[]))
         AND ($3::text IS NULL OR sp.allowed_warehouse_ids IS NULL OR $3 = ANY(sp.allowed_warehouse_ids))`,
      [filterRoles.length, filterRoles, parsed.warehouse_id ?? null],
    )
  ).rows;
  return rows.map((r) => ({
    user_id: r.id,
    kind: "staff" as const,
    org_id: null,
    locale: r.locale,
    eligible: r.status === "active",
    skip_reason: r.status === "active" ? null : `USER_${r.status.toUpperCase()}`,
  }));
}

export async function createOrPreviewNotificationCampaign(db: DB, actor: Actor, rawInput: unknown) {
  const parsed = createCampaignSchema.parse(rawInput ?? {});
  const isBroadcast = ["all_customers", "all_staff"].includes(parsed.audience_mode) || parsed.source_kind === "announcement";
  if (isBroadcast) {
    await requireStaffPermission(db, actor, "notifications.broadcast");
  } else {
    await requireStaffPermission(db, actor, "notifications.send");
  }

  // Validate optional business todo reference exists so manual alerts cannot invent fake receivables/todos
  if (parsed.associated_todo_kind && parsed.associated_todo_id) {
    if (parsed.associated_todo_kind === "order") {
      const ord = (await db.query(`SELECT 1 FROM orders WHERE id = $1`, [parsed.associated_todo_id])).rows[0];
      guard(ord, "NOT_FOUND", "Associated order reference does not exist.", 404);
    }
  }

  const audience = await resolveAudienceUsers(db, parsed);
  const eligibleUsers = audience.filter((u) => u.eligible);
  const skippedUsers = audience.filter((u) => !u.eligible);

  // Check WhatsApp readiness honestly without silently downgrading channels
  if (parsed.channels.includes("whatsapp")) {
    const waCfg = (
      await db.query<{ enabled: boolean; verification_status: string }>(
        `SELECT enabled, verification_status FROM whatsapp_channel_config WHERE config_code = 'WHATSAPP-CLOUD-DEFAULT'`,
      )
    ).rows[0];
    guard(
      Boolean(waCfg?.enabled && waCfg?.verification_status === "verified"),
      "WHATSAPP_CHANNEL_DISABLED",
      "WhatsApp channel is not verified or enabled; remove WhatsApp or verify channel configuration.",
      409,
    );
  }

  const cmpCode = `CMP-${uuid().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
  const inserted = await one(
    db,
    `INSERT INTO notification_campaigns (
       campaign_code, source_kind, status, audience_mode, audience_spec, frozen_recipient_ids,
       channels, category, priority, template_code, subject_en, subject_zh, body_en, body_zh,
       entity_type, entity_id, associated_todo_kind, associated_todo_id,
       scheduled_at, timezone, preview_recipient_count, skipped_count, skipped_reasons,
       corrects_notification_id, created_by
     ) VALUES (
       $1, $2, 'draft', $3, $4::jsonb, $5::uuid[],
       $6::text[], $7, $8, $9, $10, $11, $12, $13,
       $14, $15, $16, $17,
       $18::timestamptz, $19, $20, $21, $22::jsonb,
       $23, $24
     )
     RETURNING *`,
    [
      cmpCode,
      parsed.source_kind,
      parsed.audience_mode,
      JSON.stringify({
        recipient_user_ids: parsed.recipient_user_ids ?? null,
        staff_roles: parsed.staff_roles ?? null,
        warehouse_id: parsed.warehouse_id ?? null,
      }),
      eligibleUsers.map((u) => u.user_id),
      parsed.channels,
      parsed.category,
      parsed.priority,
      parsed.template_code ?? null,
      parsed.subject_en,
      parsed.subject_zh,
      parsed.body_en,
      parsed.body_zh,
      parsed.entity_type ?? null,
      parsed.entity_id ?? null,
      parsed.associated_todo_kind ?? null,
      parsed.associated_todo_id ?? null,
      parsed.scheduled_at ?? null,
      parsed.timezone,
      eligibleUsers.length,
      skippedUsers.length,
      JSON.stringify(skippedUsers.map((s) => ({ user_id: s.user_id, reason: s.skip_reason }))),
      parsed.corrects_notification_id ?? null,
      actor.id,
    ],
  );

  await audit(db, actor, "create_notification_campaign_draft", "notification_campaigns", String(inserted.id), {
    campaign_code: cmpCode,
    audience_mode: parsed.audience_mode,
    preview_recipient_count: eligibleUsers.length,
    channels: parsed.channels,
  });

  return {
    campaign: inserted,
    preview: {
      eligible_count: eligibleUsers.length,
      excluded_count: skippedUsers.length,
      excluded_reasons: skippedUsers.slice(0, 20),
    },
  };
}

async function dispatchFrozenCampaign(db: DB, campaignId: string) {
  const c = await one<{
    id: string;
    campaign_code: string;
    source_kind: string;
    status: string;
    audience_mode: string;
    frozen_recipient_ids: string[];
    channels: string[];
    category: string;
    priority: string;
    template_code: string | null;
    subject_en: string;
    subject_zh: string;
    body_en: string;
    body_zh: string;
    entity_type: string | null;
    entity_id: string | null;
    associated_todo_kind: string | null;
    associated_todo_id: string | null;
    corrects_notification_id: string | null;
    created_by: string;
  }>(db, `SELECT * FROM notification_campaigns WHERE id = $1 FOR UPDATE`, [campaignId]);

  if (!["draft", "scheduled"].includes(c.status)) return { campaign: c, sent_count: 0, skipped_count: 0 };

  // Cancel unexecuted personal campaigns if creator was offboarded/disabled
  const creator = (await db.query<{ status: string }>(`SELECT status FROM users WHERE id = $1`, [c.created_by])).rows[0];
  if (!creator || creator.status !== "active") {
    const cancelled = await one(
      db,
      `UPDATE notification_campaigns
       SET status = 'cancelled', cancelled_at = now(), updated_at = now()
       WHERE id = $1 RETURNING *`,
      [c.id],
    );
    return { campaign: cancelled, sent_count: 0, skipped_count: c.frozen_recipient_ids.length, cancelled_reason: "CREATOR_INACTIVE" };
  }

  let sentCount = 0;
  let failedCount = 0;
  const skippedReasons: Array<{ user_id: string; reason: string }> = [];

  for (const uid of c.frozen_recipient_ids) {
    const userRow = (
      await db.query<{
        id: string;
        status: string;
        locale: string | null;
        is_staff: boolean;
        org_id: string | null;
      }>(
        `SELECT u.id, u.status, u.locale,
                EXISTS (SELECT 1 FROM staff_roles sr WHERE sr.user_id = u.id) AS is_staff,
                (SELECT m.org_id FROM memberships m WHERE m.user_id = u.id LIMIT 1) AS org_id
         FROM users u WHERE u.id = $1`,
        [uid],
      )
    ).rows[0];
    if (!userRow || userRow.status !== "active") {
      skippedReasons.push({ user_id: uid, reason: !userRow ? "USER_NOT_FOUND" : `USER_${userRow.status.toUpperCase()}` });
      continue;
    }

    // Check optional cross-org isolation for customer entities
    let safeEntityId = c.entity_id;
    let safeEntityType = c.entity_type ?? "notifications";
    if (!userRow.is_staff && c.entity_type === "orders" && c.entity_id) {
      const ownOrd = (await db.query(`SELECT 1 FROM orders WHERE id = $1 AND org_id = $2`, [c.entity_id, userRow.org_id])).rows[0];
      if (!ownOrd) {
        skippedReasons.push({ user_id: uid, reason: "ENTITY_ORG_MISMATCH" });
        continue;
      }
    }

    const locale: "en-US" | "zh-CN" = userRow.locale === "zh-CN" ? "zh-CN" : "en-US";
    const subject = locale === "zh-CN" ? c.subject_zh : c.subject_en;
    const body = locale === "zh-CN" ? c.body_zh : c.body_en;

    // Issue strictly isolated per-recipient master/recipient so broadcast NEVER leaks recipient lists across customers
    const nonWaChannels = c.channels.filter((ch) => ch !== "whatsapp") as Array<"in_app" | "email">;
    const res = await emitCommunicationEvent(db, {
      sourceKind: c.source_kind === "announcement" ? "announcement" : "manual_targeted",
      eventType: c.template_code ?? (c.source_kind === "announcement" ? "system.announcement" : "manual.notification"),
      entityType: safeEntityType,
      entityId: safeEntityId ?? uid,
      dedupeKey: `cmp:${c.id}:${uid}`,
      createdBy: c.created_by,
      priority: c.priority as "low" | "normal" | "high" | "urgent",
      channels: nonWaChannels,
      metadata: {
        campaign_id: c.id,
        campaign_code: c.campaign_code,
        explicit_subject: subject,
        explicit_body: body,
        allow_whatsapp_free_text: !c.template_code,
        ...(c.corrects_notification_id ? { corrects_notification_id: c.corrects_notification_id } : {}),
      },
      recipients: [
        {
          userId: uid,
          kind: userRow.is_staff ? "staff" : "customer",
          orgId: userRow.org_id,
          locale,
          associatedTodoKind: c.associated_todo_kind ?? null,
          associatedTodoId: c.associated_todo_id ?? null,
        },
      ],
    });

    if (res.notification_id) {
      await db.query(
        `UPDATE notification_masters
         SET title_snapshot = $2, body_snapshot = $3, updated_at = now()
         WHERE id = $1`,
        [res.notification_id, subject, body],
      );
      await db.query(
        `UPDATE notification_recipients
         SET title_snapshot = $2, body_snapshot = $3, category = $4
         WHERE notification_id = $1 AND recipient_user_id = $5`,
        [res.notification_id, subject, body, c.category, uid],
      );
      await db.query(
        `UPDATE notification_channel_deliveries
         SET rendered_subject = $2, rendered_body = $3, rendered_locale = $5, updated_at = now()
         WHERE notification_id = $1 AND recipient_user_id = $4 AND channel IN ('in_app', 'email')`,
        [res.notification_id, subject, body, uid, locale],
      );

      if (c.channels.includes("whatsapp")) {
        const recRow = await one<{ id: string }>(
          db,
          `SELECT id FROM notification_recipients WHERE notification_id = $1 AND recipient_user_id = $2`,
          [res.notification_id, uid],
        );
        const waDeliv = await one<{ id: string }>(
          db,
          `INSERT INTO notification_channel_deliveries (
             notification_id, recipient_id, recipient_user_id, channel, template_code,
             rendered_locale, rendered_subject, rendered_body, content_origin, state, queued_at
           ) VALUES ($1, $2, $3, 'whatsapp', $4, $5, $6, $7, 'explicit_snapshot', 'queued', now())
           RETURNING id`,
          [
            res.notification_id,
            recRow.id,
            uid,
            c.template_code ?? "manual_notification",
            locale,
            subject,
            body,
          ],
        );
        const waOutcome = await dispatchWhatsAppDelivery(db, waDeliv.id, { allowFreeText: !c.template_code });
        if (waOutcome.state === "failed") failedCount += 1;
      }
      sentCount += 1;
    }
  }

  const finalStatus = failedCount > 0 ? "partial_failure" : "completed";
  const updatedCampaign = await one(
    db,
    `UPDATE notification_campaigns
     SET status = $2,
         actual_sent_count = $3,
         skipped_count = $4,
         skipped_reasons = $5::jsonb,
         published_at = COALESCE(published_at, now()),
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [c.id, finalStatus, sentCount, skippedReasons.length, JSON.stringify(skippedReasons)],
  );
  return { campaign: updatedCampaign, sent_count: sentCount, skipped_count: skippedReasons.length, failed_count: failedCount };
}

export async function publishOrScheduleNotificationCampaign(
  db: DB,
  actor: Actor,
  campaignId: string,
  sessionHash: string,
) {
  const c = await one<{
    id: string;
    source_kind: string;
    audience_mode: string;
    status: string;
    scheduled_at: string | null;
    frozen_recipient_ids: string[];
  }>(db, `SELECT id, source_kind, audience_mode, status, scheduled_at::text, frozen_recipient_ids FROM notification_campaigns WHERE id = $1 FOR UPDATE`, [campaignId]);
  guard(c.status === "draft", "INVALID_STATE", "Only draft notification campaigns can be published or scheduled.", 409);

  if (["all_customers", "all_staff"].includes(c.audience_mode) || c.source_kind === "announcement") {
    await requireStaffPermission(db, actor, "notifications.broadcast");
    await requireStaffMfa(db, actor, sessionHash, 15);
  } else {
    await requireStaffPermission(db, actor, "notifications.send");
  }

  const isFutureSchedule = c.scheduled_at && new Date(c.scheduled_at).getTime() > Date.now();
  if (isFutureSchedule) {
    const scheduled = await one(
      db,
      `UPDATE notification_campaigns
       SET status = 'scheduled', approved_by = $2, published_at = now(), updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [c.id, actor.id],
    );
    await audit(db, actor, "schedule_notification_campaign", "notification_campaigns", c.id, {
      scheduled_at: c.scheduled_at,
      frozen_recipient_count: c.frozen_recipient_ids.length,
    });
    return { campaign: scheduled, scheduled: true };
  }

  await db.query(`UPDATE notification_campaigns SET approved_by = $2, updated_at = now() WHERE id = $1`, [c.id, actor.id]);
  const res = await dispatchFrozenCampaign(db, c.id);
  await audit(db, actor, "publish_notification_campaign", "notification_campaigns", c.id, {
    sent_count: res.sent_count,
    skipped_count: res.skipped_count,
  });
  return { ...res, scheduled: false };
}

export async function processDueScheduledCampaigns(db: DB): Promise<number> {
  const due = (
    await db.query<{ id: string }>(
      `SELECT id FROM notification_campaigns
       WHERE status = 'scheduled' AND scheduled_at <= now()
       ORDER BY scheduled_at ASC LIMIT 5 FOR UPDATE SKIP LOCKED`,
    )
  ).rows;
  let processed = 0;
  for (const row of due) {
    await dispatchFrozenCampaign(db, row.id);
    processed += 1;
  }
  return processed;
}

export async function cancelNotificationCampaign(db: DB, actor: Actor, campaignId: string) {
  await requireStaffPermission(db, actor, "notifications.send");
  const c = await one<{ id: string; status: string }>(
    db,
    `SELECT id, status FROM notification_campaigns WHERE id = $1 FOR UPDATE`,
    [campaignId],
  );
  guard(["draft", "scheduled"].includes(c.status), "INVALID_STATE", `Cannot cancel campaign in state '${c.status}'.`, 409);
  const cancelled = await one(
    db,
    `UPDATE notification_campaigns
     SET status = 'cancelled', cancelled_by = $2, cancelled_at = now(), updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [campaignId, actor.id],
  );
  await audit(db, actor, "cancel_notification_campaign", "notification_campaigns", campaignId, {});
  return cancelled;
}

export async function retractInAppNotification(db: DB, actor: Actor, masterId: string, rawInput: unknown) {
  await requireStaffPermission(db, actor, "notifications.send");
  const parsed = z.object({ reason: z.string().trim().min(2).max(500) }).parse(rawInput ?? {});
  const isSuperAdmin = actor.roles.includes("super_admin");
  const visibilitySql = isSuperAdmin ? "true" : SCOPED_SUPPORT_FILTER_SQL;
  const master = (
    await db.query<{ id: string }>(
      `SELECT nm.id FROM notification_masters nm WHERE nm.id = $1 AND (${visibilitySql}) FOR UPDATE`,
      [masterId],
    )
  ).rows[0];
  guard(Boolean(master), "NOT_FOUND", "Communication record not found or restricted.", 404);
  const updatedRecipients = await db.query(
    `UPDATE notification_recipients SET retracted_at = now() WHERE notification_id = $1 AND retracted_at IS NULL`,
    [master!.id],
  );
  await db.query(
    `UPDATE notification_channel_deliveries
     SET state = 'cancelled', error_code = 'RETRACTED_IN_APP', error_detail = $2, updated_at = now()
     WHERE notification_id = $1 AND channel = 'in_app' AND state <> 'cancelled'`,
    [master!.id, parsed.reason],
  );
  await audit(db, actor, "retract_in_app_notification", "notification_masters", master!.id, {
    reason: parsed.reason,
    retracted_recipients: updatedRecipients.rowCount ?? 0,
  });
  return { notification_id: master!.id, retracted: true, retracted_recipients: updatedRecipients.rowCount ?? 0 };
}

export async function retryNotificationChannelDelivery(
  db: DB,
  actor: Actor,
  channelDeliveryId: string,
  rawInput: unknown,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "notifications.send");
  const parsed = z.object({ reason: z.string().trim().min(2).max(300) }).parse(rawInput ?? {});
  const isSuperAdmin = actor.roles.includes("super_admin");
  const visibilitySql = isSuperAdmin ? "true" : SCOPED_SUPPORT_FILTER_SQL;
  const deliv = (
    await db.query<{
      id: string;
      channel: string;
      state: string;
      legacy_email_delivery_id: string | null;
    }>(
      `SELECT ncd.id, ncd.channel, ncd.state, ncd.legacy_email_delivery_id
       FROM notification_channel_deliveries ncd
       JOIN notification_masters nm ON nm.id = ncd.notification_id
       WHERE ncd.id = $1 AND (${visibilitySql})
       FOR UPDATE OF ncd`,
      [channelDeliveryId],
    )
  ).rows[0];
  guard(Boolean(deliv), "NOT_FOUND", "Channel delivery record not found or restricted.", 404);
  guard(deliv!.channel !== "in_app", "INVALID_STATE", "In-app deliveries do not support external channel retry.", 409);

  if (deliv!.channel === "email") {
    guard(deliv!.legacy_email_delivery_id, "NOT_FOUND", "No linked legacy email delivery record found to retry.", 404);
    const latestEmail = await one<{ id: string; attempt: number }>(
      db,
      `SELECT id, attempt FROM email_deliveries
       WHERE notification_id = (SELECT notification_id FROM email_deliveries WHERE id = $1)
       ORDER BY attempt DESC LIMIT 1`,
      [deliv!.legacy_email_delivery_id],
    );
    return retryEmailDelivery(db, actor, latestEmail.id, latestEmail.attempt, parsed.reason, sessionHash);
  }

  guard(
    ["failed", "deferred", "unknown"].includes(deliv!.state),
    "INVALID_STATE",
    `Only failed, deferred, or unknown WhatsApp deliveries can be manually retried (current: '${deliv!.state}').`,
    409,
  );
  const waOutcome = await dispatchWhatsAppDelivery(db, deliv!.id, {
    retryActorId: actor.id,
    retryReason: parsed.reason,
  });
  await audit(db, actor, "retry_whatsapp_delivery", "notification_channel_deliveries", deliv!.id, {
    reason: parsed.reason,
    previous_state: deliv!.state,
    outcome_state: waOutcome.state,
  });
  return waOutcome;
}

export async function listNotificationCampaigns(db: Pick<DB, "query">, actor: Actor) {
  await requireStaffPermission(db, actor, "notifications.read_scoped");
  const rows = (
    await db.query(
      `SELECT id, campaign_code, source_kind, status, audience_mode, channels, category, priority,
              subject_en, subject_zh, preview_recipient_count, actual_sent_count, skipped_count,
              scheduled_at::text, timezone, published_at::text, cancelled_at::text, created_at::text
       FROM notification_campaigns
       ORDER BY created_at DESC LIMIT 100`,
    )
  ).rows;
  return { campaigns: rows };
}

export async function sendCorrectionNotification(db: DB, actor: Actor, masterId: string, rawInput: unknown, sessionHash: string) {
  await requireStaffPermission(db, actor, "notifications.send");
  const isSuperAdmin = actor.roles.includes("super_admin");
  const visibilitySql = isSuperAdmin ? "true" : SCOPED_SUPPORT_FILTER_SQL;
  const visibleMaster = (
    await db.query<{ id: string }>(
      `SELECT nm.id FROM notification_masters nm WHERE nm.id = $1 AND (${visibilitySql})`,
      [masterId],
    )
  ).rows[0];
  guard(Boolean(visibleMaster), "NOT_FOUND", "Communication record not found or restricted.", 404);
  const parsed = z
    .object({
      channels: z.array(z.enum(["in_app", "email", "whatsapp"])).min(1).max(3).default(["in_app", "email"]),
      subject_en: z.string().trim().min(1).max(240),
      subject_zh: z.string().trim().min(1).max(240),
      body_en: z.string().trim().min(1).max(4000),
      body_zh: z.string().trim().min(1).max(4000),
      retract_original_in_app: z.boolean().default(true),
      retract_reason: z.string().trim().min(2).max(300).default("Superseded by correction notification."),
    })
    .parse(rawInput ?? {});

  const recs = (
    await db.query<{ recipient_user_id: string }>(
      `SELECT DISTINCT recipient_user_id FROM notification_recipients WHERE notification_id = $1`,
      [masterId],
    )
  ).rows.map((r) => r.recipient_user_id);
  guard(recs.length > 0, "NOT_FOUND", "No recipients found on original notification.", 404);

  if (parsed.retract_original_in_app) {
    await retractInAppNotification(db, actor, masterId, { reason: parsed.retract_reason });
  }
  const drafted = await createOrPreviewNotificationCampaign(db, actor, {
    source_kind: "correction",
    audience_mode: "explicit_users",
    recipient_user_ids: recs,
    channels: parsed.channels,
    subject_en: parsed.subject_en,
    subject_zh: parsed.subject_zh,
    body_en: parsed.body_en,
    body_zh: parsed.body_zh,
    corrects_notification_id: masterId,
  });
  return publishOrScheduleNotificationCampaign(db, actor, String(drafted.campaign.id), sessionHash);
}
