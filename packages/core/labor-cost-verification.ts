import { z } from "zod";
import type { DB } from "../db";
import { audit, guard, lock, one, role, uuid, type Actor } from "./common";
import { assertWarehouseAccess, resolveScopedWarehouses } from "./label-templates";
import { computeEffectiveStaffPermissions } from "./rbac-admin";

export const LABOR_ACTIVITY_CODES = [
  "order_prep",
  "parcel_intake",
  "unbox_count",
  "sku_label",
  "garment_prep",
  "visual_inspect",
  "module_inspect",
  "measurement_point",
  "remeasurement",
  "photo_capture",
  "photo_retake",
  "video_capture",
  "video_retake",
  "file_upload",
  "transcode_process",
  "upload_retry",
  "exception_log",
  "qa_review",
  "qa_rework",
  "report_compile",
  "repack_putaway",
  "outbound_prep",
  "support",
] as const;

export const DEFAULT_REQUIRED_PHYSICAL_ACTIVITIES = [
  "garment_prep",
  "photo_capture",
  "file_upload",
  "remeasurement",
  "qa_review",
  "repack_putaway",
  "outbound_prep",
] as const;

const createCampaignSchema = z.object({
  campaign_code: z.string().trim().regex(/^[A-Z0-9_-]{4,64}$/),
  title_zh: z.string().trim().min(2).max(200),
  title_en: z.string().trim().min(2).max(200),
  warehouse_id: z.string().uuid(),
  evidence_mode: z.enum(["isolated_benchmark", "real_physical_trial"]).default("isolated_benchmark"),
  target_sample_size: z.number().int().min(1).max(10000).default(10),
  min_samples_per_activity: z.number().int().min(1).max(1000).default(3),
  required_activities: z.array(z.enum(LABOR_ACTIVITY_CODES)).min(1).max(23).optional(),
}).strict();

const ingestObservationSchema = z.object({
  labor_time_event_id: z.string().uuid().optional(),
  activity_code: z.enum(LABOR_ACTIVITY_CODES).optional(),
  complexity_code: z.enum(["ALL", "L1", "L2", "L3", "L4", "L5"]).default("L2"),
  provenance: z.enum(["simulated_software", "measured_system", "measured_field"]).optional(),
  active_labor_seconds: z.number().int().min(0).max(86400).optional(),
  non_parallel_wait_seconds: z.number().int().min(0).max(86400).default(0),
  background_system_seconds: z.number().int().min(0).max(86400).default(0),
  total_lead_seconds: z.number().int().min(0).max(172800).optional(),
  is_rework: z.boolean().default(false),
  transfer_blocked: z.boolean().default(false),
  device_id: z.string().uuid().optional(),
  workstation_id: z.string().uuid().optional(),
  physical_sample_ref: z.string().trim().min(3).max(120).optional(),
  operator_id: z.string().uuid().optional(),
  note: z.string().trim().max(500).optional(),
  observed_at: z.string().datetime().optional(),
}).strict();

const computeSnapshotSchema = z.object({
  projected_daily_orders: z.number().int().min(1).max(5000).default(25),
  items_per_order: z.number().int().min(1).max(200).default(5),
  drift_threshold_pct: z.number().min(5).max(200).default(25),
}).strict();

const overviewQuerySchema = z.object({
  warehouse_id: z.string().uuid().optional(),
  evidence_mode: z.enum(["isolated_benchmark", "real_physical_trial"]).optional(),
}).strict();

/** Deterministic linear-interpolated percentile (returns null on empty input — never fake 0). */
export function computeQuantile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return Number(sorted[0].toFixed(2));
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return Number(sorted[lo].toFixed(2));
  const frac = idx - lo;
  return Number((sorted[lo] + (sorted[hi] - sorted[lo]) * frac).toFixed(2));
}

function summarizeBucket(values: readonly number[]) {
  if (values.length === 0) {
    return { count: 0, p50_sec: null, p75_sec: null, p90_sec: null, mean_sec: null };
  }
  const sum = values.reduce((acc, v) => acc + v, 0);
  return {
    count: values.length,
    p50_sec: computeQuantile(values, 0.5),
    p75_sec: computeQuantile(values, 0.75),
    p90_sec: computeQuantile(values, 0.9),
    mean_sec: Number((sum / values.length).toFixed(2)),
  };
}

