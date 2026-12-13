import { createHash } from "node:crypto";
import { z } from "zod";
import type { DB } from "../db";
import { requireStaffMfa } from "./auth";
import { audit, guard, lock, one, organization, uuid, type Actor } from "./common";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { requireStaffPermission } from "./rbac-admin";
import { canonicalJson } from "./report-facts";

export const STORAGE_BILLING_MODES = [
  "per_item",
  "per_carton",
  "per_volume_cbm",
  "special_manual_quote",
] as const;
export type StorageBillingMode = (typeof STORAGE_BILLING_MODES)[number];

export const STORAGE_TIER_CODES = [
  "light_item",
  "standard_apparel",
  "heavy_apparel",
  "carton_small",
  "carton_medium",
  "carton_large",
  "bulk_cbm",
  "special_manual_quote",
] as const;
export type StorageTierCode = (typeof STORAGE_TIER_CODES)[number];

const TIER_TO_MODE: Record<StorageTierCode, StorageBillingMode> = {
  light_item: "per_item",
  standard_apparel: "per_item",
  heavy_apparel: "per_item",
  carton_small: "per_carton",
  carton_medium: "per_carton",
  carton_large: "per_carton",
  bulk_cbm: "per_volume_cbm",
  special_manual_quote: "special_manual_quote",
};

export const rateScheduleSchema = z.object({
  currency: z.enum(["USD", "CNY"]).default("USD"),
  light_item_cents: z.number().int().min(1).max(100_000).default(15),
  standard_apparel_cents: z.number().int().min(1).max(100_000).default(25),
  heavy_apparel_cents: z.number().int().min(1).max(100_000).default(40),
  carton_small_cents: z.number().int().min(1).max(100_000).default(50),
  carton_medium_cents: z.number().int().min(1).max(100_000).default(100),
  carton_large_cents: z.number().int().min(1).max(100_000).default(200),
  bulk_cbm_cents: z.number().int().min(1).max(500_000).default(600),
  billing_cycle_hours: z.number().int().min(1).max(24).default(24),
  rounding_mode: z.enum(["started_24h_cycle"]).default("started_24h_cycle"),
});

export const reminderScheduleSchema = z.object({
  before_expiry_days: z.array(z.number().int().min(1).max(60)).min(1).max(10).default([5, 3, 1]),
  overdue_days: z.array(z.number().int().min(1).max(180)).min(1).max(10).default([7, 15, 30, 60]),
});

export const saveStoragePolicyDraftSchema = z.object({
  policy_code: z.string().trim().min(3).max(40).regex(/^[A-Z0-9_-]+$/).default("ORDINARY-DEFAULT"),
  timezone: z.string().trim().min(3).max(64).default("Asia/Shanghai"),
  ordinary_free_days: z.number().int().min(1).max(365).default(15),
  bulk_free_days: z.number().int().min(1).max(365).default(15),
  waiting_default_days: z.number().int().min(1).max(365).default(15),
  statement_cycle_days: z.number().int().min(1).max(365).default(30),
  rate_schedule: rateScheduleSchema.optional(),
  reminder_schedule: reminderScheduleSchema.optional(),
  notes: z.string().trim().max(1000).optional(),
});

export const startWaitingClockSchema = z.object({
  order_id: z.string().uuid().optional(),
  order_line_id: z.string().uuid().optional(),
  free_days_override: z.number().int().min(1).max(365).optional(),
  tier_code: z.enum(STORAGE_TIER_CODES).default("standard_apparel"),
  volume_cbm: z.number().positive().max(1000).optional(),
  reason: z.string().trim().min(2).max(400),
  started_at: z.string().datetime().optional(),
});

export const transitionClockSchema = z.object({
  action: z.enum([
    "resolve_return_responsibility",
    "pause_platform_outbound",
    "pause_platform_delay",
    "pause_manual_quote",
    "resume_from_platform_pause",
    "customer_cancel_or_awaiting_payment",
    "stop_dispatched",
    "stop_cancelled",
  ]),
  return_responsibility: z.enum(["customer", "platform", "carrier", "seller"]).optional(),
  return_tier: z.enum(["light_item", "standard_apparel", "heavy_apparel"]).optional(),
  effective_at: z.string().datetime().optional(),
  reason: z.string().trim().min(2).max(400),
});

export const changeBillingSegmentSchema = z.object({
  tier_code: z.enum(STORAGE_TIER_CODES),
  quantity_units: z.number().positive().max(10_000).default(1),
  volume_cbm: z.number().positive().max(1000).optional(),
  effective_from: z.string().datetime().optional(),
  reason: z.string().trim().min(2).max(300),
});

export const waiveStorageFeeSchema = z.object({
  entry_kind: z.enum(["waiver", "reversal"]).default("waiver"),
  amount_cents: z.number().int().min(1).max(10_000_000),
  reason: z.string().trim().min(3).max(500),
});

export type RateSchedule = z.infer<typeof rateScheduleSchema>;
export type ReminderSchedule = z.infer<typeof reminderScheduleSchema>;

const DEFAULT_RATE_SCHEDULE: RateSchedule = rateScheduleSchema.parse({});
const DEFAULT_REMINDER_SCHEDULE: ReminderSchedule = reminderScheduleSchema.parse({});

export function simulateStorageRateThresholds(rates: RateSchedule) {
  const examples = [
    { scenario: "single_standard_10d", mode: "per_item", qty: 1, days: 10, total_cents: rates.standard_apparel_cents * 10 },
    { scenario: "carton_small_0_04cbm_vs_bulk", carton_daily_cents: rates.carton_small_cents, cbm_daily_cents: Math.round(rates.bulk_cbm_cents * 0.04) },
    { scenario: "carton_medium_0_12cbm_vs_bulk", carton_daily_cents: rates.carton_medium_cents, cbm_daily_cents: Math.round(rates.bulk_cbm_cents * 0.12) },
    { scenario: "carton_large_0_28cbm_vs_bulk", carton_daily_cents: rates.carton_large_cents, cbm_daily_cents: Math.round(rates.bulk_cbm_cents * 0.28) },
    { scenario: "bulk_1_5cbm_daily", cbm: 1.5, total_daily_cents: Math.round(rates.bulk_cbm_cents * 1.5) },
  ];
  const warnings: string[] = [];
  if (rates.carton_small_cents > rates.carton_medium_cents || rates.carton_medium_cents > rates.carton_large_cents) {
    warnings.push("CARTON_TIER_ORDER_INVERSION");
  }
  return { examples, warnings };
}

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function unitRateFromSnapshot(snapshot: Record<string, unknown>, tier: StorageTierCode): {
  unit_rate_cents: number;
  currency: "USD" | "CNY";
} {
  const ratesRaw =
    snapshot.rate_schedule && typeof snapshot.rate_schedule === "object"
      ? (snapshot.rate_schedule as Record<string, unknown>)
      : DEFAULT_RATE_SCHEDULE;
  const currency = ratesRaw.currency === "CNY" ? "CNY" : "USD";
  if (tier === "special_manual_quote") return { unit_rate_cents: 0, currency };
  const map: Record<Exclude<StorageTierCode, "special_manual_quote">, number> = {
    light_item: Number(ratesRaw.light_item_cents ?? DEFAULT_RATE_SCHEDULE.light_item_cents),
    standard_apparel: Number(ratesRaw.standard_apparel_cents ?? DEFAULT_RATE_SCHEDULE.standard_apparel_cents),
    heavy_apparel: Number(ratesRaw.heavy_apparel_cents ?? DEFAULT_RATE_SCHEDULE.heavy_apparel_cents),
    carton_small: Number(ratesRaw.carton_small_cents ?? DEFAULT_RATE_SCHEDULE.carton_small_cents),
    carton_medium: Number(ratesRaw.carton_medium_cents ?? DEFAULT_RATE_SCHEDULE.carton_medium_cents),
    carton_large: Number(ratesRaw.carton_large_cents ?? DEFAULT_RATE_SCHEDULE.carton_large_cents),
    bulk_cbm: Number(ratesRaw.bulk_cbm_cents ?? DEFAULT_RATE_SCHEDULE.bulk_cbm_cents),
  };
  return { unit_rate_cents: Math.max(0, Math.round(map[tier])), currency };
}

function defaultPolicySnapshot() {
  return {
    policy_version_id: null as string | null,
    semantic_version: "ORDINARY-DEFAULT@draft-default",
    timezone: "Asia/Shanghai",
    ordinary_free_days: 15,
    bulk_free_days: 15,
    waiting_default_days: 15,
    statement_cycle_days: 30,
    rate_schedule: DEFAULT_RATE_SCHEDULE,
    reminder_schedule: DEFAULT_REMINDER_SCHEDULE,
  };
}

export async function resolveActivePublishedPolicySnapshot(db: Pick<DB, "query">, policyCode = "ORDINARY-DEFAULT") {
  const pub = (
    await db.query<{
      id: string;
      semantic_version: string;
      timezone: string;
      ordinary_free_days: number;
      bulk_free_days: number;
      waiting_default_days: number;
      statement_cycle_days: number;
      rate_schedule: RateSchedule;
      reminder_schedule: ReminderSchedule;
    }>(
      `SELECT id, semantic_version, timezone, ordinary_free_days, bulk_free_days,
              waiting_default_days, statement_cycle_days, rate_schedule, reminder_schedule
       FROM storage_policy_versions
       WHERE policy_code = $1 AND status = 'published'
       LIMIT 1`,
      [policyCode],
    )
  ).rows[0];
  if (!pub) return defaultPolicySnapshot();
  return {
    policy_version_id: pub.id,
    semantic_version: pub.semantic_version,
    timezone: pub.timezone,
    ordinary_free_days: pub.ordinary_free_days,
    bulk_free_days: pub.bulk_free_days,
    waiting_default_days: pub.waiting_default_days,
    statement_cycle_days: pub.statement_cycle_days,
    rate_schedule: pub.rate_schedule,
    reminder_schedule: pub.reminder_schedule,
  };
}

export async function buildLockedOrderStoragePolicySnapshot(
  db: Pick<DB, "query">,
  legacyBookStorage?: Record<string, unknown> | null,
) {
  const active = await resolveActivePublishedPolicySnapshot(db, "ORDINARY-DEFAULT");
  const legacyDaysRaw = Number(legacyBookStorage?.free_days);
  const freeDays =
    active.policy_version_id || !Number.isInteger(legacyDaysRaw) || legacyDaysRaw < 0 || legacyDaysRaw > 365
      ? active.ordinary_free_days
      : legacyDaysRaw;
  return {
    policy_version_id: active.policy_version_id,
    policy_version: active.semantic_version,
    free_days: freeDays,
    bulk_free_days: active.bulk_free_days,
    waiting_default_days: active.waiting_default_days,
    statement_cycle_days: active.statement_cycle_days,
    timezone: active.timezone,
    rate_schedule: active.rate_schedule,
    reminder_schedule: active.reminder_schedule,
    ...(typeof legacyBookStorage?.overdue_daily_cents === "number"
      ? { overdue_daily_cents: legacyBookStorage.overdue_daily_cents }
      : {}),
    ...(typeof legacyBookStorage?.label_zh === "string" ? { label_zh: legacyBookStorage.label_zh } : {}),
    ...(typeof legacyBookStorage?.label_en === "string" ? { label_en: legacyBookStorage.label_en } : {}),
  };
}

async function resolveWarehouseIdForItem(db: Pick<DB, "query">, itemId: string): Promise<string | null> {
  const row = (
    await db.query<{ warehouse_id: string | null }>(
      `SELECT COALESCE(sl.warehouse_id, p.warehouse_id)::text AS warehouse_id
       FROM warehouse_items w
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       LEFT JOIN packages p ON p.id = w.package_id
       WHERE w.id = $1`,
      [itemId],
    )
  ).rows[0];
  return row?.warehouse_id ?? null;
}

// ---------- 1. Storage Policy Configuration, SoD Publish & Rollback (PAGE-M26 / PAGE-W12) ----------

export async function getPublicStoragePolicySummary(db: Pick<DB, "query">) {
  const active = await resolveActivePublishedPolicySnapshot(db, "ORDINARY-DEFAULT");
  return {
    is_published_policy: Boolean(active.policy_version_id),
    semantic_version: active.semantic_version,
    timezone: active.timezone,
    ordinary_free_days: active.ordinary_free_days,
    bulk_free_days: active.bulk_free_days,
    waiting_default_days: active.waiting_default_days,
    statement_cycle_days: active.statement_cycle_days,
    rate_schedule: active.rate_schedule,
    reminder_schedule: active.reminder_schedule,
    golden_sample_policy_summary: {
      included_with_ordinary_free_days: false,
      note_en: "Golden Sample long-term storage uses an independent paid contract after sealing/approval; regular orders start their free days only after the official QA-approved report is published.",
      note_zh: "确认样长期保存采用独立批准封存与付费合同体系，不包含在普通 15 天免费期内；普通与大货实物仅自正式 QA 报告可访问时起算免费保管期。",
    },
  };
}

export async function listStoragePolicies(db: DB, actor: Actor) {
  await requireStaffPermission(db, actor, "storage.policy_manage");
  const versions = (
    await db.query(
      `SELECT id, policy_code, version_no, semantic_version, status, timezone,
              ordinary_free_days, bulk_free_days, waiting_default_days, statement_cycle_days,
              rate_schedule, reminder_schedule, config_hash, simulation_summary,
              created_by, submitted_by, submitted_at, published_by, published_at, superseded_at, notes, created_at
       FROM storage_policy_versions
       ORDER BY policy_code ASC, version_no DESC`,
    )
  ).rows;
  return { versions };
}

export async function seedDefaultStoragePolicyDraft(db: DB, actor: Actor) {
  await requireStaffPermission(db, actor, "storage.policy_manage");
  const existing = (
    await db.query(`SELECT id, semantic_version, status FROM storage_policy_versions WHERE policy_code = 'ORDINARY-DEFAULT' LIMIT 1`)
  ).rows[0];
  if (existing) {
    return { created: false, policy: existing };
  }
  const sim = simulateStorageRateThresholds(DEFAULT_RATE_SCHEDULE);
  const configHash = sha256Hex(
    canonicalJson({
      timezone: "Asia/Shanghai",
      ordinary_free_days: 15,
      bulk_free_days: 15,
      waiting_default_days: 15,
      statement_cycle_days: 30,
      rate_schedule: DEFAULT_RATE_SCHEDULE,
      reminder_schedule: DEFAULT_REMINDER_SCHEDULE,
    }),
  );
  const row = await one(
    db,
    `INSERT INTO storage_policy_versions (
       policy_code, version_no, semantic_version, status, timezone,
       ordinary_free_days, bulk_free_days, waiting_default_days, statement_cycle_days,
       rate_schedule, reminder_schedule, config_hash, simulation_summary, created_by, notes
     ) VALUES (
       'ORDINARY-DEFAULT', 1, 'ORDINARY-DEFAULT@v1', 'draft', 'Asia/Shanghai',
       15, 15, 15, 30,
       $1::jsonb, $2::jsonb, $3, $4::jsonb, $5, 'Default 15-day ordinary/bulk storage policy draft'
     )
     RETURNING *`,
    [
      canonicalJson(DEFAULT_RATE_SCHEDULE),
      canonicalJson(DEFAULT_REMINDER_SCHEDULE),
      configHash,
      canonicalJson(sim),
      actor.id,
    ],
  );
  await audit(db, actor, "seed_storage_policy_draft", "storage_policy_version", String(row.id), {
    semantic_version: row.semantic_version,
  });
  return { created: true, policy: row };
}

export async function saveStoragePolicyDraft(db: DB, actor: Actor, rawInput: unknown) {
  await requireStaffPermission(db, actor, "storage.policy_manage");
  const input = saveStoragePolicyDraftSchema.parse(rawInput ?? {});
  const rates = rateScheduleSchema.parse(input.rate_schedule ?? DEFAULT_RATE_SCHEDULE);
  const reminders = reminderScheduleSchema.parse(input.reminder_schedule ?? DEFAULT_REMINDER_SCHEDULE);
  const sim = simulateStorageRateThresholds(rates);
  guard(
    sim.warnings.length === 0,
    "STORAGE_POLICY_RATE_INVERSION",
    `Rate schedule has carton tier inversion warnings: ${sim.warnings.join(", ")}`,
    422,
  );

  const nextNo =
    (
      await db.query<{ next_no: number }>(
        `SELECT COALESCE(MAX(version_no), 0) + 1 AS next_no FROM storage_policy_versions WHERE policy_code = $1`,
        [input.policy_code],
      )
    ).rows[0]?.next_no ?? 1;
  const semanticVersion = `${input.policy_code}@v${nextNo}`;
  const configHash = sha256Hex(
    canonicalJson({
      timezone: input.timezone,
      ordinary_free_days: input.ordinary_free_days,
      bulk_free_days: input.bulk_free_days,
      waiting_default_days: input.waiting_default_days,
      statement_cycle_days: input.statement_cycle_days,
      rate_schedule: rates,
      reminder_schedule: reminders,
    }),
  );

  const row = await one(
    db,
    `INSERT INTO storage_policy_versions (
       policy_code, version_no, semantic_version, status, timezone,
       ordinary_free_days, bulk_free_days, waiting_default_days, statement_cycle_days,
       rate_schedule, reminder_schedule, config_hash, simulation_summary, created_by, notes
     ) VALUES ($1,$2,$3,'draft',$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12::jsonb,$13,$14)
     RETURNING *`,
    [
      input.policy_code,
      nextNo,
      semanticVersion,
      input.timezone,
      input.ordinary_free_days,
      input.bulk_free_days,
      input.waiting_default_days,
      input.statement_cycle_days,
      canonicalJson(rates),
      canonicalJson(reminders),
      configHash,
      canonicalJson(sim),
      actor.id,
      input.notes ?? null,
    ],
  );
  await audit(db, actor, "create_storage_policy_draft", "storage_policy_version", String(row.id), {
    semantic_version: semanticVersion,
  });
  return row;
}

export async function submitStoragePolicyVersion(db: DB, actor: Actor, policyVersionId: string) {
  await requireStaffPermission(db, actor, "storage.policy_manage");
  const row = await one<{ id: string; status: string }>(
    db,
    `SELECT id, status FROM storage_policy_versions WHERE id = $1 FOR UPDATE`,
    [policyVersionId],
  );
  guard(row.status === "draft", "STORAGE_POLICY_INVALID_STATE", "Only draft storage policies can be submitted.", 409);
  const updated = await one(
    db,
    `UPDATE storage_policy_versions
     SET status = 'submitted', submitted_by = $2, submitted_at = now(), updated_at = now()
     WHERE id = $1 RETURNING *`,
    [row.id, actor.id],
  );
  await audit(db, actor, "submit_storage_policy", "storage_policy_version", row.id, {});
  return updated;
}

export async function publishStoragePolicyVersion(
  db: DB,
  actor: Actor,
  policyVersionId: string,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "storage.policy_publish");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const target = await one<{
    id: string;
    policy_code: string;
    status: string;
    created_by: string;
    submitted_by: string | null;
  }>(
    db,
    `SELECT id, policy_code, status, created_by, submitted_by
     FROM storage_policy_versions WHERE id = $1 FOR UPDATE`,
    [policyVersionId],
  );
  guard(
    target.status === "submitted",
    "STORAGE_POLICY_INVALID_STATE",
    "Storage policy must be in 'submitted' status before publishing.",
    409,
  );
  guard(
    target.created_by !== actor.id && target.submitted_by !== actor.id,
    "STORAGE_POLICY_SOD_VIOLATION",
    "Independent approver required: policy creator or submitter cannot publish their own storage policy.",
    403,
  );

  await db.query(
    `UPDATE storage_policy_versions
     SET status = 'superseded', superseded_at = now(), updated_at = now()
     WHERE policy_code = $1 AND status = 'published' AND id <> $2`,
    [target.policy_code, target.id],
  );

  const published = await one(
    db,
    `UPDATE storage_policy_versions
     SET status = 'published', published_by = $2, published_at = now(), updated_at = now()
     WHERE id = $1 RETURNING *`,
    [target.id, actor.id],
  );
  await audit(db, actor, "publish_storage_policy", "storage_policy_version", target.id, {
    policy_code: target.policy_code,
  });
  return published;
}

// ---------- 2. Post-Report & Customer-Waiting Clock Starts (STG-01 / STG-02) ----------

// Both report formats use the same authoritative commitment and custody scope.
// A paid immutable quote may restore an absent order snapshot, never overrule
// a conflicting one. No published-at-time global fallback is allowed (§64.1).
export async function prepareReportStorage(
  db: DB, params: { orgId: string; orderId: string; orderLineId?: string; compiledBatchId?: string | null },
) {
  const order = await one<{ terms: Record<string, unknown> | null; started_at: string }>(db,
    `SELECT commercial_snapshot->'storage_policy_snapshot' AS terms, now()::text AS started_at
     FROM orders WHERE id=$1 AND org_id=$2 FOR UPDATE`, [params.orderId, params.orgId]);
  const paid = (await db.query<{ terms: Record<string, unknown> }>(
    `SELECT frozen_snapshot->'storage_policy_snapshot' AS terms
     FROM commerce_quote_receivable_links WHERE order_id=$1 AND org_id=$2 AND status='paid'
       AND frozen_snapshot ? 'storage_policy_snapshot' ORDER BY created_at,id FOR SHARE`,
    [params.orderId, params.orgId])).rows;
  const supplied = [order.terms, ...paid.map(p => p.terms)]
    .filter((v): v is Record<string, unknown> => v != null && canonicalJson(v) !== "{}");
  const normalized = supplied.map(t => {
    const values = [t.free_days, t.free_storage_days, t.free_storage_days_default]
      .filter(v => v !== undefined)
      .map(v => typeof v === "string" && /^\d{1,3}$/.test(v) ? Number(v) : v);
    const days = values[0];
    if (typeof days !== "number" || !Number.isInteger(days) || days < 0 || days > 365 ||
        values.some(n => n !== days)) return null;
    // Preserve contractual days even when older forms lack a tariff. Such
    // items stay on manual pricing until a rate is separately established.
    const timezone = t.timezone ?? "Asia/Shanghai";
    if (typeof timezone !== "string" || !timezone.trim()) return null;
    return { ...t, free_days: days, timezone };
  });
  let terms: Record<string, unknown> | null = normalized[0] ?? null;
  if (terms && (normalized.some(t => !t || canonicalJson(t) !== canonicalJson(terms)) ||
      !(await db.query("SELECT 1 FROM pg_timezone_names WHERE name=$1", [terms.timezone])).rowCount)) terms = null;
  if (terms?.policy_version_id != null &&
      (typeof terms.policy_version_id !== "string" || !(await db.query(
        "SELECT 1 FROM storage_policy_versions WHERE id::text=$1 AND status IN ('published','superseded')",
        [terms.policy_version_id])).rowCount)) terms = null;
  const source = !terms ? "review_required" : order.terms === supplied[0] ? "order_commercial_snapshot" : "paid_quote_snapshot";
  const items = (await db.query<{ id: string; order_line_id: string; category: string }>(
    `SELECT w.id,l.id AS order_line_id,c.slug AS category
     FROM order_lines l JOIN order_line_item_links a ON a.order_line_id=l.id AND a.unlinked_at IS NULL
     JOIN warehouse_items w ON w.id=a.item_id AND w.org_id=l.org_id
     JOIN categories c ON c.id=l.category_id
     WHERE l.order_id=$1 AND l.org_id=$2 AND ($3::uuid IS NULL OR l.id=$3)
       AND w.custody_state IN ('received','stored')
       AND w.storage_until IS NULL AND w.sampling_disposition NOT IN ('uninspected_custody_only','replaced_out')
       AND EXISTS (SELECT 1 FROM inspection_tasks t WHERE t.order_line_id=l.id AND t.state='QA_APPROVED'
         AND ($4::uuid IS NULL OR t.compiled_batch_id=$4)
         AND (t.assignment_id=a.id OR EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id=t.group_id AND gm.assignment_id=a.id)))
       AND NOT EXISTS (SELECT 1 FROM storage_custody_clocks c WHERE c.warehouse_item_id=w.id AND
         ((c.clock_kind='return_reintake' AND c.status NOT IN ('dispatched_stopped','cancelled_stopped')) OR
          (c.clock_kind='post_report_free' AND c.status <> 'cancelled_stopped')))
       AND NOT EXISTS (SELECT 1 FROM golden_sample_benchmarks g WHERE g.item_id = w.id
         AND g.state IN ('qa_approved','sealed','contract_pending_payment','active','frozen','expired'))
     ORDER BY l.id,w.id FOR UPDATE OF w`,
    [params.orderId, params.orgId, params.orderLineId ?? null, params.compiledBatchId ?? null])).rows;
  const until = terms && items.length ? (await one<{ until_at: string }>(db,
    `SELECT (((now() AT TIME ZONE $1) + make_interval(days => $2)) AT TIME ZONE $1)::text AS until_at`,
    [terms.timezone, terms.free_days])).until_at : null;
  return { ...params, items, source, terms, startedAt: order.started_at, until };
}

export async function startLegacyReportStorage(
  db: DB, params: { orgId: string; orderId: string; versionId: string; actorId: string },
) {
  await startPostReportStorageClockForRelease(db, await prepareReportStorage(db, params), {
    legacyVersionId: params.versionId, businessReportId: null, releaseId: null, actorId: params.actorId,
  });
}

async function listPendingStorageReviews(
  db: DB, orgId: string | null, orderId: string | null, warehouses: string[] | null,
) {
  return (await db.query<{ item_code:string; order_public_no:string; reason:string }>(
    `SELECT w.code AS item_code,o.public_no AS order_public_no,a.after->>'reason' AS reason
     FROM audit_events a JOIN warehouse_items w ON w.id=a.entity_id
     JOIN orders o ON o.id::text=a.after->>'order_id' AND o.org_id=w.org_id
     LEFT JOIN storage_locations sl ON sl.id=w.location_id LEFT JOIN packages p ON p.id=w.package_id
     WHERE a.action='report_storage_review_required' AND a.entity_type='warehouse_items'
       AND w.custody_state IN ('received','stored')
       AND ($1::uuid IS NULL OR o.org_id=$1) AND ($2::uuid IS NULL OR o.id=$2)
       AND ($3::uuid[] IS NULL OR COALESCE(sl.warehouse_id,p.warehouse_id)=ANY($3))
       AND NOT EXISTS (SELECT 1 FROM storage_custody_clocks c
         JOIN storage_billing_segments seg ON seg.clock_id=c.id AND seg.effective_to IS NULL
         WHERE c.warehouse_item_id=w.id AND c.order_id=o.id AND c.clock_kind='post_report_free'
           AND c.status NOT IN ('cancelled_stopped','dispatched_stopped') AND seg.billing_mode<>'special_manual_quote')
     ORDER BY a.at DESC,w.code LIMIT 200`, [orgId, orderId, warehouses])).rows;
}

export async function startPostReportStorageClockForRelease(
  db: DB,
  plan: Awaited<ReturnType<typeof prepareReportStorage>>,
  identity: { actorId: string } & (
    { businessReportId: string; releaseId: string; legacyVersionId?: never } |
    { businessReportId: null; releaseId: null; legacyVersionId: string }
  ),
) {
  const params = { ...plan, ...identity };
  const startedClocks: Array<Record<string, unknown>> = [];
  for (const {id: itemId, order_line_id: orderLineId, category} of plan.items) {
    const lockedSnapshot = {
      ...plan.terms, source: plan.source, category,
      ...(identity.legacyVersionId ? { legacy_report_version_id: identity.legacyVersionId } : { report_release_id: identity.releaseId }),
      free_days: plan.terms?.free_days, timezone: plan.terms?.timezone, policy_version_id: plan.terms?.policy_version_id,
    };
    // §64.5 Mutual exclusion: Golden Sample benchmark items NEVER auto-enter ordinary storage billing clocks
    const goldenLock = (
      await db.query<{ id: string }>(
        `SELECT id FROM golden_sample_benchmarks
         WHERE item_id = $1 AND state IN ('qa_approved', 'sealed', 'contract_pending_payment', 'active', 'frozen', 'expired')
         LIMIT 1`,
        [itemId],
      )
    ).rows[0];
    if (goldenLock) continue;

    // Idempotency: if a post_report_free clock already exists for this item, NEVER reset it
    const existingPostReport = (
      await db.query(
        `SELECT id FROM storage_custody_clocks
         WHERE warehouse_item_id = $1 AND clock_kind = 'post_report_free'
           AND status NOT IN ('cancelled_stopped')
         LIMIT 1`,
        [itemId],
      )
    ).rows[0];
    if (existingPostReport) continue;

    // Close any non-stopped prior clock (customer_waiting / overdue_accruing / paused) at release boundary without double-charging (§64.2)
    const liveWaiting = (
      await db.query<{ id: string; status: string }>(
        `SELECT id, status FROM storage_custody_clocks
         WHERE warehouse_item_id = $1 AND status NOT IN ('dispatched_stopped', 'cancelled_stopped')
         FOR UPDATE`,
        [itemId],
      )
    ).rows[0];
    if (liveWaiting) {
      await db.query(
        `UPDATE storage_billing_segments
         SET effective_to = GREATEST(effective_from, $2::timestamptz)
         WHERE clock_id = $1 AND effective_to IS NULL`,
        [liveWaiting.id, params.startedAt],
      );
      await db.query(
        `UPDATE storage_custody_clocks
         SET status = 'cancelled_stopped',
             paused_started_at = NULL,
             paused_responsibility = NULL,
             stopped_at = $2::timestamptz,
             stop_reason = 'switched_to_post_report_free_clock',
             updated_at = now()
         WHERE id = $1`,
        [liveWaiting.id, params.startedAt],
      );
      await db.query(
        `INSERT INTO storage_clock_events (
           clock_id, org_id, warehouse_item_id, event_type, previous_status, new_status,
           responsibility, effective_at, actor_id, reason
         ) VALUES ($1, $2, $3, 'waiting_switched_to_post_report', $4, 'cancelled_stopped', 'system', $5::timestamptz, $6, $7)`,
        [
          liveWaiting.id,
          params.orgId,
          itemId,
          liveWaiting.status,
          params.startedAt,
          params.actorId,
          "Formal inspection report released; switched from waiting clock without double-billing.",
        ],
      );
    }

    const rates = plan.terms?.rate_schedule as Record<string, unknown> | undefined;
    const cents = rates?.standard_apparel_cents;
    const manualRate = category !== "apparel" || plan.terms?.policy_version === "ORDINARY-DEFAULT@draft-default" ||
      typeof cents !== "number" || !Number.isSafeInteger(cents) || cents <= 0 || cents > 100000 ||
      (rates?.currency !== "USD" && rates?.currency !== "CNY");
    if (!plan.terms || manualRate) {
      await audit(db, null, "report_storage_review_required", "warehouse_items", itemId, {
        order_id: params.orderId, report_version_id: identity.legacyVersionId, release_id: identity.releaseId,
        reason: plan.terms ? "rate_unverified" : "terms_unverified",
      });
      // Never fabricate an expiry, billing segment or reminder.
      if (!plan.terms) continue;
    }
    const effectiveDays = Number(lockedSnapshot.free_days);
    const timezone = String(lockedSnapshot.timezone);
    const freeUntilTs = plan.until!;
    await db.query(
      `UPDATE warehouse_items SET storage_until = $2::timestamptz WHERE id = $1`,
      [itemId, freeUntilTs],
    );

    const clock = await one<Record<string, unknown>>(
      db,
      `INSERT INTO storage_custody_clocks (
         org_id, warehouse_item_id, order_id, order_line_id, business_report_id, initial_release_id,
         clock_kind, status, policy_version_id, locked_policy_snapshot, policy_timezone,
         free_window_days, free_started_at, free_until_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         'post_report_free', 'free_active', $7, $8::jsonb, $9,
         $10, $11::timestamptz, $12::timestamptz
       )
       RETURNING *`,
      [
        params.orgId,
        itemId,
        params.orderId,
        orderLineId,
        params.businessReportId,
        params.releaseId,
        typeof lockedSnapshot.policy_version_id === "string" ? lockedSnapshot.policy_version_id : null,
        canonicalJson(lockedSnapshot),
        timezone,
        effectiveDays,
        params.startedAt,
        freeUntilTs,
      ],
    );

    const rateInfo = unitRateFromSnapshot(lockedSnapshot, manualRate ? "special_manual_quote" : "standard_apparel");
    await db.query(
      `INSERT INTO storage_billing_segments (
         clock_id, org_id, warehouse_item_id, billing_mode, tier_code,
         unit_rate_cents, quantity_units, currency, effective_from, change_reason, created_by
       ) VALUES (
         $1, $2, $3, $8, $9,
         $4, 1, $5, $6::timestamptz, 'initial_post_report_segment', $7
       )`,
      [clock.id, params.orgId, itemId, rateInfo.unit_rate_cents, rateInfo.currency, params.startedAt, params.actorId,
        manualRate ? "special_manual_quote" : "per_item", manualRate ? "special_manual_quote" : "standard_apparel"],
    );

    await db.query(
      `INSERT INTO storage_clock_events (
         clock_id, org_id, warehouse_item_id, event_type, previous_status, new_status,
         responsibility, effective_at, free_until_after, actor_id, reason
       ) VALUES (
         $1, $2, $3, 'report_published_free_started', NULL, 'free_active',
         'system', $4::timestamptz, $5::timestamptz, $6, 'Started free custody window after QA-approved initial report publish'
       )`,
      [clock.id, params.orgId, itemId, params.startedAt, freeUntilTs, params.actorId],
    );

    await db.query(
      `INSERT INTO storage_reminder_dispatches (clock_id, org_id, reminder_key, stage_code, scheduled_for)
       VALUES ($1, $2, $3, 'report_published_free_started', $4::timestamptz)
       ON CONFLICT (clock_id, reminder_key) DO NOTHING`,
      [clock.id, params.orgId, `start:${clock.id}`, params.startedAt],
    );

    startedClocks.push(clock);
  }
  return { started_clocks: startedClocks };
}