export async function createLaborVerificationCampaign(db: DB, actor: Actor, rawInput: unknown) {
  role(actor, "super_admin", "warehouse_admin");
  const input = createCampaignSchema.parse(rawInput ?? {});
  await assertWarehouseAccess(db, actor, input.warehouse_id);

  const wh = (
    await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM warehouses WHERE id = $1`,
      [input.warehouse_id],
    )
  ).rows[0];
  guard(wh && wh.status === "active", "NOT_FOUND", "Active target warehouse not found.", 404);

  const requiredActivities = input.required_activities ?? [...DEFAULT_REQUIRED_PHYSICAL_ACTIVITIES];
  const created = await one<Record<string, unknown>>(
    db,
    `INSERT INTO labor_verification_campaigns (
       id, campaign_code, title_zh, title_en, warehouse_id, evidence_mode,
       target_sample_size, min_samples_per_activity, required_activities,
       status, readiness_verdict, commercial_approval_owner, created_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], 'running', 'PENDING_REAL_WAREHOUSE_TRIALS', 'TASK-197B', $10)
     RETURNING *`,
    [
      uuid(),
      input.campaign_code,
      input.title_zh,
      input.title_en,
      input.warehouse_id,
      input.evidence_mode,
      input.target_sample_size,
      input.min_samples_per_activity,
      requiredActivities,
      actor.id,
    ],
  );

  await audit(db, actor, "create_labor_verification_campaign", "labor_verification_campaigns", String(created.id), {
    campaign_code: input.campaign_code,
    warehouse_id: input.warehouse_id,
    evidence_mode: input.evidence_mode,
  });

  return { campaign: created };
}

export async function ingestLaborVerificationObservation(
  db: DB,
  actor: Actor,
  campaignId: string,
  rawInput: unknown,
) {
  role(actor, "super_admin", "warehouse_admin");
  const input = ingestObservationSchema.parse(rawInput ?? {});

  const campaign = (
    await db.query<{
      id: string;
      warehouse_id: string;
      evidence_mode: "isolated_benchmark" | "real_physical_trial";
      status: string;
    }>(
      `SELECT id, warehouse_id, evidence_mode, status FROM labor_verification_campaigns WHERE id = $1 FOR UPDATE`,
      [campaignId],
    )
  ).rows[0];
  guard(campaign, "NOT_FOUND", "Labor verification campaign not found.", 404);
  await assertWarehouseAccess(db, actor, campaign.warehouse_id);
  guard(
    campaign.status === "draft" || campaign.status === "running",
    "INVALID_STATE",
    `Cannot ingest observations into campaign in status '${campaign.status}'.`,
    409,
  );

  let activityCode = input.activity_code;
  let complexityCode = input.complexity_code;
  let provenance = input.provenance;
  let activeLaborSec = input.active_labor_seconds;
  let nonParallelWaitSec = input.non_parallel_wait_seconds;
  let backgroundSec = input.background_system_seconds;
  let isRework = input.is_rework;
  let deviceId = input.device_id ?? null;
  let workstationId = input.workstation_id ?? null;
  let operatorId = input.operator_id ?? actor.id;
  let observedAt = input.observed_at ? new Date(input.observed_at) : new Date();

  if (input.labor_time_event_id) {
    const ev = (
      await db.query<{
        id: string;
        warehouse_id: string | null;
        activity_code: string;
        complexity_code: string | null;
        time_bucket: "active_labor" | "non_parallel_wait" | "background_system" | "interruption";
        data_provenance: string;
        effective_seconds: number | null;
        raw_elapsed_seconds: number | null;
        status: string;
        is_rework: boolean;
        device_id: string | null;
        workstation_id: string | null;
        operator_id: string;
        ended_at: Date | null;
      }>(
        `SELECT id, warehouse_id, activity_code, complexity_code, time_bucket, data_provenance,
                effective_seconds, raw_elapsed_seconds, status, is_rework, device_id, workstation_id, operator_id, ended_at
         FROM labor_time_events
         WHERE id = $1`,
        [input.labor_time_event_id],
      )
    ).rows[0];
    guard(ev, "NOT_FOUND", "Referenced labor_time_event not found.", 404);
    guard(
      ev.status === "completed" || ev.status === "corrected",
      "LABOR_VERIFICATION_EVENT_NOT_COMPLETED",
      "Only completed or corrected labor_time_events can enter verification snapshots.",
      409,
    );
    guard(
      ev.data_provenance !== "estimated_baseline",
      "LABOR_VERIFICATION_PROVENANCE_MISMATCH",
      "Estimated baseline assumptions cannot be ingested as measured verification observations.",
      422,
    );
    if (input.provenance && input.provenance !== ev.data_provenance) {
      guard(
        false,
        "LABOR_VERIFICATION_PROVENANCE_MISMATCH",
        `Payload provenance '${input.provenance}' conflicts with labor_time_event provenance '${ev.data_provenance}'.`,
        422,
      );
    }
    if (ev.warehouse_id) {
      await assertWarehouseAccess(db, actor, ev.warehouse_id);
      guard(
        ev.warehouse_id === campaign.warehouse_id,
        "WAREHOUSE_SCOPE_DENIED",
        "Referenced labor_time_event belongs to a different warehouse than this campaign.",
        403,
      );
    } else if (!actor.roles.includes("super_admin") || ev.data_provenance === "measured_field") {
      guard(
        false,
        "WAREHOUSE_SCOPE_DENIED",
        "Referenced labor_time_event is missing warehouse_id and cannot be ingested into this campaign.",
        403,
      );
    }
    const sec = Math.max(0, ev.effective_seconds ?? ev.raw_elapsed_seconds ?? 0);
    activityCode = ev.activity_code as (typeof LABOR_ACTIVITY_CODES)[number];
    complexityCode = (ev.complexity_code ?? complexityCode) as "ALL" | "L1" | "L2" | "L3" | "L4" | "L5";
    provenance = ev.data_provenance as "simulated_software" | "measured_system" | "measured_field";
    activeLaborSec = ev.time_bucket === "active_labor" ? sec : (activeLaborSec ?? 0);
    nonParallelWaitSec = ev.time_bucket === "non_parallel_wait" || ev.time_bucket === "interruption" ? sec : nonParallelWaitSec;
    backgroundSec = ev.time_bucket === "background_system" ? sec : backgroundSec;
    isRework = ev.is_rework || isRework;
    if (ev.device_id && input.device_id && ev.device_id !== input.device_id) {
      guard(
        false,
        "LABOR_VERIFICATION_PROVENANCE_MISMATCH",
        "Payload device_id conflicts with the device recorded on labor_time_event.",
        422,
      );
    }
    if (ev.workstation_id && input.workstation_id && ev.workstation_id !== input.workstation_id) {
      guard(
        false,
        "LABOR_VERIFICATION_PROVENANCE_MISMATCH",
        "Payload workstation_id conflicts with the workstation recorded on labor_time_event.",
        422,
      );
    }
    deviceId = ev.device_id ?? deviceId;
    workstationId = ev.workstation_id ?? workstationId;
    operatorId = ev.operator_id;
    if (ev.ended_at) observedAt = ev.ended_at;
  }

  guard(Boolean(activityCode), "INVALID_REQUEST", "Provide activity_code or labor_time_event_id.", 422);
  const resolvedProvenance =
    provenance ?? (campaign.evidence_mode === "real_physical_trial" ? "measured_field" : "simulated_software");

  // Symmetric anti-fabrication & contamination guards:
  // 1) isolated_benchmark campaigns must NEVER accept measured_field provenance.
  // 2) real_physical_trial campaigns must NEVER accept simulated_software provenance (prevents diluting real P50/P75/P90).
  if (campaign.evidence_mode === "isolated_benchmark") {
    guard(
      resolvedProvenance !== "measured_field",
      "LABOR_VERIFICATION_PROVENANCE_MISMATCH",
      "isolated_benchmark campaigns cannot record measured_field provenance; create a real_physical_trial campaign with physical sample & approved device evidence.",
      422,
    );
  } else if (campaign.evidence_mode === "real_physical_trial") {
    guard(
      resolvedProvenance !== "simulated_software",
      "LABOR_VERIFICATION_PROVENANCE_MISMATCH",
      "real_physical_trial campaigns cannot ingest simulated_software observations; only measured_field or measured_system telemetry is permitted.",
      422,
    );
  }
  if (resolvedProvenance === "measured_field") {
    guard(
      Boolean(input.physical_sample_ref && (deviceId || workstationId)),
      "LABOR_VERIFICATION_PROVENANCE_MISMATCH",
      "measured_field observations require physical_sample_ref and an approved warehouse device_id or workstation_id.",
      422,
    );
  }

  if (deviceId) {
    const dev = (
      await db.query<{ id: string; warehouse_id: string; approval_status: string }>(
        `SELECT id, warehouse_id, approval_status FROM warehouse_devices WHERE id = $1`,
        [deviceId],
      )
    ).rows[0];
    guard(dev && dev.approval_status === "approved", "DEVICE_NOT_AUTHORIZED", "Referenced device is not approved.", 403);
    guard(dev.warehouse_id === campaign.warehouse_id, "WAREHOUSE_SCOPE_DENIED", "Referenced device belongs to a different warehouse.", 403);
  }
  if (workstationId) {
    const ws = (
      await db.query<{ id: string; warehouse_id: string; status: string }>(
        `SELECT id, warehouse_id, status FROM workstations WHERE id = $1`,
        [workstationId],
      )
    ).rows[0];
    guard(ws && ws.status === "active", "NOT_FOUND", "Active referenced workstation not found.", 404);
    guard(ws.warehouse_id === campaign.warehouse_id, "WAREHOUSE_SCOPE_DENIED", "Referenced workstation belongs to a different warehouse.", 403);
  }

  const finalActive = activeLaborSec ?? 0;
  const minRequiredLead = finalActive + nonParallelWaitSec;
  if (input.total_lead_seconds !== undefined) {
    guard(
      input.total_lead_seconds >= minRequiredLead,
      "INVALID_REQUEST",
      `total_lead_seconds (${input.total_lead_seconds}) cannot be less than active_labor_seconds + non_parallel_wait_seconds (${minRequiredLead}).`,
      422,
    );
  }
  const finalTotalLead = input.total_lead_seconds ?? minRequiredLead + backgroundSec;

  const inserted = await one<Record<string, unknown>>(
    db,
    `INSERT INTO labor_verification_observations (
       id, campaign_id, warehouse_id, labor_time_event_id, activity_code, complexity_code,
       provenance, active_labor_seconds, non_parallel_wait_seconds, background_system_seconds,
       total_lead_seconds, is_rework, transfer_blocked, device_id, workstation_id,
       physical_sample_ref, operator_id, recorded_by, note, observed_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20::timestamptz)
     RETURNING *`,
    [
      uuid(),
      campaign.id,
      campaign.warehouse_id,
      input.labor_time_event_id ?? null,
      activityCode,
      complexityCode,
      resolvedProvenance,
      finalActive,
      nonParallelWaitSec,
      backgroundSec,
      finalTotalLead,
      isRework,
      input.transfer_blocked,
      deviceId,
      workstationId,
      input.physical_sample_ref ?? null,
      operatorId,
      actor.id,
      input.note ?? null,
      observedAt.toISOString(),
    ],
  );

  await audit(db, actor, "ingest_labor_verification_observation", "labor_verification_observations", String(inserted.id), {
    campaign_id: campaign.id,
    activity_code: activityCode,
    provenance: resolvedProvenance,
    active_labor_seconds: finalActive,
    non_parallel_wait_seconds: nonParallelWaitSec,
    background_system_seconds: backgroundSec,
    total_lead_seconds: finalTotalLead,
  });

  return { observation: inserted };
}

export async function computeLaborVerificationSnapshot(
  db: DB,
  actor: Actor,
  campaignId: string,
  rawInput: unknown = {},
) {
  role(actor, "super_admin", "warehouse_admin");
  const input = computeSnapshotSchema.parse(rawInput ?? {});
  await lock(db, "labor_verif:" + campaignId);

  const campaign = (
    await db.query<{
      id: string;
      campaign_code: string;
      warehouse_id: string;
      evidence_mode: "isolated_benchmark" | "real_physical_trial";
      status: string;
      target_sample_size: number;
      min_samples_per_activity: number;
      required_activities: string[];
    }>(
      `SELECT id, campaign_code, warehouse_id, evidence_mode, status, target_sample_size, min_samples_per_activity, required_activities
       FROM labor_verification_campaigns WHERE id = $1 FOR UPDATE`,
      [campaignId],
    )
  ).rows[0];
  guard(campaign, "NOT_FOUND", "Labor verification campaign not found.", 404);
  await assertWarehouseAccess(db, actor, campaign.warehouse_id);
  guard(
    campaign.status === "draft" || campaign.status === "running",
    "INVALID_STATE",
    `Cannot compute snapshots for campaign in status '${campaign.status}'.`,
    409,
  );

  const rawObs = (
    await db.query<{
      activity_code: string;
      complexity_code: string;
      provenance: string;
      active_labor_seconds: number;
      non_parallel_wait_seconds: number;
      background_system_seconds: number;
      total_lead_seconds: number;
      is_rework: boolean;
      transfer_blocked: boolean;
    }>(
      `SELECT activity_code, complexity_code, provenance,
              active_labor_seconds, non_parallel_wait_seconds, background_system_seconds,
              total_lead_seconds, is_rework, transfer_blocked
       FROM labor_verification_observations
       WHERE campaign_id = $1
       ORDER BY observed_at ASC`,
      [campaign.id],
    )
  ).rows;
  // Defensive exclusion: never allow simulated_software rows to dilute real_physical_trial statistics
  const obs =
    campaign.evidence_mode === "real_physical_trial"
      ? rawObs.filter((o) => o.provenance !== "simulated_software")
      : rawObs;

  const totalObservations = obs.length;
  const fieldObservations = obs.filter((o) => o.provenance === "measured_field").length;

  const bucketPercentiles = {
    active_labor: summarizeBucket(obs.map((o) => o.active_labor_seconds)),
    non_parallel_wait: summarizeBucket(obs.map((o) => o.non_parallel_wait_seconds)),
    background_system: summarizeBucket(obs.map((o) => o.background_system_seconds)),
    total_lead: summarizeBucket(obs.map((o) => o.total_lead_seconds)),
    rework_rate_pct: totalObservations ? Number(((obs.filter((o) => o.is_rework).length / totalObservations) * 100).toFixed(2)) : null,
    transfer_blocked_rate_pct: totalObservations
      ? Number(((obs.filter((o) => o.transfer_blocked).length / totalObservations) * 100).toFixed(2))
      : null,
  };

  // Per-(activity_code, complexity_code) breakdown
  const grouped = new Map<string, typeof obs>();
  for (const row of obs) {
    const key = `${row.activity_code}::${row.complexity_code}`;
    const arr = grouped.get(key) ?? [];
    arr.push(row);
    grouped.set(key, arr);
  }

  const baselines = (
    await db.query<{
      activity_code: string;
      complexity_code: string;
      default_assumption_minutes: string;
      data_source: string;
    }>(`SELECT activity_code, complexity_code, default_assumption_minutes::text, data_source FROM labor_baseline_assumptions`)
  ).rows;
  const baselineMap = new Map<string, { minutes: number; data_source: string }>();
  for (const b of baselines) {
    baselineMap.set(`${b.activity_code}::${b.complexity_code}`, {
      minutes: Number(b.default_assumption_minutes),
      data_source: b.data_source,
    });
  }

  const activityBreakdown: Array<Record<string, unknown>> = [];
  const baselineComparison: Array<Record<string, unknown>> = [];
  let anyBaselineDrift = false;

  for (const [key, rows] of grouped.entries()) {
    const [actCode, compCode] = key.split("::");
    const activeStats = summarizeBucket(rows.map((r) => r.active_labor_seconds));
    const waitStats = summarizeBucket(rows.map((r) => r.non_parallel_wait_seconds));
    const bgStats = summarizeBucket(rows.map((r) => r.background_system_seconds));
    const leadStats = summarizeBucket(rows.map((r) => r.total_lead_seconds));
    const fieldCnt = rows.filter((r) => r.provenance === "measured_field").length;

    activityBreakdown.push({
      activity_code: actCode,
      complexity_code: compCode,
      sample_count: rows.length,
      field_sample_count: fieldCnt,
      active_labor: activeStats,
      non_parallel_wait: waitStats,
      background_system: bgStats,
      total_lead: leadStats,
    });

    const base = baselineMap.get(`${actCode}::${compCode}`) ?? baselineMap.get(`${actCode}::ALL`) ?? null;
    const actualP50Min = activeStats.p50_sec !== null ? Number((activeStats.p50_sec / 60).toFixed(2)) : null;
    const actualP90Min = activeStats.p90_sec !== null ? Number((activeStats.p90_sec / 60).toFixed(2)) : null;
    const deltaMin = base && actualP50Min !== null ? Number((actualP50Min - base.minutes).toFixed(2)) : null;
    const driftPct =
      base && base.minutes > 0 && actualP50Min !== null
        ? Number((((actualP50Min - base.minutes) / base.minutes) * 100).toFixed(2))
        : null;
    const driftExceeded = driftPct !== null && Math.abs(driftPct) > input.drift_threshold_pct;
    if (driftExceeded) anyBaselineDrift = true;

    baselineComparison.push({
      activity_code: actCode,
      complexity_code: compCode,
      baseline_minutes: base?.minutes ?? null,
      baseline_source: base?.data_source ?? "unknown",
      actual_p50_minutes: actualP50Min,
      actual_p90_minutes: actualP90Min,
      delta_minutes: deltaMin,
      drift_pct: driftPct,
      drift_exceeded: driftExceeded,
    });
  }

  // Dynamic capacity & SLA comparison against published capacity_sla_policies
  const capPolicy = (
    await db.query<{
      policy_code: string;
      model_provenance: string;
      default_daily_inspector_minutes: number;
      effective_inspector_utilization: string;
      warn_utilization_pct: string;
      review_utilization_pct: string;
      pause_heavy_intake_pct: string;
      base_rework_rate: string;
    }>(
      `SELECT policy_code, model_provenance, default_daily_inspector_minutes,
              effective_inspector_utilization::text, warn_utilization_pct::text,
              review_utilization_pct::text, pause_heavy_intake_pct::text, base_rework_rate::text
       FROM capacity_sla_policies
       WHERE status = 'published'
         AND (warehouse_id = $1 OR warehouse_id IS NULL)
       ORDER BY CASE WHEN warehouse_id = $1 THEN 0 ELSE 1 END, published_at DESC NULLS LAST
       LIMIT 1`,
      [campaign.warehouse_id],
    )
  ).rows[0] ?? null;

  const p75ActivePlusWaitMin =
    bucketPercentiles.active_labor.p75_sec !== null
      ? Number((((bucketPercentiles.active_labor.p75_sec ?? 0) + (bucketPercentiles.non_parallel_wait.p75_sec ?? 0)) / 60).toFixed(2))
      : null;

  let capacitySlaComparison: Record<string, unknown>;
  let capAlertLevel: "normal" | "warn_70" | "review_85" | "pause_heavy_95" | "unknown" = "unknown";
  if (capPolicy && p75ActivePlusWaitMin !== null) {
    const effectiveDailyCapMin = Math.max(
      1,
      capPolicy.default_daily_inspector_minutes * Number(capPolicy.effective_inspector_utilization),
    );
    const reworkUplift = 1 + Math.max(Number(capPolicy.base_rework_rate), (bucketPercentiles.rework_rate_pct ?? 0) / 100);
    const projectedDailyLoadMin = Number(
      (p75ActivePlusWaitMin * input.items_per_order * input.projected_daily_orders * reworkUplift).toFixed(2),
    );
    const ratio = Number((projectedDailyLoadMin / effectiveDailyCapMin).toFixed(4));
    const warnT = Number(capPolicy.warn_utilization_pct);
    const revT = Number(capPolicy.review_utilization_pct);
    const pauseT = Number(capPolicy.pause_heavy_intake_pct);
    capAlertLevel =
      ratio >= pauseT ? "pause_heavy_95" : ratio >= revT ? "review_85" : ratio >= warnT ? "warn_70" : "normal";
    capacitySlaComparison = {
      policy_code: capPolicy.policy_code,
      policy_provenance: capPolicy.model_provenance,
      effective_daily_capacity_minutes: Number(effectiveDailyCapMin.toFixed(2)),
      p75_active_plus_wait_minutes_per_unit: p75ActivePlusWaitMin,
      projected_daily_orders: input.projected_daily_orders,
      items_per_order: input.items_per_order,
      projected_daily_load_minutes: projectedDailyLoadMin,
      projected_utilization_ratio: ratio,
      alert_level: capAlertLevel,
    };
  } else {
    capacitySlaComparison = {
      policy_code: capPolicy?.policy_code ?? null,
      policy_provenance: capPolicy ? capPolicy.model_provenance : "unknown",
      projected_utilization_ratio: null,
      alert_level: "unknown",
    };
  }

  // Cost variance against published cost_models (never fake 0 when no published cost model exists)
  const costModel = (
    await db.query<{
      code: string;
      currency: string;
      labor_hourly_rate_cents: number;
      qa_hourly_rate_cents: number;
      barcode_label_per_item_cents: number;
      packaging_consumable_per_item_cents: number;
      camera_lighting_per_item_cents: number;
    }>(
      `SELECT code, currency, labor_hourly_rate_cents, qa_hourly_rate_cents,
              barcode_label_per_item_cents, packaging_consumable_per_item_cents, camera_lighting_per_item_cents
       FROM cost_models
       WHERE status = 'published'
       ORDER BY published_at DESC NULLS LAST
       LIMIT 1`,
    )
  ).rows[0] ?? null;

  let costVariance: Record<string, unknown>;
  if (costModel && p75ActivePlusWaitMin !== null) {
    const actualLaborUnitCents = Math.round((p75ActivePlusWaitMin / 60) * costModel.labor_hourly_rate_cents);
    const directConsumableCents =
      costModel.barcode_label_per_item_cents +
      costModel.packaging_consumable_per_item_cents +
      costModel.camera_lighting_per_item_cents;
    costVariance = {
      cost_basis: "published_cost_model",
      cost_model_code: costModel.code,
      currency: costModel.currency,
      actual_p75_labor_unit_cents: actualLaborUnitCents,
      direct_consumable_unit_cents: directConsumableCents,
      estimated_unit_total_cents: actualLaborUnitCents + directConsumableCents,
      commercial_approval_owner: "TASK-197B",
    };
  } else {
    costVariance = {
      cost_basis: "unknown",
      cost_model_code: costModel?.code ?? null,
      actual_p75_labor_unit_cents: null,
      estimated_unit_total_cents: null,
      commercial_approval_owner: "TASK-197B",
    };
  }

  // Unverified gaps across mandatory physical activities
  const unverifiedGaps: Array<{ activity_code: string; observed_count: number; field_count: number; required_min: number; reason: string }> = [];
  for (const reqAct of campaign.required_activities) {
    const actRows = obs.filter((o) => o.activity_code === reqAct);
    const fieldCnt = actRows.filter((o) => o.provenance === "measured_field").length;
    if (campaign.evidence_mode === "isolated_benchmark") {
      unverifiedGaps.push({
        activity_code: reqAct,
        observed_count: actRows.length,
        field_count: 0,
        required_min: campaign.min_samples_per_activity,
        reason: "Isolated software benchmark cannot substitute for real physical warehouse device/sample trial.",
      });
    } else if (fieldCnt < campaign.min_samples_per_activity) {
      unverifiedGaps.push({
        activity_code: reqAct,
        observed_count: actRows.length,
        field_count: fieldCnt,
        required_min: campaign.min_samples_per_activity,
        reason: `Requires at least ${campaign.min_samples_per_activity} measured_field physical observations (currently ${fieldCnt}).`,
      });
    }
  }

  // Honest readiness verdict (DB invariant locks isolated_benchmark !== READY_FOR_197B_BUSINESS_REVIEW)
  let readinessVerdict: "PENDING_REAL_WAREHOUSE_TRIALS" | "READY_FOR_197B_BUSINESS_REVIEW" | "DRIFT_ALERT" =
    "PENDING_REAL_WAREHOUSE_TRIALS";
  if (
    campaign.evidence_mode === "real_physical_trial" &&
    fieldObservations >= campaign.target_sample_size &&
    unverifiedGaps.length === 0
  ) {
    readinessVerdict =
      anyBaselineDrift || capAlertLevel === "pause_heavy_95"
        ? "DRIFT_ALERT"
        : "READY_FOR_197B_BUSINESS_REVIEW";
  }

  const nextSeq =
    ((
      await db.query<{ mx: number }>(
        `SELECT coalesce(max(snapshot_seq), 0)::int AS mx FROM labor_verification_snapshots WHERE campaign_id = $1`,
        [campaign.id],
      )
    ).rows[0]?.mx ?? 0) + 1;

  const snapshot = await one<Record<string, unknown>>(
    db,
    `INSERT INTO labor_verification_snapshots (
       id, campaign_id, warehouse_id, snapshot_seq, total_observations, field_observations,
       readiness_verdict, bucket_percentiles_json, activity_breakdown_json,
       baseline_comparison_json, capacity_sla_comparison_json, cost_variance_json,
       unverified_gaps_json, computed_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb,$14)
     RETURNING *`,
    [
      uuid(),
      campaign.id,
      campaign.warehouse_id,
      nextSeq,
      totalObservations,
      fieldObservations,
      readinessVerdict,
      JSON.stringify(bucketPercentiles),
      JSON.stringify(activityBreakdown),
      JSON.stringify(baselineComparison),
      JSON.stringify(capacitySlaComparison),
      JSON.stringify(costVariance),
      JSON.stringify(unverifiedGaps),
      actor.id,
    ],
  );

  await db.query(
    `UPDATE labor_verification_campaigns
     SET readiness_verdict = $2, updated_at = now()
     WHERE id = $1`,
    [campaign.id, readinessVerdict],
  );

  await audit(db, actor, "compute_labor_verification_snapshot", "labor_verification_snapshots", String(snapshot.id), {
    campaign_id: campaign.id,
    snapshot_seq: nextSeq,
    total_observations: totalObservations,
    field_observations: fieldObservations,
    readiness_verdict: readinessVerdict,
    unverified_gap_count: unverifiedGaps.length,
  });

  const eff = await computeEffectiveStaffPermissions(db, actor);
  const canCost = eff.permissions.includes("finance.read_cost_profit");

  return {
    snapshot: canCost ? snapshot : { ...snapshot, cost_variance_json: { redacted: true, commercial_approval_owner: "TASK-197B" } },
    readiness_verdict: readinessVerdict,
    commercial_approval_owner: "TASK-197B",
  };
}

export async function getLaborVerificationOverview(db: DB, actor: Actor, rawQuery: unknown = {}) {
  role(actor, "super_admin", "warehouse_admin", "finance", "reviewer");
  const q = overviewQuerySchema.parse(rawQuery ?? {});
  if (q.warehouse_id) {
    await assertWarehouseAccess(db, actor, q.warehouse_id);
  }
  const scoped = await resolveScopedWarehouses(db, actor);
  const eff = await computeEffectiveStaffPermissions(db, actor);
  const canCost = eff.permissions.includes("finance.read_cost_profit");

  const campaigns = (
    await db.query<Record<string, unknown>>(
      `SELECT c.*, w.warehouse_code, w.name_zh AS warehouse_name_zh,
              (SELECT count(*)::int FROM labor_verification_observations o WHERE o.campaign_id = c.id) AS observation_count,
              (SELECT count(*)::int FROM labor_verification_observations o WHERE o.campaign_id = c.id AND o.provenance = 'measured_field') AS field_observation_count
       FROM labor_verification_campaigns c
       JOIN warehouses w ON w.id = c.warehouse_id
       WHERE ($1::uuid[] IS NULL OR c.warehouse_id = ANY($1::uuid[]))
         AND ($2::uuid IS NULL OR c.warehouse_id = $2)
         AND ($3::text IS NULL OR c.evidence_mode = $3)
       ORDER BY c.created_at DESC
       LIMIT 50`,
      [scoped, q.warehouse_id ?? null, q.evidence_mode ?? null],
    )
  ).rows;

  const campaignIds = campaigns.map((c) => String(c.id));
  const latestSnapshots = campaignIds.length
    ? (
        await db.query<Record<string, unknown>>(
          `SELECT DISTINCT ON (campaign_id) *
           FROM labor_verification_snapshots
           WHERE campaign_id = ANY($1::uuid[])
           ORDER BY campaign_id, snapshot_seq DESC`,
          [campaignIds],
        )
      ).rows
    : [];
  const snapByCampaign = new Map(
    latestSnapshots.map((s) => [
      String(s.campaign_id),
      canCost ? s : { ...s, cost_variance_json: { redacted: true, commercial_approval_owner: "TASK-197B" } },
    ]),
  );

  return {
    campaigns: campaigns.map((c) => ({
      ...c,
      latest_snapshot: snapByCampaign.get(String(c.id)) ?? null,
    })),
    commercial_approval_owner: "TASK-197B",
    can_view_cost_variance: canCost,
  };
}