// `64.2: accepting the post-report free period is NOT permission to bill
// earlier waiting. Resolve only an explicit historical agreement: the same
// customer, linked item, frozen terms, consent and then-effective tariff.
// This is a read of existing evidence, not a way for staff to grant consent.
const waitingAgreement = `
  SELECT o.id AS order_id, l.id AS order_line_id, cat.slug AS category,
         a.id AS consent_id, terms.id AS terms_version_id,
         p.id AS policy_version_id, p.semantic_version AS policy_version,
         p.waiting_default_days AS free_days, p.timezone, p.rate_schedule, p.reminder_schedule
  FROM warehouse_items w
  JOIN packages pkg ON pkg.id=w.package_id AND pkg.org_id=w.org_id
  JOIN order_line_item_links link ON link.item_id=w.id AND link.org_id=w.org_id
    AND link.linked_at<=r.started_at AND link.unlinked_at IS NULL
  JOIN order_lines l ON l.id=link.order_line_id AND l.org_id=w.org_id
  JOIN categories cat ON cat.id=l.category_id
  JOIN orders o ON o.id=l.order_id AND o.org_id=w.org_id
  JOIN memberships m ON m.org_id=o.org_id AND m.user_id=o.created_by
  JOIN LATERAL (
    SELECT * FROM consents WHERE order_id=o.id AND user_id=o.created_by
      AND created_at<=o.paid_at ORDER BY created_at DESC,id DESC LIMIT 1
  ) a ON true
  JOIN terms_versions terms ON terms.kind='terms' AND terms.id=ANY(a.terms_version_ids)
    AND terms.id::text=o.commercial_snapshot->>'terms_version_id'
    AND terms.effective_at<=a.created_at
  JOIN storage_policy_versions p ON p.id::text=a.acknowledgements->>'waiting_policy_version_id'
    AND p.policy_code='ORDINARY-DEFAULT' AND p.status IN ('published','superseded')
    AND p.published_at<=a.created_at AND (p.superseded_at IS NULL OR p.superseded_at>a.created_at)
  WHERE w.id=r.item_id AND w.org_id=r.org_id AND w.received_at<=r.started_at AND pkg.received_at<=r.started_at
    AND (r.order_id IS NULL OR o.id=r.order_id) AND (r.order_line_id IS NULL OR l.id=r.order_line_id)
    AND o.created_at<=a.created_at AND o.paid_at<=r.started_at AND r.started_at<=clock_timestamp()
    AND (o.report_published_at IS NULL OR o.report_published_at>r.started_at)
    AND a.acknowledgements->'terms_accepted'='true'::jsonb
    AND o.commercial_snapshot->'acknowledgements'=a.acknowledgements
    AND o.commercial_snapshot->'terms_version_ids'=to_jsonb(a.terms_version_ids)
    AND o.commercial_snapshot->'storage_policy_snapshot' @> jsonb_build_object(
      'policy_version_id',p.id,'policy_version',p.semantic_version,'timezone',p.timezone,
      'waiting_default_days',p.waiting_default_days,'rate_schedule',p.rate_schedule)
    AND o.commercial_snapshot->'storage_policy_snapshot'->'rate_schedule'=p.rate_schedule
    AND p.rate_schedule->'billing_cycle_hours'='24'::jsonb
    AND p.rate_schedule->>'rounding_mode'='started_24h_cycle'
    AND p.rate_schedule->>'currency' IN ('USD','CNY')
    AND NOT EXISTS (
      SELECT 1 FROM commerce_quote_receivable_links q WHERE q.order_id=o.id AND q.org_id=o.org_id AND q.status='paid'
        AND (q.frozen_snapshot->'storage_policy_snapshot' IS DISTINCT FROM o.commercial_snapshot->'storage_policy_snapshot'
          OR q.frozen_snapshot->'acknowledgements' IS DISTINCT FROM a.acknowledgements)
    )`;

async function unverifiedWaitingClocks(db: DB, clockIds: string[]) {
  if (!clockIds.length) return new Set<string>();
  const rows = await db.query<{ id:string }>(
    `SELECT c.id FROM storage_custody_clocks c
      CROSS JOIN LATERAL (SELECT c.warehouse_item_id item_id,c.org_id,c.order_id,c.order_line_id,c.free_started_at started_at) r
      LEFT JOIN LATERAL (${waitingAgreement}) p ON p.order_id=c.order_id AND p.order_line_id=c.order_line_id
        AND p.policy_version_id=c.policy_version_id AND p.timezone=c.policy_timezone AND p.free_days=c.free_window_days
        AND c.locked_policy_snapshot->'rate_schedule'=p.rate_schedule
        AND c.locked_policy_snapshot->>'policy_version_id'=p.policy_version_id::text
        AND c.locked_policy_snapshot->>'policy_version'=p.policy_version
        AND c.locked_policy_snapshot->>'consent_id'=p.consent_id::text
        AND c.locked_policy_snapshot->>'terms_version_id'=p.terms_version_id::text
        AND c.free_until_at>=((c.free_started_at AT TIME ZONE p.timezone)+make_interval(days=>p.free_days)) AT TIME ZONE p.timezone
        AND NOT EXISTS (SELECT 1 FROM storage_billing_segments s WHERE s.clock_id=c.id AND s.billing_mode<>'special_manual_quote'
          AND (s.org_id<>c.org_id OR s.warehouse_item_id<>c.warehouse_item_id
            OR s.unit_rate_cents<=0 OR to_jsonb(s.unit_rate_cents) IS DISTINCT FROM p.rate_schedule->(s.tier_code||'_cents')
            OR s.currency<>p.rate_schedule->>'currency' OR (s.tier_code LIKE '%apparel' AND p.category<>'apparel')))
      WHERE c.id=ANY($1::uuid[]) AND c.clock_kind='customer_waiting' AND p.consent_id IS NULL`,[clockIds]);
  return new Set(rows.rows.map(row=>row.id));
}

const waitingReviewMessage = "Confirm the customer's original waiting-period terms and price before billing.";

export async function startCustomerWaitingClock(
  db: DB,
  actor: Actor,
  itemId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "storage.clock_manage");
  const input = startWaitingClockSchema.parse(rawInput ?? {});
  const owner = await one<{org_id:string|null}>(db, "SELECT org_id FROM warehouse_items WHERE id=$1", [itemId]);
  if (owner.org_id) await lock(db, "org:" + owner.org_id);
  const item = (
    await db.query<{ id: string; org_id: string | null; custody_state: string; identity_state:string }>(
      `SELECT id, org_id, custody_state, identity_state FROM warehouse_items WHERE id = $1 FOR UPDATE`,
      [itemId],
    )
  ).rows[0];
  guard(item && item.org_id===owner.org_id, "NOT_FOUND", `Warehouse item '${itemId}' not found.`, 404);
  guard(
    item.org_id,
    "STORAGE_UNKNOWN_OWNER_BILLING_FORBIDDEN",
    "Cannot create a storage billing or customer waiting clock for an unclaimed item without an owning customer account.",
    422,
  );
  guard(
    ["received", "stored"].includes(item.custody_state),
    "STORAGE_CLOCK_INVALID_STATE",
    "Waiting clock can only be started while item is in warehouse custody.",
    409,
  );
  await assertWarehouseAccess(db, actor, await resolveWarehouseIdForItem(db, item.id));

  const activeBenchmark = (
    await db.query<{ id: string }>(
      `SELECT id FROM golden_sample_benchmarks
       WHERE item_id = $1 AND state IN ('qa_approved', 'sealed', 'contract_pending_payment', 'active', 'frozen', 'expired')
       LIMIT 1`,
      [item.id],
    )
  ).rows[0];
  guard(
    !activeBenchmark,
    "STORAGE_CLOCK_INVALID_STATE",
    "Golden Sample benchmark items use independent custody contracts and cannot start ordinary waiting clocks.",
    409,
  );

  if (input.order_id) {
    const ordCheck = (
      await db.query<{ id: string }>(
        `SELECT id FROM orders WHERE id = $1 AND org_id = $2`,
        [input.order_id, item.org_id],
      )
    ).rows[0];
    guard(ordCheck, "NOT_FOUND", "Referenced order not found for this item's organization.", 404);
  }
  if (input.order_line_id) {
    const lineCheck = (
      await db.query<{ id: string; order_id: string }>(
        `SELECT id, order_id FROM order_lines WHERE id = $1 AND org_id = $2`,
        [input.order_line_id, item.org_id],
      )
    ).rows[0];
    guard(lineCheck, "NOT_FOUND", "Referenced order line not found for this item's organization.", 404);
    guard(
      !input.order_id || lineCheck.order_id === input.order_id,
      "STORAGE_CLOCK_INVALID_STATE",
      "Referenced order line does not belong to the specified order.",
      422,
    );
  }

  const liveClock = (
    await db.query<{ id: string }>(
      `SELECT id FROM storage_custody_clocks
       WHERE warehouse_item_id = $1 AND status NOT IN ('dispatched_stopped', 'cancelled_stopped')`,
      [item.id],
    )
  ).rows[0];
  guard(!liveClock, "STORAGE_CLOCK_ALREADY_ACTIVE", "An active storage clock already exists for this item.", 409);

  const mode = TIER_TO_MODE[input.tier_code];
  if (mode === "per_volume_cbm") {
    guard(
      typeof input.volume_cbm === "number" && input.volume_cbm > 0,
      "STORAGE_VOLUME_MEASUREMENT_REQUIRED",
      "Measured storage volume (m3) is required before enabling per-volume billing.",
      422,
    );
  }

  // Keep the same millisecond precision as the worker and pause/resume
  // events. A round trip through JS Date must not shorten the agreement.
  const startedTs = (await one<{at:string}>(db,
    "SELECT date_trunc('milliseconds',COALESCE($1::timestamptz,clock_timestamp()))::text AS at",
    [input.started_at??null])).at;
  const agreement = (await db.query<{
    order_id: string; order_line_id: string; category:string; consent_id:string; terms_version_id:string;
    policy_version_id:string; policy_version:string; free_days:number; timezone:string;
    rate_schedule:RateSchedule; reminder_schedule:ReminderSchedule; until_at:string;
  }>(
    `SELECT p.*, (((r.started_at AT TIME ZONE p.timezone)+make_interval(days=>p.free_days))
             AT TIME ZONE p.timezone)::text AS until_at
     FROM (SELECT $1::uuid item_id,$2::uuid org_id,$3::uuid order_id,$4::uuid order_line_id,$5::timestamptz started_at) r
     CROSS JOIN LATERAL (${waitingAgreement}) p
     WHERE NOT EXISTS (SELECT 1 FROM storage_custody_clocks c WHERE c.warehouse_item_id=r.item_id
       AND c.clock_kind='post_report_free')
       AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id=p.order_id AND o.report_published_at IS NOT NULL)`,
    [item.id,item.org_id,input.order_id??null,input.order_line_id??null,startedTs])).rows[0];
  guard(agreement && item.identity_state==="identified" &&
    (input.free_days_override===undefined || input.free_days_override===agreement.free_days),
    "STORAGE_WAITING_REVIEW_REQUIRED",waitingReviewMessage,409);
  const {until_at: freeUntilTs, ...terms} = agreement;
  const waitDays = terms.free_days;
  const snapshot = { ...terms, source:"customer_waiting_policy" };
  guard(input.tier_code==="special_manual_quote" || (
    Number.isSafeInteger(terms.rate_schedule[`${input.tier_code}_cents`]) &&
    terms.rate_schedule[`${input.tier_code}_cents`]>0 &&
    (!input.tier_code.endsWith("_apparel") || terms.category==="apparel")
  ), "STORAGE_WAITING_REVIEW_REQUIRED",waitingReviewMessage,409);

  const clock = await one<Record<string, unknown>>(
    db,
    `INSERT INTO storage_custody_clocks (
       org_id, warehouse_item_id, order_id, order_line_id, clock_kind, status,
       policy_version_id, locked_policy_snapshot, policy_timezone,
       free_window_days, free_started_at, free_until_at
     ) VALUES (
       $1, $2, $3, $4, 'customer_waiting', 'waiting_free',
       $5, $6::jsonb, $7, $8, $9::timestamptz, $10::timestamptz
     )
     RETURNING *`,
    [
      item.org_id,
      item.id,
      terms.order_id,
      terms.order_line_id,
      terms.policy_version_id,
      canonicalJson(snapshot),
      terms.timezone,
      waitDays,
      startedTs,
      freeUntilTs,
    ],
  );

  const rateInfo = unitRateFromSnapshot(snapshot, input.tier_code);
  const qty = mode === "per_volume_cbm" ? input.volume_cbm! : 1;
  await db.query(
    `INSERT INTO storage_billing_segments (
       clock_id, org_id, warehouse_item_id, billing_mode, tier_code,
       unit_rate_cents, quantity_units, volume_cbm, currency, effective_from, change_reason, created_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$11,$12)`,
    [
      clock.id,
      item.org_id,
      item.id,
      mode,
      input.tier_code,
      rateInfo.unit_rate_cents,
      qty,
      input.volume_cbm ?? null,
      rateInfo.currency,
      startedTs,
      input.reason,
      actor.id,
    ],
  );

  await db.query(
    `INSERT INTO storage_clock_events (
       clock_id, org_id, warehouse_item_id, event_type, previous_status, new_status,
       responsibility, effective_at, free_until_after, actor_id, reason
     ) VALUES ($1,$2,$3,'customer_waiting_started',NULL,'waiting_free','customer',$4::timestamptz,$5::timestamptz,$6,$7)`,
    [clock.id, item.org_id, item.id, startedTs, freeUntilTs, actor.id, input.reason],
  );

  await audit(db, actor, "start_customer_waiting_storage_clock", "storage_custody_clock", String(clock.id), {
    item_id: item.id,
    wait_days: waitDays, consent_id:terms.consent_id, policy_version_id:terms.policy_version_id,
  });
  return clock;
}

// A return is a new custody fact, not permission to restart the dispatched clock.
// Never use the draft/default rate helpers for this path, including late receipts.
export async function lockReturnStorageTerms(
  db: DB, itemId: string, orderLineId: string | null, receivedAt: string,
) {
  const facts = await one<{
    category: string | null; tier: string | null; previous_version: string | null;
    order_terms: Record<string, unknown> | null; benchmark: boolean;
  }>(db, `SELECT cat.slug AS category, prev.tier_code AS tier, prev.policy_version_id AS previous_version,
              o.commercial_snapshot->'storage_policy_snapshot' AS order_terms,
              EXISTS (SELECT 1 FROM golden_sample_benchmarks g WHERE g.item_id = w.id
                      AND g.state IN ('qa_approved','sealed','contract_pending_payment','active','frozen','expired')) AS benchmark
       FROM warehouse_items w
       LEFT JOIN order_lines l ON l.id = $2 AND l.org_id = w.org_id
       LEFT JOIN orders o ON o.id = l.order_id
       LEFT JOIN categories cat ON cat.id = l.category_id
       LEFT JOIN LATERAL (
         SELECT c.policy_version_id, s.tier_code
         FROM storage_custody_clocks c
         LEFT JOIN storage_billing_segments s ON s.clock_id = c.id AND s.effective_from <= c.stopped_at
         WHERE c.warehouse_item_id = w.id AND c.status = 'dispatched_stopped'
           AND c.order_line_id IS NOT DISTINCT FROM l.id AND c.stopped_at <= $3::timestamptz
         ORDER BY c.stopped_at DESC, s.effective_from DESC LIMIT 1
       ) prev ON true WHERE w.id = $1`, [itemId, orderLineId, receivedAt]);
  const orderTerms = facts.order_terms;
  const version = orderTerms?.policy_version_id ?? facts.previous_version;
  // Explicitly unsigned legacy terms cannot be upgraded to a current price by accident.
  const unsigned = orderTerms && !orderTerms.policy_version_id &&
    ("policy_version_id" in orderTerms || "policy_version" in orderTerms || "rate_schedule" in orderTerms);
  const policy = facts.benchmark || unsigned ? undefined : (await db.query<{
    id: string; semantic_version: string; timezone: string; ordinary_free_days: number;
    statement_cycle_days: number; rate_schedule: RateSchedule; reminder_schedule: ReminderSchedule;
  }>(`SELECT id, semantic_version, timezone, ordinary_free_days, statement_cycle_days, rate_schedule, reminder_schedule
      FROM storage_policy_versions
      WHERE policy_code = 'ORDINARY-DEFAULT' AND status IN ('published','superseded')
        AND published_at <= $1::timestamptz
        AND CASE WHEN $2::text IS NULL THEN superseded_at IS NULL OR superseded_at > $1::timestamptz
                 ELSE id::text = $2 END
      ORDER BY published_at DESC LIMIT 1`, [receivedAt, version ?? null])).rows[0];
  const promised = orderTerms?.free_days;
  const freeDays = typeof promised === "number" && Number.isInteger(promised) && promised >= 0 && promised <= 365
    ? promised : policy?.ordinary_free_days ?? 0;
  // A former carton, bulk or manual quote is not a new per-item approval.
  const tier = facts.tier ?? (facts.category === "apparel" ? "standard_apparel" : null);
  return {
    source: "return_reintake",
    category: facts.category, tier_code: tier, policy_version_id: policy?.id ?? null,
    policy_version: policy?.semantic_version ?? null, free_days: freeDays,
    timezone: policy?.timezone ?? "Asia/Shanghai", rate_schedule: policy?.rate_schedule ?? null,
    statement_cycle_days: policy?.statement_cycle_days ?? null, reminder_schedule: policy?.reminder_schedule ?? null,
  };
}

export function approvedReturnRate(snapshot: Record<string, unknown>, tier: unknown = snapshot.tier_code) {
  if (!snapshot.policy_version_id || !snapshot.category ||
      (tier !== "light_item" && !(snapshot.category === "apparel" && (tier === "standard_apparel" || tier === "heavy_apparel")))) return null;
  const rates = snapshot.rate_schedule as Record<string, unknown> | null;
  const rate = rates?.[`${tier}_cents`];
  if (!rates || (rates.currency !== "USD" && rates.currency !== "CNY") ||
      typeof rate !== "number" || !Number.isSafeInteger(rate) || rate <= 0) return null;
  return { tier, rate, currency: rates.currency };
}

export async function openReviewedReturnSegment(
  db: DB, clock: { id: string; org_id: string; warehouse_item_id: string },
  rate: NonNullable<ReturnType<typeof approvedReturnRate>>, effectiveAt: string, actorId: string,
) {
  await db.query(
    `INSERT INTO storage_billing_segments (
       clock_id, org_id, warehouse_item_id, billing_mode, tier_code,
       unit_rate_cents, quantity_units, currency, effective_from, change_reason, created_by
     ) VALUES ($1,$2,$3,'per_item',$4,$5,1,$6,$7::timestamptz,'return_reintake_confirmed',$8)`,
    [clock.id, clock.org_id, clock.warehouse_item_id, rate.tier, rate.rate, rate.currency, effectiveAt, actorId],
  );
}

// The immutable receipt remains the source of original responsibility. A later
// decision is append-only and takes effect now, never in a backdated fee cycle.
async function resolveReturnResponsibility(
  db: DB, actor: Actor,
  clock: { id: string; org_id: string; warehouse_item_id: string; status: string; clock_kind: string;
    locked_policy_snapshot: Record<string, unknown>; free_until_at: string },
  input: z.infer<typeof transitionClockSchema>,
) {
  await requireStaffPermission(db, actor, "logistics.handover");
  const decision = input.return_responsibility;
  guard(decision && !input.effective_at, "INVALID_REQUEST", "A return decision must use the current time.", 422);
  const snapshot = clock.locked_policy_snapshot;
  guard(clock.clock_kind === "return_reintake" && clock.status === "paused_manual_quote" &&
        snapshot.source === "return_reintake" && (snapshot.responsibility === "pending_review" ||
        (snapshot.responsibility === "customer" && decision === "customer")),
        "STORAGE_CLOCK_INVALID_STATE", "This return is not pending a decision.", 409);
  const receipt = (await db.query<{ id: string; decision_at: string }>(
    `SELECT r.id, clock_timestamp()::text AS decision_at FROM outbound_shipment_return_receipts r
      JOIN warehouse_items w ON w.id = $2 AND w.org_id = r.org_id AND w.custody_state = 'stored'
      WHERE $1 = ANY(r.reintake_clock_ids) AND w.id = ANY(r.returned_item_ids)
        AND NOT EXISTS (SELECT 1 FROM storage_clock_events e WHERE e.clock_id = $1 AND e.event_type = 'return_responsibility_confirmed')`,
    [clock.id, clock.warehouse_item_id])).rows[0];
  guard(receipt, "STORAGE_CLOCK_INVALID_STATE", "Receipt already reviewed or no longer in custody.", 409);
  const customer = decision === "customer";
  const rate = approvedReturnRate(snapshot, input.return_tier ?? snapshot.tier_code);
  guard(!customer || rate, "RETURN_STORAGE_REVIEW_REQUIRED", "No applicable published rate for this return.", 409);
  if (customer && rate) await openReviewedReturnSegment(db, clock, rate, receipt.decision_at, actor.id);
  const status = customer ? "free_active" : decision === "platform" ? "paused_platform" : "paused_manual_quote";
  const updated = await one(db,
    `UPDATE storage_custody_clocks SET status = $2,
       paused_started_at = CASE WHEN $3 THEN NULL ELSE paused_started_at END,
       paused_responsibility = CASE WHEN $2 = 'paused_platform' THEN 'platform' ELSE NULL END,
       free_started_at = CASE WHEN $3 THEN $4::timestamptz ELSE free_started_at END,
       free_until_at = CASE WHEN $3 THEN (($4::timestamptz AT TIME ZONE policy_timezone) + make_interval(days => free_window_days)) AT TIME ZONE policy_timezone ELSE free_until_at END,
       updated_at = now() WHERE id = $1 RETURNING *`, [clock.id, status, customer, receipt.decision_at]);
  await db.query("UPDATE warehouse_items SET storage_until = $2 WHERE id = $1",
    [clock.warehouse_item_id, customer ? updated.free_until_at : null]);
  const detail = { receipt_id: receipt.id, responsibility: decision, tier_code: customer ? rate?.tier : null,
    policy_version_id: snapshot.policy_version_id, confirmed_at: receipt.decision_at };
  await db.query(
    `INSERT INTO storage_clock_events (clock_id, org_id, warehouse_item_id, event_type, previous_status, new_status,
       responsibility, effective_at, free_until_before, free_until_after, actor_id, reason, metadata)
     VALUES ($1,$2,$3,'return_responsibility_confirmed',$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)`,
    [clock.id, clock.org_id, clock.warehouse_item_id, clock.status, status,
     decision === "carrier" || decision === "seller" ? "system" : decision, receipt.decision_at,
     clock.free_until_at, updated.free_until_at, actor.id, input.reason, canonicalJson(detail)]);
  await audit(db, actor, "return_responsibility_confirmed", "storage_custody_clock", clock.id, { ...detail, reason: input.reason });
  return updated;
}

// Also close the worker path for old pending receipts which were incorrectly
// marked free_active. Never recalculate, remove or rewrite past charges here.
async function returnCanAccrue(db: DB, clockId: string, replacingManualQuote = false) {
  return Boolean((await db.query(
    `SELECT 1 FROM storage_custody_clocks c
     JOIN storage_policy_versions p ON p.id = c.policy_version_id AND p.status IN ('published','superseded')
     JOIN outbound_shipment_return_receipts r ON c.id = ANY(r.reintake_clock_ids)
       AND c.warehouse_item_id = ANY(r.returned_item_ids) AND r.org_id = c.org_id
     LEFT JOIN order_lines l ON l.id = c.order_line_id LEFT JOIN categories cat ON cat.id = l.category_id
     WHERE c.id = $1 AND p.published_at <= r.received_at
       AND c.locked_policy_snapshot->'rate_schedule' = p.rate_schedule
       AND (r.responsibility = 'customer' OR EXISTS (SELECT 1 FROM storage_clock_events e
         WHERE e.clock_id = c.id AND e.event_type = 'return_responsibility_confirmed' AND e.responsibility = 'customer'))
       AND (c.locked_policy_snapshot->>'source' = 'return_reintake' OR cat.slug = 'apparel')
       AND EXISTS (SELECT 1 FROM storage_billing_segments s WHERE s.clock_id = c.id AND s.effective_to IS NULL
         AND (($2 AND c.status = 'paused_manual_quote' AND s.tier_code = 'special_manual_quote')
           OR (s.unit_rate_cents > 0 AND to_jsonb(s.unit_rate_cents) = p.rate_schedule->(s.tier_code || '_cents')
               AND s.currency = p.rate_schedule->>'currency')))`, [clockId, replacingManualQuote])).rowCount);
}

// Clock identity is immutable. Observe it without a row lock, then follow
// settlement's org -> warehouse item -> clock order before rereading the row.
async function lockClockOwner(db: DB, clockId: string) {
  const owner = (await db.query<{ org_id: string; warehouse_item_id: string }>(
    "SELECT org_id, warehouse_item_id FROM storage_custody_clocks WHERE id=$1", [clockId],
  )).rows[0];
  if (!owner) return;
  await lock(db, "org:" + owner.org_id);
  await db.query("SELECT id FROM warehouse_items WHERE id=$1 FOR UPDATE", [owner.warehouse_item_id]);
}

type OutboundPhase = "packing" | "customer" | "handover";
type OutboundMarker = { batch_id: string; phase: OutboundPhase; owns_pause: boolean; historical_paid?: boolean };
const lastOutboundMarker = `SELECT e.metadata FROM storage_clock_events e
  WHERE e.clock_id=sc.id AND e.metadata->>'source'='outbound_dispatch' ORDER BY e.id DESC LIMIT 1`;
const correctionOwnsPause = `EXISTS (SELECT 1 FROM report_correction_cases c
  WHERE c.org_id=sc.org_id AND c.status NOT IN ('superseded','closed_with_limitations')
    AND sc.id=ANY(c.paused_clock_ids))`;

// A clock imported for a shipment already in flight must never be priced
// at today's worker time before its original responsibility is reconstructed.
export async function unmarkedOutboundClocks(db:DB,orgId:string,batchId:string,lockRows=true) {
  if (lockRows) {
    await lock(db,"org:"+orgId);
    await db.query(`SELECT w.id FROM warehouse_items w JOIN dispatch_batch_items bi ON bi.item_id=w.id
      WHERE bi.batch_id=$1 AND bi.org_id=$2 AND bi.released_at IS NULL ORDER BY w.id FOR UPDATE OF w`,[batchId,orgId]);
  }
  return (await db.query<{id:string;free_started_at:Date}>(
    `SELECT c.warehouse_item_id AS id,c.free_started_at FROM storage_custody_clocks c
       JOIN dispatch_batch_items bi ON bi.item_id=c.warehouse_item_id AND bi.org_id=c.org_id
      WHERE bi.batch_id=$1 AND bi.org_id=$2 AND bi.released_at IS NULL
        AND c.status IN ('free_active','waiting_free','overdue_accruing')
        AND NOT EXISTS (SELECT 1 FROM storage_clock_events e WHERE e.clock_id=c.id
          AND e.metadata->>'source'='outbound_dispatch' AND e.metadata->>'batch_id'=bi.batch_id::text)
      ORDER BY c.id ${lockRows?"FOR UPDATE OF c":""}`,[batchId,orgId])).rows;
}

/**
 * One authoritative instant per batch boundary. Catch up customer time before
 * checking debts, never during platform holds. No reminder or nested release
 * callback: the caller decides after seeing the committed-in-this-TX entries.
 */
export async function prepareOutboundStorage(
  db: DB, orgId: string, batchId: string, itemIds?: string[], effectiveAt?: Date,
) {
  await lock(db, "org:" + orgId);
  const items = (await db.query<{ id: string }>(
    `SELECT w.id FROM warehouse_items w JOIN dispatch_batch_items bi ON bi.item_id=w.id
      WHERE bi.batch_id=$1 AND bi.org_id=$2 AND bi.released_at IS NULL
        AND ($3::uuid[] IS NULL OR w.id=ANY($3))
      ORDER BY w.id FOR UPDATE OF w`, [batchId,orgId,itemIds ?? null],
  )).rows;
  const clocks = (await db.query<{ id: string; org_id: string; status: string }>(
    `SELECT id, org_id, status FROM storage_custody_clocks
      WHERE warehouse_item_id=ANY($1::uuid[]) AND status NOT IN ('dispatched_stopped','cancelled_stopped')
      ORDER BY id FOR UPDATE`, [items.map(i => i.id)],
  )).rows;
  guard(clocks.every(c => c.org_id === orgId), "STORAGE_CLOCK_INVALID_STATE", "Custody organization mismatch.", 409);
  const at = effectiveAt ?? (await one<{ at: Date }>(db, "SELECT clock_timestamp() AS at")).at;
  const active = clocks.filter(c => c.status !== "paused_platform" && c.status !== "paused_manual_quote");
  if (active.length) await runStorageCycle(db, { clockIds: active.map(c => c.id), asOf: at }, false);
  return { at, batchId, orgId, clockIds: clocks.map(c => c.id), itemIds: items.map(i => i.id) };
}

/** A platform hold is a union, not a stack of free windows. Preserve an
 * unrelated manual hold; otherwise the final owner credits the interval once. */
export async function setOutboundStoragePhase(
  db: DB, boundary: Awaited<ReturnType<typeof prepareOutboundStorage>>, phase: OutboundPhase, actorId: string | null,
  history?: "restore_paid" | "keep_paid",
) {
  const { at, batchId, orgId, clockIds } = boundary;
  if (!clockIds.length) return;
  const clocks = (await db.query<{
    id: string; warehouse_item_id: string; status: string; free_until_at: string;
    marker: OutboundMarker | null; correction: boolean;
  }>(
    `SELECT sc.id, sc.warehouse_item_id, sc.status, sc.free_until_at::text,
            (${lastOutboundMarker}) AS marker, ${correctionOwnsPause} AS correction
       FROM storage_custody_clocks sc WHERE sc.id=ANY($1::uuid[]) AND sc.org_id=$2
       AND sc.status NOT IN ('dispatched_stopped','cancelled_stopped') ORDER BY sc.id FOR UPDATE OF sc`,
    [clockIds, orgId],
  )).rows;
  for (const c of clocks) {
    const previous = c.marker?.batch_id === batchId ? c.marker : null;
    if (history==="keep_paid" && previous?.historical_paid && previous.phase==="handover" && c.status==="paused_platform") continue;
    const held = previous && previous.phase !== "customer" && previous.owns_pause;
    const paused = c.status === "paused_platform" || c.status === "paused_manual_quote";
    const owns = phase !== "customer" && (!paused || (c.status === "paused_platform" && Boolean(held || c.correction)));
    const enter = owns && !paused;
    const leave = phase === "customer" && held && !c.correction && c.status === "paused_platform";
    if (!enter && !leave && previous?.phase === phase && previous.owns_pause === owns) continue;
    let next = c.status;
    let deadline = c.free_until_at;
    if (enter) {
      next = "paused_platform";
      await db.query(
        `UPDATE storage_custody_clocks SET status='paused_platform', paused_started_at=$2,
            paused_responsibility='platform', updated_at=clock_timestamp() WHERE id=$1`, [c.id,at],
      );
    } else if (leave) {
      const after = await one<{ status: string; deadline: string }>(db,
        `WITH hold AS (
           SELECT id, greatest(interval '0',$2::timestamptz-paused_started_at) AS delta
           FROM storage_custody_clocks WHERE id=$1 AND paused_started_at IS NOT NULL
         ) UPDATE storage_custody_clocks sc
            SET status=CASE WHEN $2>free_until_at+delta THEN 'overdue_accruing'
                     WHEN clock_kind='customer_waiting' THEN 'waiting_free' ELSE 'free_active' END,
                free_until_at=free_until_at+delta, last_accrued_cycle_end=last_accrued_cycle_end+delta,
                accumulated_platform_paused_seconds=accumulated_platform_paused_seconds+floor(extract(epoch FROM delta))::bigint,
                paused_started_at=NULL, paused_responsibility=NULL, updated_at=clock_timestamp()
           FROM hold WHERE sc.id=hold.id RETURNING sc.status,sc.free_until_at::text AS deadline`, [c.id,at]);
      next = after.status;
      deadline = after.deadline;
      await db.query("UPDATE warehouse_items SET storage_until=$2 WHERE id=$1", [c.warehouse_item_id,deadline]);
    }
    await db.query(
      `INSERT INTO storage_clock_events
        (clock_id,org_id,warehouse_item_id,event_type,previous_status,new_status,responsibility,
         effective_at,free_until_before,free_until_after,actor_id,reason,metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)`,
      [c.id,orgId,c.warehouse_item_id, enter ? "pause_platform_outbound" :
        leave ? "customer_cancel_or_awaiting_payment" : "outbound_phase_changed",
       c.status,next,next.startsWith("paused_") ? "platform" : "customer",
       at,c.free_until_at,deadline,actorId,"Outbound dispatch: " + phase,
       canonicalJson({ source:"outbound_dispatch", batch_id:batchId, phase, owns_pause:owns,
         ...(history==="restore_paid" ? {historical_paid:true} : {}) })],
    );
  }
}

export async function transitionStorageClockState(
  db: DB,
  actor: Actor,
  clockId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "storage.clock_manage");
  const input = transitionClockSchema.parse(rawInput ?? {});
  await lockClockOwner(db, clockId);
  const clock = (
    await db.query<{
      id: string;
      org_id: string;
      warehouse_item_id: string;
      clock_kind: string;
      locked_policy_snapshot: Record<string, unknown>;
      status: string;
      free_until_at: string;
      paused_started_at: string | null;
      accumulated_platform_paused_seconds: string;
      accrued_gross_cents: number;
    }>(`SELECT * FROM storage_custody_clocks WHERE id = $1 FOR UPDATE`, [clockId])
  ).rows[0];
  guard(clock, "NOT_FOUND", `Storage clock '${clockId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, await resolveWarehouseIdForItem(db, clock.warehouse_item_id));
  guard(
    clock.status !== "dispatched_stopped" && clock.status !== "cancelled_stopped",
    "STORAGE_CLOCK_INVALID_STATE",
    "Cannot transition an already stopped storage clock.",
    409,
  );

  const { marker, correction } = await one<{ marker: OutboundMarker | null; correction: boolean }>(
    db, `SELECT (${lastOutboundMarker}) AS marker, ${correctionOwnsPause} AS correction
         FROM storage_custody_clocks sc WHERE sc.id=$1`, [clock.id]);
  const outbound = marker && marker.phase !== "customer";
  if (input.action.startsWith("stop_")) {
    const allocated = await db.query(
      `SELECT 1 FROM warehouse_items w JOIN dispatch_batch_items bi ON bi.item_id=w.id AND bi.org_id=w.org_id
       WHERE w.id=$1 AND bi.released_at IS NULL AND w.custody_state IN ('received','stored')`,
      [clock.warehouse_item_id]);
    guard(!allocated.rowCount,"STORAGE_CLOCK_INVALID_STATE",
      "This item is still in dispatch custody. Cancel the request or scan the physical handover.",409);
  }
  // A generic transition cannot release an automatic hold, stop the clock
  // ahead of an actual scan, or erase another still-active responsibility.
  if (outbound || correction) {
    guard(!input.action.startsWith("stop_") && input.action !== "customer_cancel_or_awaiting_payment" &&
      !(input.action === "resume_from_platform_pause" && (correction || (marker?.owns_pause && clock.status === "paused_platform"))),
      "STORAGE_CLOCK_INVALID_STATE", "Release the outstanding dispatch or correction hold first.", 409);
  }
  if (input.action === "resolve_return_responsibility") return resolveReturnResponsibility(db, actor, clock, input);
  if (clock.clock_kind === "customer_waiting" && ["customer_cancel_or_awaiting_payment","resume_from_platform_pause"].includes(input.action)) {
    guard(!(await unverifiedWaitingClocks(db,[clock.id])).size,"STORAGE_WAITING_REVIEW_REQUIRED",waitingReviewMessage,409);
  }
  if (clock.clock_kind === "return_reintake" && !["stop_dispatched", "stop_cancelled"].includes(input.action)) {
    guard(await returnCanAccrue(db, clock.id), "RETURN_STORAGE_REVIEW_REQUIRED", "This return cannot resume customer billing.", 409);
  }
  const effectiveAt = input.effective_at ?? new Date().toISOString();
  const effectiveDate = new Date(effectiveAt);
  let nextStatus = clock.status;
  let newFreeUntil = clock.free_until_at;
  let pausedStartedAt = clock.paused_started_at;
  let pausedResp: "platform" | "customer" | null = null;
  let extraPlatformPauseSecs = 0;
  let stoppedAt: string | null = null;
  let responsibility: "platform" | "customer" | "system" = "system";

  if (input.action === "pause_platform_outbound" || input.action === "pause_platform_delay") {
    guard(clock.status !== "paused_platform", "STORAGE_CLOCK_INVALID_STATE", "Clock is already paused for platform handling.", 409);
    nextStatus = "paused_platform";
    pausedStartedAt = effectiveAt;
    pausedResp = "platform";
    responsibility = "platform";
  } else if (input.action === "pause_manual_quote") {
    nextStatus = "paused_manual_quote";
    pausedStartedAt = clock.paused_started_at ?? effectiveAt;
    pausedResp = "platform";
    responsibility = "platform";
  } else if (input.action === "resume_from_platform_pause") {
    guard(
      clock.status === "paused_platform" || clock.status === "paused_manual_quote",
      "STORAGE_CLOCK_INVALID_STATE",
      "Clock is not currently paused on platform responsibility.",
      409,
    );
    const startMs = clock.paused_started_at ? new Date(clock.paused_started_at).getTime() : effectiveDate.getTime();
    extraPlatformPauseSecs = Math.max(0, Math.round((effectiveDate.getTime() - startMs) / 1000));
    const shifted = new Date(new Date(clock.free_until_at).getTime() + extraPlatformPauseSecs * 1000);
    newFreeUntil = shifted.toISOString();
    pausedStartedAt = null;
    pausedResp = null;
    responsibility = "platform";
    nextStatus =
      effectiveDate.getTime() > shifted.getTime()
        ? "overdue_accruing"
        : clock.clock_kind === "customer_waiting"
          ? "waiting_free"
          : "free_active";
  } else if (input.action === "customer_cancel_or_awaiting_payment") {
    // Customer cancel or awaiting-payment resume MUST NEVER refresh or grant a new 15-day window!
    if (clock.status === "paused_platform" && clock.paused_started_at) {
      // Preserve ONLY the prior platform hold seconds up to quote/cancel boundary
      extraPlatformPauseSecs = Math.max(
        0,
        Math.round((effectiveDate.getTime() - new Date(clock.paused_started_at).getTime()) / 1000),
      );
      newFreeUntil = new Date(new Date(clock.free_until_at).getTime() + extraPlatformPauseSecs * 1000).toISOString();
    }
    pausedStartedAt = null;
    pausedResp = null;
    responsibility = "customer";
    nextStatus =
      effectiveDate.getTime() > new Date(newFreeUntil).getTime()
        ? "overdue_accruing"
        : clock.clock_kind === "customer_waiting"
          ? "waiting_free"
          : "free_active";
  } else if (input.action === "stop_dispatched" || input.action === "stop_cancelled") {
    nextStatus = input.action === "stop_dispatched" ? "dispatched_stopped" : "cancelled_stopped";
    stoppedAt = effectiveAt;
    pausedStartedAt = null;
    pausedResp = null;
    await db.query(
      `UPDATE storage_billing_segments SET effective_to = GREATEST(effective_from, $2::timestamptz)
       WHERE clock_id = $1 AND effective_to IS NULL`,
      [clock.id, effectiveAt],
    );
    await db.query(
      `UPDATE warehouse_items SET storage_until = NULL WHERE id = $1 AND storage_until IS NOT NULL`,
      [clock.warehouse_item_id],
    );
  }

  const transfer = outbound && input.action === "resume_from_platform_pause";
  if (transfer) {
    nextStatus = "paused_platform";
    pausedStartedAt = clock.paused_started_at;
    pausedResp = "platform";
    extraPlatformPauseSecs = 0;
    newFreeUntil = clock.free_until_at;
  }
  const updated = await one<Record<string, unknown>>(
    db,
    `UPDATE storage_custody_clocks
     SET status = $2,
         free_until_at = $3::timestamptz,
         paused_started_at = $4::timestamptz,
         paused_responsibility = $5,
         accumulated_platform_paused_seconds = accumulated_platform_paused_seconds + $6,
         stopped_at = COALESCE($7::timestamptz, stopped_at),
         stop_reason = CASE WHEN $7 IS NOT NULL THEN $8 ELSE stop_reason END,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [
      clock.id,
      nextStatus,
      newFreeUntil,
      pausedStartedAt,
      pausedResp,
      extraPlatformPauseSecs,
      stoppedAt,
      input.reason,
    ],
  );

  await db.query(
    `UPDATE warehouse_items SET storage_until = $2::timestamptz
     WHERE id = $1 AND $3::timestamptz IS NULL`,
    [clock.warehouse_item_id, newFreeUntil, stoppedAt],
  );

  await db.query(
    `INSERT INTO storage_clock_events (
       clock_id, org_id, warehouse_item_id, event_type, previous_status, new_status,
       responsibility, effective_at, free_until_before, free_until_after, actor_id, reason, metadata
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8::timestamptz,$9::timestamptz,$10::timestamptz,$11,$12,$13::jsonb
     )`,
    [
      clock.id,
      clock.org_id,
      clock.warehouse_item_id,
      input.action,
      clock.status,
      nextStatus,
      responsibility,
      effectiveAt,
      clock.free_until_at,
      newFreeUntil,
      actor.id,
      input.reason,
      canonicalJson({ extra_platform_paused_seconds: extraPlatformPauseSecs,
        ...(transfer ? { ...marker, source: "outbound_dispatch", owns_pause: true } : {}) }),
    ],
  );

  await audit(db, actor, `storage_clock_${input.action}`, "storage_custody_clock", clock.id, {
    previous_status: clock.status,
    new_status: nextStatus,
    free_until_before: clock.free_until_at,
    free_until_after: newFreeUntil,
  });
  return updated;
}

/** Pause active storage clocks on platform-error report correction, or resume ONLY those paused clocks (never resets the 15-day post-report free window). */
export async function pauseOrResumeOrderStorageForPlatformRework(
  db: DB,
  actor: Actor,
  orderId: string,
  action: "pause" | "resume",
  reason: string,
  targetClockIds?: string[],
  correction?: {caseId:string; itemIds:string[]},
): Promise<string[]> {
  // Scope ownership must be visible to the next overlapping open or resolution
  // before it decides which clocks to resume. Unrelated pauses never transfer.
  if (correction) await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", ["correction-clocks:"+orderId]);
  await db.query(
    `SELECT w.id FROM warehouse_items w WHERE EXISTS (
        SELECT 1 FROM order_line_item_links l JOIN order_lines ol ON ol.id=l.order_line_id
         WHERE l.item_id=w.id AND l.unlinked_at IS NULL AND ol.order_id=$1)
       AND ($2::uuid[] IS NULL OR w.id=ANY($2)) ORDER BY w.id FOR UPDATE`,
    [orderId,correction?.itemIds ?? null]);
  const effectiveAt = new Date().toISOString();
  const effectiveMs = new Date(effectiveAt).getTime();
  const touchedIds: string[] = [];

  if (action === "pause") {
    const clocks = (
      await db.query<{
        id: string;
        org_id: string;
        warehouse_item_id: string;
        clock_kind: string;
        status: string;
        free_until_at: string;
      }>(
        `SELECT sc.id, sc.org_id, sc.warehouse_item_id, sc.clock_kind, sc.status, sc.free_until_at
         FROM storage_custody_clocks sc
         WHERE ($2::uuid[] is null or sc.warehouse_item_id=any($2))
           AND (sc.status IN ('free_active', 'waiting_free', 'overdue_accruing')
             OR ($2::uuid[] is not null and sc.status='paused_platform' AND (
               ${correctionOwnsPause} OR (${lastOutboundMarker})->>'owns_pause'='true'
             )))
           AND EXISTS (
             SELECT 1
             FROM warehouse_items wi
             JOIN order_line_item_links l ON l.item_id = wi.id AND l.unlinked_at IS NULL
             JOIN order_lines ol ON ol.id = l.order_line_id
             WHERE wi.id = sc.warehouse_item_id
               AND ol.order_id = $1
           )
         FOR UPDATE OF sc`,
        [orderId,correction?.itemIds??null],
      )
    ).rows;

    for (const clock of clocks) {
      if(clock.status==="paused_platform") {
        touchedIds.push(clock.id);
        continue;
      }
      await db.query(
        `UPDATE storage_custody_clocks
         SET status = 'paused_platform',
             paused_started_at = $2::timestamptz,
             paused_responsibility = 'platform',
             updated_at = now()
         WHERE id = $1`,
        [clock.id, effectiveAt],
      );
      await db.query(
        `INSERT INTO storage_clock_events (
           clock_id, org_id, warehouse_item_id, event_type, previous_status, new_status,
           responsibility, effective_at, free_until_before, free_until_after, actor_id, reason, metadata
         ) VALUES (
           $1,$2,$3,'pause_platform_delay',$4,'paused_platform','platform',$5::timestamptz,$6::timestamptz,$6::timestamptz,$7,$8,$9::jsonb
         )`,
        [
          clock.id,
          clock.org_id,
          clock.warehouse_item_id,
          clock.status,
          effectiveAt,
          clock.free_until_at,
          actor.id,
          reason,
          canonicalJson({ source: "report_correction_platform_rework" }),
        ],
      );
      touchedIds.push(clock.id);
    }
    return touchedIds;
  }

  if (!targetClockIds?.length) return [];
  const clocks = (
    await db.query<{
      id: string;
      org_id: string;
      warehouse_item_id: string;
      clock_kind: string;
      status: string;
      free_until_at: string;
      paused_started_at: string | null;
    }>(
      `SELECT id, org_id, warehouse_item_id, clock_kind, status, free_until_at, paused_started_at
       FROM storage_custody_clocks sc
       WHERE id = ANY($1::uuid[])
         AND status = 'paused_platform'
         AND ((${lastOutboundMarker})->>'owns_pause') IS DISTINCT FROM 'true'
         AND ($2::uuid is null or not exists (
           select 1 from report_correction_cases c where c.id<>$2 and c.order_id=$3
             and c.status not in ('superseded','closed_with_limitations')
             and sc.id=any(c.paused_clock_ids)
         ))
       FOR UPDATE`,
      [targetClockIds,correction?.caseId??null,orderId],
    )
  ).rows;

  for (const clock of clocks) {
    const startMs = clock.paused_started_at ? new Date(clock.paused_started_at).getTime() : effectiveMs;
    const extraPauseSecs = Math.max(0, Math.round((effectiveMs - startMs) / 1000));
    const shifted = new Date(new Date(clock.free_until_at).getTime() + extraPauseSecs * 1000);
    const nextStatus =
      effectiveMs > shifted.getTime()
        ? "overdue_accruing"
        : clock.clock_kind === "customer_waiting"
          ? "waiting_free"
          : "free_active";
    await db.query(
      `UPDATE storage_custody_clocks
       SET status = $2,
           free_until_at = $3::timestamptz,
           paused_started_at = NULL,
           paused_responsibility = NULL,
           accumulated_platform_paused_seconds = accumulated_platform_paused_seconds + $4,
           updated_at = now()
       WHERE id = $1`,
      [clock.id, nextStatus, shifted.toISOString(), extraPauseSecs],
    );
    await db.query(
      `UPDATE warehouse_items SET storage_until = $2::timestamptz WHERE id = $1`,
      [clock.warehouse_item_id, shifted.toISOString()],
    );
    await db.query(
      `INSERT INTO storage_clock_events (
         clock_id, org_id, warehouse_item_id, event_type, previous_status, new_status,
         responsibility, effective_at, free_until_before, free_until_after, actor_id, reason, metadata
       ) VALUES (
         $1,$2,$3,'resume_from_platform_pause',$4,$5,'platform',$6::timestamptz,$7::timestamptz,$8::timestamptz,$9,$10,$11::jsonb
       )`,
      [
        clock.id,
        clock.org_id,
        clock.warehouse_item_id,
        clock.status,
        nextStatus,
        effectiveAt,
        clock.free_until_at,
        shifted.toISOString(),
        actor.id,
        reason,
        canonicalJson({ extra_platform_paused_seconds: extraPauseSecs, source: "report_correction_platform_rework" }),
      ],
    );
    touchedIds.push(clock.id);
  }
  return touchedIds;
}

// ---------- 3. Mutually Exclusive Billing Segments & Automated 24h Accruals (STG-03) ----------

export async function changeStorageBillingSegment(
  db: DB,
  actor: Actor,
  clockId: string,
  rawInput: unknown,
) {
  await requireStaffPermission(db, actor, "storage.clock_manage");
  const input = changeBillingSegmentSchema.parse(rawInput ?? {});
  await lockClockOwner(db, clockId);
  const mode = TIER_TO_MODE[input.tier_code];
  if (mode === "per_volume_cbm") {
    guard(
      typeof input.volume_cbm === "number" && input.volume_cbm > 0,
      "STORAGE_VOLUME_MEASUREMENT_REQUIRED",
      "Measured storage volume (m3) is required before switching to per-volume billing.",
      422,
    );
  }

  const clock = (
    await db.query<{
      id: string;
      org_id: string;
      warehouse_item_id: string;
      status: string;
      clock_kind: string;
      locked_policy_snapshot: Record<string, unknown>;
    }>(`SELECT id, org_id, warehouse_item_id, clock_kind, status, locked_policy_snapshot FROM storage_custody_clocks WHERE id = $1 FOR UPDATE`, [clockId])
  ).rows[0];
  guard(clock, "NOT_FOUND", `Storage clock '${clockId}' not found.`, 404);
  await assertWarehouseAccess(db, actor, await resolveWarehouseIdForItem(db, clock.warehouse_item_id));
  guard(
    clock.status !== "dispatched_stopped" && clock.status !== "cancelled_stopped",
    "STORAGE_CLOCK_INVALID_STATE",
    "Cannot change billing segment on a stopped clock.",
    409,
  );

  if (clock.clock_kind === "customer_waiting") {
    guard(!(await unverifiedWaitingClocks(db,[clock.id])).size,"STORAGE_WAITING_REVIEW_REQUIRED",waitingReviewMessage,409);
  }
  if (clock.clock_kind === "return_reintake") {
    guard(await returnCanAccrue(db, clock.id, true), "RETURN_STORAGE_REVIEW_REQUIRED", "Return storage has not been approved.", 409);
    const rates = clock.locked_policy_snapshot.rate_schedule as Record<string, unknown>;
    guard(input.tier_code === "special_manual_quote" ||
      (Number.isSafeInteger(rates?.[`${input.tier_code}_cents`]) &&
       (!input.tier_code.endsWith("_apparel") || clock.locked_policy_snapshot.category === "apparel")),
      "RETURN_STORAGE_REVIEW_REQUIRED", "No approved rate for this tier.", 409);
  }
  if ((clock.clock_kind === "customer_waiting" || clock.locked_policy_snapshot.legacy_report_version_id || clock.locked_policy_snapshot.report_release_id) &&
      input.tier_code !== "special_manual_quote") {
    const rates = clock.locked_policy_snapshot.rate_schedule as Record<string, unknown> | undefined;
    const cents = rates?.[`${input.tier_code}_cents`];
    guard(clock.locked_policy_snapshot.policy_version !== "ORDINARY-DEFAULT@draft-default" &&
      typeof cents === "number" && Number.isSafeInteger(cents) && cents > 0 && cents <= (mode === "per_volume_cbm" ? 500000 : 100000) &&
      (rates?.currency === "USD" || rates?.currency === "CNY") &&
      (!input.tier_code.endsWith("_apparel") || clock.locked_policy_snapshot.category === "apparel"),
      "STORAGE_CLOCK_INVALID_STATE", "Verify the historical agreement before applying this storage rate.", 409);
  }
  const effectiveFrom = input.effective_from ?? new Date().toISOString();
  const effectiveFromMs = new Date(effectiveFrom).getTime();
  const activeSeg = (
    await db.query<{ id: string; effective_from: Date }>(
      `SELECT id, effective_from FROM storage_billing_segments WHERE clock_id = $1 AND effective_to IS NULL FOR UPDATE`,
      [clock.id],
    )
  ).rows[0];
  if (activeSeg) {
    guard(
      effectiveFromMs >= activeSeg.effective_from.getTime(),
      "STORAGE_CLOCK_INVALID_STATE",
      "Billing segment effective_from timestamp cannot predate the currently active segment.",
      422,
    );
  }
  await db.query(
    `UPDATE storage_billing_segments
     SET effective_to = $2::timestamptz
     WHERE clock_id = $1 AND effective_to IS NULL`,
    [clock.id, effectiveFrom],
  );

  // Use the clock's locked policy snapshot rates so rate changes never retroactively reprice old clocks
  const rateInfo = unitRateFromSnapshot(clock.locked_policy_snapshot, input.tier_code);
  const qtyUnits = mode === "per_volume_cbm" ? input.volume_cbm! : input.quantity_units;
  const newSegment = await one(
    db,
    `INSERT INTO storage_billing_segments (
       clock_id, org_id, warehouse_item_id, billing_mode, tier_code,
       unit_rate_cents, quantity_units, volume_cbm, currency, effective_from, change_reason, created_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$11,$12)
     RETURNING *`,
    [
      clock.id,
      clock.org_id,
      clock.warehouse_item_id,
      mode,
      input.tier_code,
      rateInfo.unit_rate_cents,
      qtyUnits,
      input.volume_cbm ?? null,
      rateInfo.currency,
      effectiveFrom,
      input.reason,
      actor.id,
    ],
  );

  let nextEventStatus = clock.status;
  if (mode === "special_manual_quote" && clock.status !== "paused_manual_quote") {
    nextEventStatus = "paused_manual_quote";
    await db.query(
      `UPDATE storage_custody_clocks
       SET status = 'paused_manual_quote',
           paused_started_at = COALESCE(paused_started_at, $2::timestamptz),
           paused_responsibility = 'platform',
           updated_at = now()
       WHERE id = $1`,
      [clock.id, effectiveFrom],
    );
  }

  await db.query(
    `INSERT INTO storage_clock_events (
       clock_id, org_id, warehouse_item_id, event_type, previous_status, new_status,
       responsibility, effective_at, actor_id, reason, metadata
     ) VALUES ($1,$2,$3,'billing_segment_changed',$4,$5,'system',$6::timestamptz,$7,$8,$9::jsonb)`,
    [
      clock.id,
      clock.org_id,
      clock.warehouse_item_id,
      clock.status,
      nextEventStatus,
      effectiveFrom,
      actor.id,
      input.reason,
      canonicalJson({ billing_mode: mode, tier_code: input.tier_code, unit_rate_cents: rateInfo.unit_rate_cents, quantity_units: qtyUnits }),
    ],
  );

  await audit(db, actor, "change_storage_billing_segment", "storage_custody_clock", clock.id, {
    billing_mode: mode,
    tier_code: input.tier_code,
    quantity_units: qtyUnits,
  });
  return newSegment;
}

export async function runStorageAccrualAndReminderCycle(
  db: DB,
  opts?: { asOf?: Date; clockIds?: string[] },
) {
  return runStorageCycle(db, opts, true);
}

// Never wait for a tenant while holding a clock: settlement locks the org
// before checking a job and its items. Scheduled scans can skip busy tenants;
// targeted and boundary accruals must reread the selected clocks under lock.
async function runStorageCycle(db: DB, opts: { asOf?: Date; clockIds?: string[] } | undefined, syncJobs: boolean) {
  const asOf = opts?.asOf ?? new Date();
  const asOfMs = asOf.getTime();
  const DAY_MS = 86_400_000;
  const targets = (await db.query<{ id: string; org_id: string; warehouse_item_id: string }>(
    opts?.clockIds
      ? `SELECT id, org_id, warehouse_item_id FROM storage_custody_clocks WHERE id=ANY($1::uuid[])`
      : `SELECT id, org_id, warehouse_item_id FROM storage_custody_clocks
           WHERE status IN ('free_active','waiting_free','overdue_accruing')
             AND free_until_at <= $1::timestamptz + interval '5 days'
           ORDER BY COALESCE(last_accrued_cycle_end, free_until_at), id LIMIT 500`,
    [opts?.clockIds ?? asOf.toISOString()],
  )).rows;
  const ready = new Set<string>();
  for (const org of [...new Set(targets.map(c => c.org_id))].sort()) {
    if (opts?.clockIds) await lock(db, "org:" + org);
    else if (!(await one<{ ok: boolean }>(db,
      "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok", ["org:" + org])).ok) continue;
    ready.add(org);
  }
  const available = (await db.query<{ id: string }>(
    `SELECT id FROM warehouse_items WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE ${opts?.clockIds ? "" : "SKIP LOCKED"}`,
    [targets.filter(c => ready.has(c.org_id)).map(c => c.warehouse_item_id)],
  )).rows;
  const clocks = (await db.query<{
    id: string; org_id: string; warehouse_item_id: string; order_id: string | null;
    status: string; clock_kind: string; locked_policy_snapshot: Record<string, unknown>;
    free_until_at: Date; accrued_cycles: number; accrued_gross_cents: number; disposal_review_flagged_at: Date | null; has_adjustment:boolean;
  }>(
    `SELECT id, org_id, warehouse_item_id, order_id, clock_kind, status, locked_policy_snapshot,
            free_until_at, accrued_cycles, accrued_gross_cents, disposal_review_flagged_at,
            EXISTS (SELECT 1 FROM storage_fee_accruals a WHERE a.clock_id=storage_custody_clocks.id AND a.entry_kind<>'accrual'
              AND NOT EXISTS (SELECT 1 FROM receivable_obligation_sources s WHERE s.source_kind='storage_fee_accrual' AND s.source_id=a.id)
            ) AS has_adjustment
       FROM storage_custody_clocks
       WHERE id=ANY($1::uuid[]) AND warehouse_item_id=ANY($2::uuid[])
         AND status NOT IN ('dispatched_stopped', 'cancelled_stopped')
         -- Only a verified boundary can settle legacy paid batches or
         -- historical clocks that never received a dispatch marker.
         AND (NOT $3::boolean OR NOT EXISTS (
           SELECT 1 FROM dispatch_batch_items bi JOIN dispatch_batches b ON b.id=bi.batch_id
           WHERE bi.item_id=storage_custody_clocks.warehouse_item_id AND bi.released_at IS NULL
             AND ((b.state='paid' AND NOT EXISTS (SELECT 1 FROM outbound_pick_pack_jobs j WHERE j.dispatch_batch_id=b.id))
               OR (b.state IN ('confirmed','quoted','paid') AND NOT EXISTS (
               SELECT 1 FROM storage_clock_events e WHERE e.clock_id=storage_custody_clocks.id
                 AND e.metadata->>'source'='outbound_dispatch' AND e.metadata->>'batch_id'=b.id::text
             )))
         ))
       ORDER BY id FOR UPDATE ${opts?.clockIds ? "" : "SKIP LOCKED"}`,
    [targets.map(c => c.id), available.map(w => w.id),syncJobs],
  )).rows;

  let accruedEntriesCreated = 0;
  let accruedTotalCents = 0;
  let remindersQueued = 0;
  let clocksProcessed = 0;
  const accruedItemIds: string[] = [];

  const unverified = await unverifiedWaitingClocks(db, clocks.filter(c=>c.clock_kind==="customer_waiting").map(c=>c.id));
  const adjusted = clocks.filter(c=>c.has_adjustment).map(c=>c.id);
  if (adjusted.length) {
    for (const ledger of await openStorageLedgers(db,{clockIds:adjusted})) {
      if (ledger.review) unverified.add(ledger.clock_id);
    }
  }
  for (const clock of clocks) {
    if (unverified.has(clock.id)) continue;
    if (clock.clock_kind === "return_reintake" && !(await returnCanAccrue(db, clock.id))) continue;
    clocksProcessed++;
    const freeUntilMs = clock.free_until_at.getTime();
    const remindersCfgRaw = clock.locked_policy_snapshot.reminder_schedule as Partial<ReminderSchedule> | undefined;
    const beforeDays = Array.isArray(remindersCfgRaw?.before_expiry_days)
      ? remindersCfgRaw!.before_expiry_days
      : DEFAULT_REMINDER_SCHEDULE.before_expiry_days;
    const overdueDays = Array.isArray(remindersCfgRaw?.overdue_days)
      ? remindersCfgRaw!.overdue_days
      : DEFAULT_REMINDER_SCHEDULE.overdue_days;

    // 1. Deduplicated reminders (before expiry, day 0, and overdue thresholds; pauses suppress overdue reminders)
    const reminderCandidates: Array<{ stageCode: string; reminderKey: string }> = [];
    const msUntilExpiry = freeUntilMs - asOfMs;
    if (syncJobs && clock.status !== "paused_platform" && clock.status !== "paused_manual_quote") {
      if (msUntilExpiry > 0) {
        for (const d of beforeDays) {
          if (msUntilExpiry <= d * DAY_MS && (d === 5 || d === 3 || d === 1)) {
            reminderCandidates.push({
              stageCode: `expiring_${d}d`,
              reminderKey: `expiring_${d}d:${clock.free_until_at.toISOString().slice(0, 10)}`,
            });
          }
        }
      } else {
        reminderCandidates.push({
          stageCode: "expired_day0",
          reminderKey: `expired_day0:${clock.free_until_at.toISOString().slice(0, 10)}`,
        });
        const overdueElapsedDays = Math.floor((asOfMs - freeUntilMs) / DAY_MS);
        for (const od of overdueDays) {
          if (overdueElapsedDays >= od && (od === 7 || od === 15 || od === 30 || od === 60)) {
            const stage = od === 60 ? "overdue_60d_review" : `overdue_${od}d`;
            reminderCandidates.push({
              stageCode: stage,
              reminderKey: `${stage}:${clock.free_until_at.toISOString().slice(0, 10)}`,
            });
          }
        }
      }
    }

    for (const rem of reminderCandidates) {
      const existingRem = (
        await db.query(
          `SELECT id FROM storage_reminder_dispatches WHERE clock_id = $1 AND reminder_key = $2`,
          [clock.id, rem.reminderKey],
        )
      ).rows[0];
      if (!existingRem) {
        const outboxRow = await one<{ id: string }>(
          db,
          `INSERT INTO outbox_events (type, payload)
           VALUES ('storage.clock_notice', $1::jsonb) RETURNING id::text AS id`,
          [
            JSON.stringify({
              clock_id: clock.id,
              org_id: clock.org_id,
              order_id: clock.order_id,
              item_id: clock.warehouse_item_id,
              stage_code: rem.stageCode,
              free_until_at: clock.free_until_at.toISOString(),
            }),
          ],
        );
        await db.query(
          `INSERT INTO storage_reminder_dispatches (clock_id, org_id, reminder_key, stage_code, outbox_event_id, scheduled_for)
           VALUES ($1, $2, $3, $4, $5::bigint, $6::timestamptz)
           ON CONFLICT (clock_id, reminder_key) DO NOTHING`,
          [clock.id, clock.org_id, rem.reminderKey, rem.stageCode, outboxRow.id, asOf.toISOString()],
        );
        remindersQueued++;
        if (rem.stageCode === "overdue_60d_review" && !clock.disposal_review_flagged_at) {
          await db.query(
            `UPDATE storage_custody_clocks SET disposal_review_flagged_at = $2::timestamptz, updated_at = now() WHERE id = $1`,
            [clock.id, asOf.toISOString()],
          );
        }
      }
    }

    // 2. Automated 24h billing accrual (skipped during platform/manual pauses or before expiry)
    if (clock.status === "paused_platform" || clock.status === "paused_manual_quote" || asOfMs <= freeUntilMs) {
      continue;
    }

    const segments = (
      await db.query<{
        id: string;
        billing_mode: StorageBillingMode;
        tier_code: StorageTierCode;
        unit_rate_cents: number;
        quantity_units: string;
        currency: "USD" | "CNY";
        effective_from: Date;
        effective_to: Date | null;
      }>(
        `SELECT id, billing_mode, tier_code, unit_rate_cents, quantity_units, currency, effective_from, effective_to
         FROM storage_billing_segments
         WHERE clock_id = $1
         ORDER BY effective_from ASC`,
        [clock.id],
      )
    ).rows;
    if (segments.length === 0) continue;

    // Undo completed pauses in reverse order for boundaries that happened
    // BEFORE the hold. A missed cycle that started at the old rate cannot
    // move onto a newer segment just because the deadline slid during rework.
    const shifts = (await db.query<{ at: Date; delta_ms: string }>(
      `SELECT effective_at AS at, extract(epoch FROM (free_until_after-free_until_before))*1000 AS delta_ms
       FROM storage_clock_events WHERE clock_id=$1 AND free_until_after>free_until_before
         AND previous_status IN ('paused_platform','paused_manual_quote')
       ORDER BY id DESC`, [clock.id],
    )).rows;
    const wallTime = (ms: number) => shifts.reduce((t, p) =>
      t < p.at.getTime() ? t - Number(p.delta_ms) : t, ms);

    // The immutable cycle number, not the moving wall-clock deadline, is the cursor.
    let cycleIndex = clock.accrued_cycles + 1;
    let clockAddedCents = 0;
    let lastCycleEndIso: string | null = null;
    let highestCycleIndex = clock.accrued_cycles;

    while (true) {
      const serviceStart = freeUntilMs + (cycleIndex - 1) * DAY_MS;
      if (serviceStart >= asOfMs) break;
      const cycleStartMs = wallTime(serviceStart);
      const cycleEndMs = wallTime(serviceStart + DAY_MS); // Charge every started 24h service cycle strictly after free_until_at

      // Find the segment covering cycleStartMs (falling back to latest segment started before cycleEndMs)
      const activeSeg =
        segments.find(
          (s) =>
            s.effective_from.getTime() <= cycleStartMs &&
            (s.effective_to === null || s.effective_to.getTime() > cycleStartMs),
        ) ??
        [...segments].reverse().find((s) => s.effective_from.getTime() < cycleEndMs);

      if (activeSeg && activeSeg.billing_mode !== "special_manual_quote" && activeSeg.unit_rate_cents > 0) {
        const qtyNum = Number(activeSeg.quantity_units);
        const amountCents = Math.round(activeSeg.unit_rate_cents * qtyNum);
        if (amountCents > 0) {
          const periodKey = `cycle:${clock.id}:${cycleIndex}`;
          const inserted = (
            await db.query<{ id: string }>(
              `INSERT INTO storage_fee_accruals (
                 clock_id, segment_id, org_id, warehouse_item_id, accrual_period_key, entry_kind,
                 cycle_index, cycle_started_at, cycle_ended_at, billing_mode, tier_code,
                 unit_rate_cents, quantity_units, amount_cents, currency
               ) VALUES (
                 $1, $2, $3, $4, $5, 'accrual',
                 $6, $7::timestamptz, $8::timestamptz, $9, $10,
                 $11, $12, $13, $14
               )
               ON CONFLICT (clock_id, accrual_period_key, entry_kind) DO NOTHING
               RETURNING id`,
              [
                clock.id,
                activeSeg.id,
                clock.org_id,
                clock.warehouse_item_id,
                periodKey,
                cycleIndex,
                new Date(cycleStartMs).toISOString(),
                new Date(cycleEndMs).toISOString(),
                activeSeg.billing_mode,
                activeSeg.tier_code,
                activeSeg.unit_rate_cents,
                activeSeg.quantity_units,
                amountCents,
                activeSeg.currency,
              ],
            )
          ).rows[0];
          if (inserted) {
            accruedEntriesCreated++;
            accruedTotalCents += amountCents;
            clockAddedCents += amountCents;
          }
        }
      }
      highestCycleIndex = Math.max(highestCycleIndex, cycleIndex);
      lastCycleEndIso = new Date(cycleEndMs).toISOString();
      cycleIndex++;
    }

    if (clockAddedCents > 0 || clock.status !== "overdue_accruing") {
      await db.query(
        `UPDATE storage_custody_clocks
         SET status = 'overdue_accruing',
             last_accrued_cycle_end = COALESCE($2::timestamptz, last_accrued_cycle_end),
             accrued_cycles = GREATEST(accrued_cycles, $3),
             accrued_gross_cents = accrued_gross_cents + $4,
             updated_at = now()
         WHERE id = $1`,
        [clock.id, lastCycleEndIso, highestCycleIndex, clockAddedCents],
      );
    }
    if (clockAddedCents > 0) {
      accruedItemIds.push(clock.warehouse_item_id);
    }
  }

  if (syncJobs && accruedItemIds.length > 0) {
    const { syncOutboundDispatchBatchReleaseFromItems } = await import("./outbound-packing");
    await syncOutboundDispatchBatchReleaseFromItems(db, [...new Set(accruedItemIds)]);
  }

  return {
    clocks_processed: clocksProcessed,
    accrued_entries_created: accruedEntriesCreated,
    accrued_total_cents: accruedTotalCents,
    reminders_queued: remindersQueued,
  };
}

type StorageEntry = {
  id: string; clock_id: string; warehouse_item_id: string; clock_kind: string;
  segment_id:string; cycle_index:number; accrual_period_key:string;
  entry_kind:"accrual"|"waiver"|"reversal"; amount_cents:number; currency:"USD"|"CNY";
  valid_source:boolean; allocations:unknown;
};
type StorageBalance = { entry:StorageEntry; remaining:number };
type Allocation = { accrual_id:string; period_key:string; amount_cents:number; currency:string };
export type OpenStorageLedger = {
  clock_id:string; warehouse_item_id:string; review:boolean; balances:StorageBalance[];
  sources:StorageEntry[]; net_cents:number;
};

// The MFA approval is one immutable adjustment, even when it covers several
// days. Its event must allocate every cent to a still-open original period.
// A pre-upgrade unallocated credit is neither a payment for tomorrow nor
// permission to bill the same day again: keep the whole clock under review.
function resolveOpenStorage(entries: StorageEntry[], unverified:boolean): OpenStorageLedger {
  const first=entries[0]!;
  const ledger:OpenStorageLedger={clock_id:first.clock_id,warehouse_item_id:first.warehouse_item_id,
    review:true,balances:[],sources:[],net_cents:0};
  if (unverified || entries.some(a=>!a.valid_source || a.currency!==first.currency)) return ledger;
  const periods=new Map<string,StorageBalance>();
  const adjustments: Array<{ entry:StorageEntry; allocations:Allocation[] }>=[];
  for (const entry of entries) {
    if (entry.entry_kind==="accrual") periods.set(entry.id,{entry,remaining:entry.amount_cents});
    else if (Array.isArray(entry.allocations)) adjustments.push({entry,allocations:entry.allocations});
    else return ledger;
  }
  for (const {entry,allocations} of adjustments) {
    let amount=-entry.amount_cents;
    const seen=new Set<string>();
    for (const a of allocations) {
      const source=periods.get(a?.accrual_id);
      if (!source || seen.has(a.accrual_id) || source.entry.accrual_period_key!==a.period_key ||
          a.currency!==entry.currency || !Number.isSafeInteger(a.amount_cents) || a.amount_cents<=0 ||
          a.amount_cents>source.remaining) return ledger;
      seen.add(a.accrual_id);
      source.remaining-=a.amount_cents;
      amount-=a.amount_cents;
    }
    if (amount!==0) return ledger;
  }
  ledger.balances=[...periods.values()].filter(p=>p.remaining>0).sort((a,b)=>a.entry.cycle_index-b.entry.cycle_index);
  ledger.net_cents=ledger.balances.reduce((n,p)=>n+p.remaining,0);
  // Fully settled periods stay out of subsequent bills. When one adjustment
  // spans several sources, post the entire linked group together or not at all.
  const selected=new Set(ledger.balances.map(p=>p.entry.id));
  for (const {entry,allocations} of adjustments.reverse()) {
    if (allocations.some(a=>selected.has(a.accrual_id))) {
      selected.add(entry.id);
      for (const a of allocations) selected.add(a.accrual_id);
    }
  }
  ledger.sources=entries.filter(a=>selected.has(a.id));
  ledger.review=ledger.sources.reduce((n,a)=>n+a.amount_cents,0)!==ledger.net_cents;
  return ledger;
}

export async function openStorageLedgers(
  db:DB, scope:{clockIds:string[]}|{orgId:string;itemIds:string[]}|{orgId:string;allItems:true},
) {
  // An empty item list is never the organization-wide account closure check.
  guard("clockIds" in scope || "itemIds" in scope || scope.allItems === true,
    "STORAGE_LEDGER_REVIEW_REQUIRED", "An explicit storage ledger scope is required.", 409);
  const filter = "clockIds" in scope
    ? { sql: "c.id=ANY($1::uuid[])", params: [scope.clockIds] }
    : "itemIds" in scope
      ? { sql: "c.warehouse_item_id=ANY($1::uuid[]) AND c.org_id=$2", params: [scope.itemIds,scope.orgId] }
      : { sql: "c.org_id=$1", params: [scope.orgId] };
  const rows=(await db.query<StorageEntry>(
    `SELECT a.id,a.clock_id,c.warehouse_item_id,c.clock_kind,a.segment_id,a.cycle_index,a.accrual_period_key,
            a.entry_kind,a.amount_cents,a.currency,
            (a.receivable_obligation_id IS NULL AND a.org_id=c.org_id AND a.warehouse_item_id=c.warehouse_item_id
              AND seg.clock_id=c.id AND seg.org_id=c.org_id AND seg.warehouse_item_id=c.warehouse_item_id
              AND seg.currency=a.currency) AS valid_source,
            e.metadata->'allocations' AS allocations
       FROM storage_custody_clocks c JOIN storage_fee_accruals a ON a.clock_id=c.id
       JOIN storage_billing_segments seg ON seg.id=a.segment_id
       LEFT JOIN storage_clock_events e ON a.entry_kind<>'accrual' AND e.clock_id=a.clock_id
         AND e.event_type='storage_fee_'||a.entry_kind AND e.metadata->>'entry_id'=a.id::text
         AND e.org_id=a.org_id AND e.warehouse_item_id=a.warehouse_item_id AND e.actor_id=a.waived_by
         AND e.metadata->'amount_cents'=to_jsonb(-a.amount_cents)
       WHERE ${filter.sql}
         AND NOT EXISTS (SELECT 1 FROM receivable_obligation_sources s
           WHERE s.source_kind='storage_fee_accrual' AND s.source_id=a.id)
       ORDER BY c.id,a.cycle_index,e.id,a.id`,
    filter.params)).rows;
  const groups=new Map<string,StorageEntry[]>();
  for (const row of rows) {
    const entries=groups.get(row.clock_id)??[];
    entries.push(row);
    groups.set(row.clock_id,entries);
  }
  const unverified=await unverifiedWaitingClocks(db,[...groups].filter(([,a])=>a[0]!.clock_kind==="customer_waiting").map(([id])=>id));
  return [...groups].map(([id,entries])=>resolveOpenStorage(entries,unverified.has(id)));
}

export function assertStorageLedgerVerified(ledger:OpenStorageLedger|undefined) {
  guard(!ledger?.review,"STORAGE_LEDGER_REVIEW_REQUIRED",
    "Verify the original waiting terms and storage adjustment periods before billing or release.",409);
}

export async function applyStorageFeeWaiverOrReversal(
  db: DB,
  actor: Actor,
  clockId: string,
  rawInput: unknown,
  sessionHash: string,
) {
  await requireStaffPermission(db, actor, "storage.fee_waive");
  await requireStaffMfa(db, actor, sessionHash, 15);
  const input = waiveStorageFeeSchema.parse(rawInput ?? {});
  await lockClockOwner(db, clockId);

  const clock = (
    await db.query<{
      id: string;
      org_id: string;
      warehouse_item_id: string;
      status: string;
      accrued_gross_cents: number;
      waived_cents: number;
      accrued_cycles: number;
    }>(`SELECT id, org_id, warehouse_item_id, status, accrued_gross_cents, waived_cents, accrued_cycles FROM storage_custody_clocks WHERE id = $1 FOR UPDATE`, [clockId])
  ).rows[0];
  guard(clock, "NOT_FOUND", `Storage clock '${clockId}' not found.`, 404);
  const [ledger] = await openStorageLedgers(db,{clockIds:[clock.id]});
  assertStorageLedgerVerified(ledger);
  guard(ledger && input.amount_cents<=ledger.net_cents &&
        input.amount_cents<=clock.accrued_gross_cents-clock.waived_cents,
    "STORAGE_WAIVER_EXCEEDS_OUTSTANDING",
    "Only unbilled storage periods can be adjusted here. Review an existing bill or payment in Finance.",422);

  const allocations:Allocation[]=[];
  let needed=input.amount_cents;
  for (const {entry,remaining} of ledger.balances) {
    const cents=Math.min(needed,remaining);
    allocations.push({accrual_id:entry.id,period_key:entry.accrual_period_key,currency:entry.currency,amount_cents:cents});
    needed-=cents;
    if (needed===0) break;
  }
  // Keep the original API's one negative entry and amount per approval.
  // Its coverage spans the allocated periods, not the time of the approval
  // or the latest segment. The event below contains the exact allocation.
  const entry = await one(db,
    `INSERT INTO storage_fee_accruals (
       clock_id, segment_id, org_id, warehouse_item_id, accrual_period_key, entry_kind,
       cycle_index, cycle_started_at, cycle_ended_at, billing_mode, tier_code,
       unit_rate_cents, quantity_units, amount_cents, currency, waived_by, reason
     ) SELECT a.clock_id,a.segment_id,a.org_id,a.warehouse_item_id,$3,$4,
         a.cycle_index,a.cycle_started_at,b.cycle_ended_at,a.billing_mode,a.tier_code,
         a.unit_rate_cents,a.quantity_units,$5,a.currency,$6,$7
       FROM storage_fee_accruals a JOIN storage_fee_accruals b ON b.clock_id=a.clock_id
       WHERE a.id=$1 AND b.id=$2 RETURNING *`,
    [allocations[0]!.accrual_id,allocations.at(-1)!.accrual_id,`${input.entry_kind}:${clock.id}:${uuid()}`,
      input.entry_kind,-input.amount_cents,actor.id,input.reason]);

  await db.query(
    `UPDATE storage_custody_clocks SET waived_cents = waived_cents + $2, updated_at = now() WHERE id = $1`,
    [clock.id, input.amount_cents],
  );

  await db.query(
    `INSERT INTO storage_clock_events (
       clock_id, org_id, warehouse_item_id, event_type, previous_status, new_status,
       responsibility, effective_at, actor_id, reason, metadata
     ) VALUES ($1,$2,$3,$4,$5,$5,'system',now(),$6,$7,$8::jsonb)`,
    [
      clock.id,
      clock.org_id,
      clock.warehouse_item_id,
      `storage_fee_${input.entry_kind}`,
      clock.status,
      actor.id,
      input.reason,
      canonicalJson({ amount_cents: input.amount_cents, entry_id: entry.id, allocations }),
    ],
  );

  await audit(db, actor, `storage_fee_${input.entry_kind}`, "storage_custody_clock", clock.id, {
    amount_cents: input.amount_cents,
    entry_id: entry.id, allocations,
  });
  const { syncOutboundDispatchBatchReleaseFromItems } = await import("./outbound-packing");
  await syncOutboundDispatchBatchReleaseFromItems(db, [clock.warehouse_item_id]);
  return entry;
}

// ---------- 4. Customer Order Storage View (PAGE-C13) & Staff Ledger ----------

// The clock column is gross less local adjustments, not the balance of a
// receivable. Settle only exact original sources, once per obligation. A
// refund preserves the payment record and is not permission to rebill.
const storageBalanceProjection = `
  LEFT JOIN LATERAL (
    SELECT SUM(CASE WHEN o.voided_at IS NOT NULL OR o.state IN ('cancelled','superseded')
                      THEN o.amount_cents ELSE LEAST(o.amount_cents,o.paid_cents+o.waived_cents) END) AS settled
    FROM receivable_obligations o
    WHERE o.storage_clock_id=c.id AND o.org_id=c.org_id AND o.warehouse_item_id=c.warehouse_item_id
      AND o.purpose='overdue_storage' AND o.amount_cents=(
        SELECT SUM(s.amount_cents) FROM receivable_obligation_sources s
        JOIN storage_fee_accruals a ON a.id=s.source_id AND a.clock_id=c.id AND a.org_id=c.org_id
          AND a.warehouse_item_id=c.warehouse_item_id AND a.amount_cents=s.amount_cents AND a.currency=o.currency
        WHERE s.obligation_id=o.id AND s.source_kind='storage_fee_accrual' AND s.org_id=c.org_id)
  ) balance ON true
  LEFT JOIN LATERAL (
    SELECT currency FROM storage_billing_segments s WHERE s.clock_id=c.id
      AND s.org_id=c.org_id AND s.warehouse_item_id=c.warehouse_item_id ORDER BY effective_from DESC,id LIMIT 1
  ) last_rate ON true`;
const currentStorageCurrency = `COALESCE(last_rate.currency,c.locked_policy_snapshot#>>'{rate_schedule,currency}') AS currency`;

async function reviewStorageBalances(
  db:DB, clocks: Array<{id:string;clock_kind:string;item_code:string;order_public_no:string|null}>,
) {
  const unverified=await unverifiedWaitingClocks(db,clocks.filter(c=>c.clock_kind==="customer_waiting").map(c=>c.id));
  const ledgers=await openStorageLedgers(db,{clockIds:clocks.map(c=>c.id)});
  const allocationReview=new Set(ledgers.filter(l=>l.review).map(l=>l.clock_id));
  const pending=clocks.flatMap(c=>{
    const reason=unverified.has(c.id)?"waiting_unverified":allocationReview.has(c.id)?"allocation_unverified":null;
    return reason ? [{item_code:c.item_code,order_public_no:c.order_public_no,reason}] : [];
  });
  return {unverified,allocationReview,pending};
}

export async function getOrderStorageSummaryForCustomer(
  db: DB,
  actor: Actor,
  orderIdOrPublicNo: string,
) {
  guard(actor.kind === "customer", "FORBIDDEN", "Customer organization context required.", 403);
  const orgId = organization(actor);
  guard(orgId, "FORBIDDEN", "Customer organization context required.", 403);

  const isUuid = /^[a-f0-9-]{36}$/i.test(orderIdOrPublicNo);
  const ord = (
    await db.query<{ id: string; public_no: string; state: string; report_published_at: string | null }>(
      isUuid
        ? `SELECT id, public_no, state, report_published_at FROM orders WHERE id = $1 AND org_id = $2`
        : `SELECT id, public_no, state, report_published_at FROM orders WHERE public_no = $1 AND org_id = $2`,
      [orderIdOrPublicNo, orgId],
    )
  ).rows[0];
  guard(ord, "NOT_FOUND", "Order not found.", 404);

  const clocks = (
    await db.query<{
      id: string;
      warehouse_item_id: string;
      item_code: string;
      clock_kind: string;
      status: string;
      policy_timezone: string;
      free_window_days: number;
      free_started_at: string;
      free_until_at: string;
      accumulated_platform_paused_seconds: string;
      paused_started_at: string | null;
      last_accrued_cycle_end: string | null;
      accrued_cycles: number;
      accrued_gross_cents: number;
      waived_cents: number;
      outstanding_cents: number;
      locked_policy_snapshot: Record<string, unknown>;
      billing_mode: string | null;
      tier_code: string | null;
      unit_rate_cents: number | null;
      quantity_units: string | null;
      currency: string | null;
    }>(
      `SELECT c.id, c.warehouse_item_id, w.code AS item_code, c.clock_kind, c.status,
              c.policy_timezone, c.free_window_days, c.free_started_at, c.free_until_at,
              c.accumulated_platform_paused_seconds, c.paused_started_at, c.last_accrued_cycle_end,
              c.accrued_cycles, c.accrued_gross_cents, c.waived_cents,
              GREATEST(0,c.outstanding_cents-COALESCE(balance.settled,0))::int AS outstanding_cents,
              c.locked_policy_snapshot,
              seg.billing_mode, seg.tier_code, seg.unit_rate_cents, seg.quantity_units, ${currentStorageCurrency}
       FROM storage_custody_clocks c
       JOIN warehouse_items w ON w.id = c.warehouse_item_id AND w.org_id=c.org_id
       ${storageBalanceProjection}
       LEFT JOIN storage_billing_segments seg ON seg.clock_id = c.id AND seg.effective_to IS NULL
       WHERE c.org_id = $1
         AND (
           c.order_id = $2
           OR EXISTS (
             SELECT 1 FROM order_line_item_links l
             JOIN order_lines ol ON ol.id = l.order_line_id
             WHERE ol.order_id = $2 AND l.item_id = c.warehouse_item_id AND l.unlinked_at IS NULL
           )
         )
       ORDER BY c.free_started_at DESC`,
      [orgId, ord.id],
    )
  ).rows;

  const nowMs = Date.now();
  const review=await reviewStorageBalances(db,clocks.map(c=>({...c,order_public_no:ord.public_no})));
  const currencies=new Set(clocks.map(c=>c.currency));
  const totalOutstandingCents = review.pending.length || currencies.size>1 || currencies.has(null)
    ? null : clocks.reduce((acc, c) => acc + Number(c.outstanding_cents), 0);
  const publicPolicy = await getPublicStoragePolicySummary(db);

  return {
    order_id: ord.id,
    order_public_no: ord.public_no,
    order_state: ord.state,
    report_published_at: ord.report_published_at,
    total_outstanding_cents: totalOutstandingCents,
    pending_reviews: [...await listPendingStorageReviews(db, orgId, ord.id, null), ...review.pending],
    policy_summary: publicPolicy,
    items: clocks.map((c) => {
      const unknownWaiting=review.unverified.has(c.id);
      const remainingMs = new Date(c.free_until_at).getTime() - (c.paused_started_at ? new Date(c.paused_started_at).getTime() : nowMs);
      return {
        clock_id: c.id,
        item_id: c.warehouse_item_id,
        item_code: c.item_code,
        clock_kind: c.clock_kind,
        status: c.status,
        policy_timezone: c.policy_timezone,
        locked_policy_version: (c.locked_policy_snapshot?.policy_version as string) ?? "locked",
        free_window_days: unknownWaiting ? null : c.free_window_days,
        free_started_at: c.free_started_at,
        free_until_at: unknownWaiting ? null : c.free_until_at,
        remaining_free_days: unknownWaiting ? null : remainingMs > 0 ? Math.ceil(remainingMs / 86_400_000) : 0,
        platform_paused_seconds: Number(c.accumulated_platform_paused_seconds ?? 0),
        billing_mode: c.billing_mode,
        tier_code: c.tier_code,
        daily_rate_cents: !unknownWaiting && c.unit_rate_cents && c.quantity_units ? Math.round(c.unit_rate_cents * Number(c.quantity_units)) : null,
        currency: c.currency,
        accrued_cycles: c.accrued_cycles,
        last_accrued_cycle_end: c.last_accrued_cycle_end,
        accrued_gross_cents: c.accrued_gross_cents,
        waived_cents: c.waived_cents,
        outstanding_cents: unknownWaiting || review.allocationReview.has(c.id) ? null : c.outstanding_cents,
      };
    }),
  };
}

export async function listStaffStorageClocks(
  db: DB,
  actor: Actor,
  opts?: { status?: string | null; orgId?: string | null },
) {
  await requireStaffPermission(db, actor, "storage.clock_manage");
  const scopedWarehouses = await resolveScopedWarehouses(db, actor);
  if (scopedWarehouses !== null && scopedWarehouses.length === 0) {
    return { items: [] };
  }
  const clocks = (
    await db.query<{id:string;clock_kind:string;item_code:string;order_public_no:string|null;balance_cents:number}>(
      `SELECT c.*, w.code AS item_code, COALESCE(sl.warehouse_id, p.warehouse_id)::text AS warehouse_id,
              (SELECT o.public_no FROM orders o WHERE o.id=c.order_id AND o.org_id=c.org_id) AS order_public_no,
              GREATEST(0,c.outstanding_cents-COALESCE(balance.settled,0))::int AS balance_cents,
              seg.billing_mode, seg.tier_code, seg.unit_rate_cents, seg.quantity_units, ${currentStorageCurrency}
       FROM storage_custody_clocks c
       JOIN warehouse_items w ON w.id = c.warehouse_item_id AND w.org_id=c.org_id
       ${storageBalanceProjection}
       LEFT JOIN storage_locations sl ON sl.id = w.location_id
       LEFT JOIN packages p ON p.id = w.package_id
       LEFT JOIN storage_billing_segments seg ON seg.clock_id = c.id AND seg.effective_to IS NULL
       WHERE ($1::text IS NULL OR c.status = $1)
         AND ($2::uuid IS NULL OR c.org_id = $2)
         AND ($3::uuid[] IS NULL OR COALESCE(sl.warehouse_id, p.warehouse_id) = ANY($3::uuid[]))
       ORDER BY c.free_until_at ASC
       LIMIT 200`,
      [opts?.status ?? null, opts?.orgId ?? null, scopedWarehouses],
    )
  ).rows;
  const review=await reviewStorageBalances(db,clocks);
  return {
    items:clocks.map(({balance_cents,order_public_no: _order,...c})=>({
      ...c, outstanding_cents:review.unverified.has(c.id)||review.allocationReview.has(c.id) ? null : balance_cents,
      ...(review.unverified.has(c.id) ? {free_window_days:null,free_until_at:null,unit_rate_cents:null} : {}),
    })),
    pending_reviews:[...await listPendingStorageReviews(db, opts?.orgId ?? null, null, scopedWarehouses), ...review.pending],
  };
}
